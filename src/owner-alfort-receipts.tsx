import { useEffect, useRef, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import { paymentChannels, paymentStatuses, type ActPayment } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { decimal, money } from './pay-model';
import { matchReceipt, type AlfortReceipt, type SelectedAct } from './alfort-receipt-model';
import { useOwnerData } from './owner-data';
import { confirmedWrite } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';

export function OwnerAlfortReceipts({ client, rows, receipts, covered }: {
  client: Client; rows: ActPayment[]; receipts: AlfortReceipt[]; covered: boolean;
}) {
  const { financeChanges, receiptSubmission: commands } = useOwnerData();
  const submission = useSyncExternalStore(commands.subscribe, commands.get);
  const pending = submission?.state === 'sending' || submission?.state === 'unknown' ? submission : null;
  const [open, setOpen] = useState(false);
  const [receivedOn, setReceivedOn] = useState('');
  const [amount, setAmount] = useState('');
  const [selected, setSelected] = useState<Record<string, SelectedAct>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const guard = useRef(false);
  const today = workshopDay();
  const visible = open || !!pending;
  const hasDraft = Boolean(receivedOn || amount || Object.keys(selected).length);
  const { candidates, lines, changed, totalKopeks, differenceKopeks, payment } =
    matchReceipt(rows, selected, receivedOn, amount, today);

  function choose(act: ActPayment & { amount_kopeks: number }, checked: boolean) {
    setSelected(previous => {
      const next = { ...previous };
      if (checked) next[act.order_id] = { order_id: act.order_id, expected_version: act.version, amount_kopeks: act.amount_kopeks };
      else delete next[act.order_id];
      return next;
    });
  }

  useEffect(() => {
    if (!submission || covered) return;
    const otherDraft = hasDraft ? ' В форме остался другой черновик.' : '';
    if (submission.state === 'saved') {
      setMessage('Поступление ALFORT проведено.' + otherDraft);
    } else if (submission.state === 'rejected') {
      const stale = submission.code === '40001';
      if (!hasDraft) {
        setOpen(true);
        setReceivedOn(submission.args.p_received_on);
        setAmount(decimal(submission.args.p_amount_kopeks));
        setSelected(stale ? {} : Object.fromEntries(submission.args.p_lines.map(line => [line.order_id, line])));
      }
      setMessage((stale ? 'Сумма или отметка по акту изменилась. Выберите акты заново.'
        : 'Не удалось провести поступление. Проверьте сумму, дату и выбранные акты.') + otherDraft);
    } else return;
    commands.clear(submission);
  }, [submission, covered, commands, hasDraft]);

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!payment || submission || busy) return;
    if (!commands.submit(payment)) return;
    // The session now owns this request. A later reply may arrive over another form's unsent draft.
    setOpen(false);
    setSelected({});
    setAmount('');
    setReceivedOn('');
    setMessage('');
  }

  async function cancel(receipt: AlfortReceipt) {
    if (guard.current || pending?.args.p_request_id === receipt.id || !window.confirm('Отменить всё поступление ALFORT и восстановить прежние отметки по его актам?')) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      await confirmedWrite(client, 'garage_cancel_alfort_receipt', { p_receipt_id: receipt.id }, receipt.id);
      setMessage('Поступление отменено. Прежние отметки по сохранившимся актам восстановлены.');
    } catch {
      setMessage('Отмена не подтверждена. Обновите список или повторите отмену.');
    } finally {
      guard.current = false;
      setBusy(false);
      financeChanges.dispatchEvent(new Event('receipts'));
    }
  }

  return <section class="owner-board-card alfort-receipts" aria-label="Поступления ALFORT">
    <h2>Поступления ALFORT</h2>
    {!visible && <button class="button" type="button" onClick={() => { setOpen(true); setMessage(''); }}>Новое поступление ALFORT</button>}
    {visible && <form onSubmit={submit} aria-label="Новое поступление ALFORT">
      <fieldset disabled={busy || !!pending}>
        <div class="alfort-receipt-fields">
          <label>Дата поступления<input type="date" required max={today} value={pending?.args.p_received_on ?? receivedOn}
            onInput={e => setReceivedOn(e.currentTarget.value)} /></label>
          <label>Поступило по выписке, BYN<input type="text" inputMode="decimal" required value={pending ? decimal(pending.args.p_amount_kopeks) : amount}
            onInput={e => setAmount(e.currentTarget.value)} /></label>
        </div>
        <fieldset class="alfort-receipt-choices">
          <legend>Акты из поступления</legend>
          {pending ? pending.args.p_lines.map(line => {
            const act = rows.find(row => row.order_id === line.order_id);
            return <div key={line.order_id}>{act ? 'Акт № ' + act.number : 'Выбранный акт'} · {money(line.amount_kopeks)}</div>;
          }) : candidates.map(act => <label key={act.order_id}>
            <input type="checkbox" checked={Boolean(selected[act.order_id])} onChange={e => choose(act, e.currentTarget.checked)} />
            <span>Акт № {act.number} · {act.vehicle} · {money(act.amount_kopeks)}<small>{paymentChannels[act.channel]} · {paymentStatuses[act.status]}</small></span>
          </label>)}
          {!pending && !candidates.length && <p>Нет подходящих актов с сохранённой суммой.</p>}
        </fieldset>
        {!pending && changed && <p role="alert">Данные выбранных актов изменились. <button class="button" type="button"
          onClick={() => setSelected({})}>Сбросить выбор</button></p>}
        <div class="alfort-receipt-fields" aria-live="polite">
          <span>Выбрано актов: {pending?.args.p_lines.length ?? lines.length} · {money(pending?.args.p_amount_kopeks ?? totalKopeks)}</span>
          {!pending && differenceKopeks !== null && <span>Поступление минус акты: {differenceKopeks > 0n ? '+' : ''}{money(differenceKopeks)}</span>}
        </div>
        <div class="button-row">
          <button type="submit" class="button button-primary" disabled={!payment}>Подтвердить поступление ALFORT</button>
          <button type="button" class="button" onClick={() => setOpen(false)}>Закрыть форму</button>
        </div>
      </fieldset>
      {pending?.state === 'unknown' && <button type="button" class="button" disabled={busy}
        onClick={() => commands.retry(pending)}>Повторить отправку</button>}
    </form>}
    {pending ? <p role="status">{pending.state === 'sending' ? 'Проводим поступление…'
      : 'Запись не подтверждена. Повторите отправку с теми же данными.'}</p> : message && <p role="status">{message}</p>}
    <details class="alfort-receipt-history">
      <summary>История поступлений</summary>
      {!receipts.length && <p>Поступлений пока нет.</p>}
      {receipts.map(receipt => <article key={receipt.id}>
        <h3>{formatOrderDay(receipt.received_on)} · {money(receipt.amount_kopeks)} · {receipt.cancelled ? 'Отменено' : 'Проведено'}</h3>
        <ul>{receipt.lines.map(line => <li key={line.order_id}>Акт № {line.number} · {line.vehicle} · {money(line.amount_kopeks)}</li>)}</ul>
        {!receipt.cancelled && <button class="button" disabled={busy || pending?.args.p_request_id === receipt.id} type="button" onClick={() => void cancel(receipt)}>Отменить поступление</button>}
      </article>)}
    </details>
  </section>;
}
