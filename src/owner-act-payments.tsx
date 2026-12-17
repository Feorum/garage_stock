import { useEffect, useRef, useState } from 'preact/hooks';
import { paymentChannels, paymentStatuses, summarizeActPayments } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { OwnerAlfortReceipts } from './owner-alfort-receipts';
import type { AlfortReceipt } from './alfort-receipt-model';
import { money } from './pay-model';
import { useOwnerData } from './owner-data';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';
import './owner-act-payments.css';

type Row = Parameters<typeof summarizeActPayments>[0][number];
type Channel = Row['channel'];
type Status = Row['status'];
type Mark = Pick<Row, 'version' | 'channel' | 'status'>;

function ActPaymentRow({ row, hasAlfortReceipt, client, update, reload }: {
  row: Row; hasAlfortReceipt: boolean; client: Client; update(mark: Mark): void; reload(): Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Mark>(row);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  function edit() {
    setDraft(row);
    setEditing(true);
    setMessage('');
  }
  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (guard.current || hasAlfortReceipt || draft.version !== row.version) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      const mark = await readRpc<Mark>(client, 'garage_save_act_payment', {
        p_order_id: row.order_id, p_expected_version: draft.version, p_channel: draft.channel, p_status: draft.status,
      });
      update(mark);
      setEditing(false);
      setMessage('Сохранено.');
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '55000') {
        setMessage('Акт входит в проведённое поступление ALFORT. Отмените всё поступление через историю.');
        await reload();
        setEditing(false);
      } else if (code === '40001') {
        setMessage('Отметка уже изменилась. Загружаем текущие данные.');
        await reload();
        setEditing(false);
      } else {
        setMessage('Сохранение не подтверждено. Повторите с теми же данными.');
      }
    } finally { guard.current = false; setBusy(false); }
  }
  return <article class="owner-board-card act-payment-row" aria-label={'Акт № ' + row.number}>
    <div><h2>Акт № {row.number}</h2>
      {row.order_archived ? <span>{row.vehicle} · Заказ в архиве</span>
        : <a href={'#orders/' + encodeURIComponent(row.order_id)}>{row.vehicle}</a>}
      {' · '}<time dateTime={row.act_date}>{formatOrderDay(row.act_date)}</time>
    </div>
    <div><strong>{row.amount_kopeks == null ? 'Сумма акта неизвестна' : money(row.amount_kopeks)}</strong>
      <div class={'act-status is-' + row.status}>{paymentChannels[row.channel]} · {paymentStatuses[row.status]}</div>
    </div>
    {hasAlfortReceipt ? <span>В поступлении ALFORT</span> : editing ? <form onSubmit={save} aria-label={'Оплата акта № ' + row.number}>
      <fieldset disabled={busy}>
        <label>Способ оплаты<select value={draft.channel} onChange={e => setDraft({ ...draft, channel: e.currentTarget.value as Channel })}>
          {Object.entries(paymentChannels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label>Статус оплаты<select value={draft.status} onChange={e => setDraft({ ...draft, status: e.currentTarget.value as Status })}>
          {Object.entries(paymentStatuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <div class="button-row">
          <button type="submit" class="button button-primary" disabled={draft.version !== row.version}>Сохранить</button>
          <button type="button" class="button" onClick={() => { setEditing(false); setMessage(''); }}>Отмена</button>
        </div>
      </fieldset>
    </form> : <button type="button" class="button" onClick={edit}>Отметить оплату</button>}
    {message && <p role="status">{message}</p>}
  </article>;
}

export function OwnerActPayments({ client, covered = false }: { client: Client; covered?: boolean }) {
  const { financeChanges } = useOwnerData();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [receipts, setReceipts] = useState<AlfortReceipt[]>([]);
  const [failed, setFailed] = useState(false);
  const [channel, setChannel] = useState<Channel | 'all'>('all');
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [announcement, setAnnouncement] = useState('');
  const epoch = useRef(0);

  async function load(signal?: AbortSignal) {
    const current = ++epoch.current;
    setFailed(false);
    try {
      const [fresh, deposits] = await Promise.all([
        readRpc<Row[]>(client, 'garage_act_payments', {}, signal),
        readRpc<AlfortReceipt[]>(client, 'garage_alfort_receipts', {}, signal),
      ]);
      if (current === epoch.current) { setRows(fresh); setReceipts(deposits); }
    } catch {
      if (current === epoch.current && !signal?.aborted) setFailed(true);
    }
  }
  useEffect(() => {
    if (covered) return;
    const controller = new AbortController();
    const refresh = () => { void load(controller.signal); };
    financeChanges.addEventListener('receipts', refresh);
    financeChanges.addEventListener('payment', refresh);
    refresh();
    return () => {
      controller.abort();
      epoch.current++;
      financeChanges.removeEventListener('receipts', refresh);
      financeChanges.removeEventListener('payment', refresh);
    };
  }, [client, covered, financeChanges]);

  const summary = summarizeActPayments(rows || [], channel);
  const outsideChannel = channel === 'all' || channel === 'unknown' ? 0
    : (rows ?? []).filter(row => row.channel === 'unknown').length;
  const visible = status === 'all' ? summary.relevant : summary.relevant.filter(row => row.status === status);
  const settledByAlfort = new Set(receipts.filter(receipt => !receipt.cancelled)
    .flatMap(receipt => receipt.lines.map(line => line.order_id)));

  return <section class="owner-board owner-act-payments">
    <h1 data-route-heading tabIndex={-1}>Оплата актов</h1>
    <p>Только акты, выданные в приложении. Готовность заказа не означает оплату.</p>
    <div class="act-payment-filters">
      <label>Способ оплаты<select value={channel} onChange={e => setChannel(e.currentTarget.value as Channel | 'all')}>
        <option value="all">Все способы</option>
        {Object.entries(paymentChannels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>Статус оплаты<select value={status} onChange={e => setStatus(e.currentTarget.value as Status | 'all')}>
        <option value="all">Все статусы</option>
        {Object.entries(paymentStatuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
    </div>
    {failed ? <p role="alert">Не удалось загрузить оплаты. <button class="button" type="button" onClick={() => void load()}>Повторить</button></p>
      : rows == null ? <p role="status">Загружаем акты…</p> : <>
        <OwnerAlfortReceipts client={client} rows={rows} receipts={receipts} covered={covered} />
        <div class="owner-board-card act-payment-summary" aria-live="polite">
          <strong>Неоплаченные по выбранному способу: {summary.unpaidCount}</strong>
          <span>{summary.unpaidMissing && summary.unpaidMissing === summary.unpaidCount
            ? 'Сумма задолженности неизвестна'
            : (summary.unpaidMissing ? 'Известная сумма: ' : 'Итого: ') + money(summary.unpaidTotal)}</span>
          {summary.unpaidMissing > 0 && <span>Актов без сохранённой суммы: {summary.unpaidMissing}</span>}
          {outsideChannel > 0 && <span>Актов без указанного способа оплаты вне выборки: {outsideChannel}.</span>}
          {summary.unmarked > 0 && <span>Статус не отмечен: {summary.unmarked}. Не входят в итог.</span>}
        </div>
        <p class="sr-only" role="status">{announcement}</p>
        <div class="act-payment-list">{visible.map(row => <ActPaymentRow key={row.order_id} row={row}
          hasAlfortReceipt={settledByAlfort.has(row.order_id)} client={client} reload={load}
          update={mark => {
            setRows(current => current?.map(old => old.order_id === row.order_id && old.version <= mark.version ? { ...old, ...mark } : old) ?? null);
            setAnnouncement('Отметка по акту № ' + row.number + ' сохранена.');
            financeChanges.dispatchEvent(new Event('payment'));
          }} />)}
          {!visible.length && <p>{rows.length ? 'По выбранным фильтрам актов нет.' : 'Акты ещё не выдавались.'}</p>}
        </div>
      </>}
  </section>;
}
