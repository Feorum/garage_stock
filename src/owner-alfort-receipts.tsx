import { useRef, useState } from 'preact/hooks';
import { paymentChannels, paymentStatuses, type ActPayment } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { hundredths, money } from './pay-model';
import { readRpc, uncertainWrite } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';

export type AlfortReceipt = {
  id: string;
  received_on: string;
  amount_kopeks: number;
  cancelled: boolean;
  lines: { order_id: string; number: string; vehicle: string; amount_kopeks: number }[];
};

type SelectedAct = { order_id: string; expected_version: number; amount_kopeks: number };
type ReceiptDraft = {
  p_request_id: string;
  p_received_on: string;
  p_amount_kopeks: number;
  p_lines: SelectedAct[];
  p_confirm_alfort: boolean;
};

function eligibleAct(act: ActPayment): act is ActPayment & { amount_kopeks: number } {
  return act.amount_kopeks !== null && Number.isSafeInteger(act.amount_kopeks) && act.amount_kopeks > 0
    && (act.channel === 'unknown' || act.channel === 'bank_byn') && act.status !== 'paid';
}

export function OwnerAlfortReceipts({ client, rows, receipts, reload }: {
  client: Client; rows: ActPayment[]; receipts: AlfortReceipt[]; reload(): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [receivedOn, setReceivedOn] = useState('');
  const [amount, setAmount] = useState('');
  const [selected, setSelected] = useState<Record<string, SelectedAct>>({});
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<ReceiptDraft | null>(null);
  const [message, setMessage] = useState('');
  const guard = useRef(false);
  const today = workshopDay(new Date().toISOString());
  const candidates = rows.filter(eligibleAct);
  const current = new Map(candidates.map(row => [row.order_id, row]));
  const lines = Object.values(selected);
  const changed = lines.some(line => {
    const act = current.get(line.order_id);
    return act?.version !== line.expected_version || act?.amount_kopeks !== line.amount_kopeks;
  });
  const total = lines.reduce((sum, line) => sum + line.amount_kopeks, 0);
  const received = hundredths(amount);
  const difference = received === null || !Number.isSafeInteger(total) ? null : received - total;
  const ready = Boolean(receivedOn && receivedOn <= today && received && lines.length && difference === 0 && !changed);

  function choose(act: ActPayment & { amount_kopeks: number }, checked: boolean) {
    setSelected(previous => {
      const next = { ...previous };
      if (checked) next[act.order_id] = { order_id: act.order_id, expected_version: act.version, amount_kopeks: act.amount_kopeks };
      else delete next[act.order_id];
      return next;
    });
  }

  async function save(draft: ReceiptDraft) {
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      await readRpc(client, 'garage_save_alfort_receipt', draft);
      setRetry(null);
      setSelected({});
      setAmount('');
      setReceivedOn('');
      setOpen(false);
      setMessage('Поступление ALFORT проведено.');
      await reload();
    } catch (error) {
      const failure = error as { code?: string };
      if (uncertainWrite(failure)) {
        setRetry(draft);
        setMessage('Запись не подтверждена. Повторите отправку с теми же данными.');
      } else {
        setRetry(null);
        if (failure.code === '40001') {
          setSelected({});
          setMessage('Сумма или отметка по акту изменилась. Выберите акты заново.');
          await reload();
        } else setMessage('Не удалось провести поступление. Проверьте сумму, дату и выбранные акты.');
      }
    } finally { guard.current = false; setBusy(false); }
  }

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!ready || received === null || retry) return;
    void save({ p_request_id: crypto.randomUUID(), p_received_on: receivedOn, p_amount_kopeks: received,
      p_lines: lines, p_confirm_alfort: true });
  }

  async function cancel(receipt: AlfortReceipt) {
    if (guard.current || !window.confirm('Отменить всё поступление ALFORT и восстановить прежние отметки по его актам?')) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      await readRpc(client, 'garage_cancel_alfort_receipt', { p_receipt_id: receipt.id });
      setMessage('Поступление отменено. Прежние отметки по сохранившимся актам восстановлены.');
      await reload();
    } catch {
      setMessage('Отмена не подтверждена. Обновите список или повторите отмену.');
      await reload();
    } finally { guard.current = false; setBusy(false); }
  }

  return <section class="owner-board-card alfort-receipts" aria-label="Поступления ALFORT">
    <h2>Поступления ALFORT</h2>
    {!open && <button class="button" type="button" onClick={() => { setOpen(true); setMessage(''); }}>Новое поступление ALFORT</button>}
    {open && <form onSubmit={submit} aria-label="Новое поступление ALFORT">
      <fieldset disabled={busy || retry !== null}>
        <div class="alfort-receipt-fields">
          <label>Дата поступления<input type="date" required max={today} value={receivedOn}
            onInput={e => setReceivedOn(e.currentTarget.value)} /></label>
          <label>Поступило по выписке, BYN<input type="text" inputMode="decimal" required value={amount}
            onInput={e => setAmount(e.currentTarget.value)} /></label>
        </div>
        <fieldset class="alfort-receipt-choices">
          <legend>Акты из поступления</legend>
          {candidates.map(act => <label key={act.order_id}>
            <input type="checkbox" checked={Boolean(selected[act.order_id])} onChange={e => choose(act, e.currentTarget.checked)} />
            <span>Акт № {act.number} · {act.vehicle} · {money(act.amount_kopeks)}<small>{paymentChannels[act.channel]} · {paymentStatuses[act.status]}</small></span>
          </label>)}
          {!candidates.length && <p>Нет подходящих актов с сохранённой суммой.</p>}
        </fieldset>
        {changed && <p role="alert">Данные выбранных актов изменились. <button class="button" type="button"
          onClick={() => setSelected({})}>Сбросить выбор</button></p>}
        <div class="alfort-receipt-fields" aria-live="polite">
          <span>Выбрано актов: {lines.length} · {money(total)}</span>
          {difference !== null && <span>Поступление минус акты: {difference > 0 ? '+' : ''}{money(difference)}</span>}
        </div>
        <div class="button-row">
          <button type="submit" class="button button-primary" disabled={!ready}>Подтвердить поступление ALFORT</button>
          <button type="button" class="button" onClick={() => setOpen(false)}>Закрыть форму</button>
        </div>
      </fieldset>
      {retry && <button type="button" class="button" disabled={busy} onClick={() => void save(retry)}>Повторить отправку</button>}
    </form>}
    {message && <p role="status">{message}</p>}
    <details class="alfort-receipt-history">
      <summary>История поступлений</summary>
      {!receipts.length && <p>Поступлений пока нет.</p>}
      {receipts.map(receipt => <article key={receipt.id}>
        <h3>{formatOrderDay(receipt.received_on)} · {money(receipt.amount_kopeks)} · {receipt.cancelled ? 'Отменено' : 'Проведено'}</h3>
        <ul>{receipt.lines.map(line => <li key={line.order_id}>Акт № {line.number} · {line.vehicle} · {money(line.amount_kopeks)}</li>)}</ul>
        {!receipt.cancelled && <button class="button" disabled={busy} type="button" onClick={() => void cancel(receipt)}>Отменить поступление</button>}
      </article>)}
    </details>
  </section>;
}
