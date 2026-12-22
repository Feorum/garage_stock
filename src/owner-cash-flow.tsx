import { useEffect, useRef, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import { useOwnerData } from './owner-data';
import type { CashSubmission, CashOrder as Order } from './finance-submission';
import { formatOrderDay } from './order-calendar';
import type { AlfortReceipt } from './alfort-receipt-model';
import { maskedVin } from './dashboard-order-table';
import { cashFlowForMonth, payoutRecipients, type CashMovement, type PayoutAccount } from './owner-cash-flow-model';
import { decimal, hundredths, money } from './pay-model';
import { confirmedWrite, readRpc } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';
import './owner-cash-flow.css';

type Kind = CashMovement['kind'];
const kinds: Record<Kind, string> = {
  customer_cash: 'Наличные от клиента',
  mechanic: 'Выплата механику',
  contractor: 'Выплата подрядчику',
  materials: 'Расходники',
  rent: 'Аренда',
  other: 'Прочий расход',
  mechanic_unpaid: 'Выплата ожидается',
};
const methods: Record<CashMovement['method'], string> = { cash: 'Наличные', bank_byn: 'Б/н BYN', none: 'Отметка без движения денег' };

function orderKey(order: Order) {
  return (order.custom ? 'custom-' : 'standard-') + order.id;
}

function movementDay(day: string) {
  return <time dateTime={day}>{formatOrderDay(day)}</time>;
}

function operationError(error: { code?: string }, kind: Kind) {
  if (error.code === '23505') {
    return kind === 'mechanic_unpaid' ? 'Для этого заказа и механика уже есть действующая отметка.'
      : 'По этому заказу уже записано поступление наличных.';
  }
  if (error.code === '40001') return 'Условия записи изменились. Проверьте выбранный заказ и сумму.';
  return 'Не удалось сохранить движение. Проверьте заказ, дату и получателя.';
}

function MovementForm({ client, receipt, onClose }: {
  client: Client; receipt: CashSubmission | null; onClose(): void;
}) {
  const commands = useOwnerData().cashSubmission;
  const args = receipt?.args;
  const submitted = receipt?.state === 'rejected' ? null : receipt;
  const [kind, setKind] = useState<Kind>(args?.p_kind ?? 'customer_cash');
  const [method, setMethod] = useState<'cash' | 'bank_byn'>(args?.p_method === 'bank_byn' ? 'bank_byn' : 'cash');
  const [day, setDay] = useState(args?.p_moved_on ?? '');
  const [amount, setAmount] = useState(args ? decimal(args.p_amount_kopeks) : '');
  const [query, setQuery] = useState(receipt?.query ?? '');
  const [selection, setOrder] = useState<Order | null>(receipt?.order ?? null);
  const [orders, setOrders] = useState<Order[] | null>(submitted?.order ? [submitted.order] : null);
  const [recipients, setRecipients] = useState<ReturnType<typeof payoutRecipients> | null>(submitted?.mechanic ? [submitted.mechanic] : null);
  const [mechanicId, setMechanicId] = useState(args?.p_mechanic_id ?? '');
  const [contractor, setContractor] = useState(args?.p_contractor ?? '');
  const [note, setNote] = useState(args?.p_note ?? '');
  const [sourceConfirmed, setSourceConfirmed] = useState(args?.p_confirmed_from_source ?? false);
  const [message, setMessage] = useState('');
  const [ordersFailed, setOrdersFailed] = useState(false);
  const [recipientsFailed, setRecipientsFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [recipientsAttempt, setRecipientsAttempt] = useState(0);
  const writing = receipt?.state === 'sending' || receipt?.state === 'saved';
  const uncertain = receipt?.state === 'unknown';
  const locked = writing || uncertain;
  const customerCash = kind === 'customer_cash';
  const marker = kind === 'mechanic_unpaid';
  const needsMechanic = kind === 'mechanic' || marker;
  const needsOrder = customerCash || needsMechanic || kind === 'contractor';
  // A disabled select skips native validation. A remembered ID alone must not authorize a new entry.
  const order = needsOrder && selection ? orders?.find(option =>
    orderKey(option) === orderKey(selection) && (!customerCash || option.customer_kopeks === selection.customer_kopeks)
  ) ?? null : null;
  const recipient = needsMechanic ? recipients?.find(option => option.id === mechanicId) : undefined;
  const missingSelection = (needsOrder && !order) || (needsMechanic && !recipient);
  const knownAmount = customerCash ? order?.customer_kopeks : null;
  const today = workshopDay();

  useEffect(() => {
    if (!needsOrder || locked) return;
    const controller = new AbortController();
    setOrders(null);
    setOrdersFailed(false);
    const timer = setTimeout(() => {
      void readRpc<Order[]>(client, 'garage_cash_entry_orders', { p_kind: kind, p_query: query.trim() }, controller.signal)
        .then(result => { if (!controller.signal.aborted) setOrders(result); })
        .catch(() => { if (!controller.signal.aborted) setOrdersFailed(true); });
    }, query ? 180 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [client, kind, query, needsOrder, searchAttempt, locked]);

  useEffect(() => {
    if (!needsMechanic || locked) return;
    const controller = new AbortController();
    setRecipients(null);
    setRecipientsFailed(false);
    void readRpc<PayoutAccount[]>(client, 'garage_mechanic_accounts', {}, controller.signal)
      .then(accounts => { if (!controller.signal.aborted) setRecipients(payoutRecipients(accounts)); })
      .catch(() => { if (!controller.signal.aborted) setRecipientsFailed(true); });
    return () => controller.abort();
  }, [client, needsMechanic, recipientsAttempt, locked]);

  function selectOrder(next: Order | null) {
    setOrder(next);
    setSourceConfirmed(false);
    if (customerCash) setAmount(next?.customer_kopeks == null ? '' : decimal(next.customer_kopeks));
  }

  function changeKind(next: Kind) {
    setKind(next);
    setOrder(null);
    setOrders(null);
    setQuery('');
    setAmount('');
    setSourceConfirmed(false);
    setMessage('');
  }

  useEffect(() => {
    if (receipt?.state !== 'rejected') return;
    setMessage(operationError(receipt, receipt.args.p_kind));
    if (customerCash && (receipt.code === '40001' || receipt.code === '23505')) selectOrder(null);
  }, [receipt]);

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (uncertain) return commands.retry(receipt);
    if (writing || missingSelection || (!receipt && commands.get())) return;
    const amountKopeks = marker ? 0 : hundredths(amount);
    if (amountKopeks === null || (!marker && amountKopeks <= 0)) {
      setMessage('Укажите сумму больше нуля с точностью до копейки.');
      return;
    }
    const started = commands.submit({
      p_kind: kind,
      p_moved_on: day,
      p_amount_kopeks: amountKopeks,
      p_method: marker ? 'none' : customerCash ? 'cash' : method,
      p_order_id: needsOrder && order ? order.id : null,
      p_custom: needsOrder && Boolean(order?.custom),
      p_mechanic_id: recipient?.id ?? null,
      p_contractor: kind === 'contractor' ? contractor.trim() : null,
      p_note: note.trim(),
      p_confirmed_from_source: customerCash && knownAmount == null && sourceConfirmed,
    }, { order, mechanic: recipient ?? null, query });
    if (started && !receipt) onClose();
  }

  return <form class="owner-board-card cash-form" aria-label="Добавить движение" onSubmit={save}>
    <fieldset disabled={writing || uncertain}>
      <label>Вид движения<select value={kind} onChange={event => changeKind(event.currentTarget.value as Kind)}>
        {Object.entries(kinds).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>{marker ? 'Дата отметки' : 'Дата движения'}<input type="date" required min="0001-01-01" max={today}
        value={day} onChange={event => setDay(event.currentTarget.value)} /></label>
      {!customerCash && !marker && <label>Способ движения<select value={method}
        onChange={event => setMethod(event.currentTarget.value as 'cash' | 'bank_byn')}>
        <option value="cash">{methods.cash}</option>
        <option value="bank_byn">{methods.bank_byn}</option>
      </select></label>}
      {needsOrder && <>
        <label>Поиск заказа<input type="search" maxLength={120} value={query} placeholder="Автомобиль или VIN"
          onInput={event => { setQuery(event.currentTarget.value); setOrders(null); selectOrder(null); }} /></label>
        <label>Заказ<select required value={order ? orderKey(order) : ''} disabled={orders === null}
          onChange={event => {
            const id = event.currentTarget.value;
            selectOrder(orders?.find(option => orderKey(option) === id) ?? null);
          }}>
          <option value="">{orders === null ? 'Загрузка заказов…' : 'Выберите заказ'}</option>
          {orders?.map(option => <option key={orderKey(option)} value={orderKey(option)}>{option.vehicle}
            {option.custom && ' · Кастомный заказ'}{option.vin && ' · ' + maskedVin(option.vin)}{' · '}{formatOrderDay(option.order_day)}
          </option>)}
        </select></label>
        {ordersFailed && <p role="alert">Заказы не загрузились.{' '}
          <button type="button" class="button" onClick={() => setSearchAttempt(value => value + 1)}>Повторить поиск</button>
        </p>}
        {orders?.length === 0 && <p>Подходящих заказов нет.</p>}
      </>}
      {needsMechanic && <label>Учётная запись механика<select value={recipient?.id ?? ''} required disabled={recipients === null}
        onChange={event => setMechanicId(event.currentTarget.value)}>
        <option value="">{recipients === null ? 'Загрузка механиков…' : 'Выберите получателя'}</option>
        {recipients?.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>}
      {needsMechanic && recipientsFailed && <p role="alert">Список механиков не загрузился.{' '}
        <button type="button" class="button" onClick={() => setRecipientsAttempt(value => value + 1)}>Повторить загрузку</button>
      </p>}
      {kind === 'contractor' && <label>Имя подрядчика<input required maxLength={120} value={contractor}
        onInput={event => setContractor(event.currentTarget.value)} /></label>}
      {!marker && <label>Сумма, BYN<input inputMode="decimal" required readOnly={knownAmount != null}
        value={amount} onInput={event => {
          setAmount(event.currentTarget.value);
          setSourceConfirmed(false);
        }} /></label>}
      {customerCash && order && knownAmount == null && <label class="cash-check">
        <input type="checkbox" required checked={sourceConfirmed} onChange={event => setSourceConfirmed(event.currentTarget.checked)} />
        Подтверждаю полную сумму наличными по источнику
      </label>}
      {marker && <p>Механик увидит эту отметку в своём отчёте. Сумма не записывается.</p>}
      <label>Комментарий<input maxLength={500} value={note} onInput={event => setNote(event.currentTarget.value)} /></label>
    </fieldset>
    <div class="button-row">
      <button class="button button-primary" type="submit"
        disabled={writing || (!uncertain && missingSelection)}>
        {writing ? 'Сохраняем…' : uncertain ? 'Повторить сохранение' : marker ? 'Сохранить отметку' : 'Сохранить движение'}
      </button>
      <button class="button" type="button" disabled={writing || uncertain} onClick={onClose}>Закрыть форму</button>
    </div>
    {uncertain && <p role="alert">Сохранение не подтверждено. Повторите отправку той же записи.</p>}
    {message && <p role="alert">{message}</p>}
  </form>;
}

function ManualRow({ client, row }: { client: Client; row: CashMovement }) {
  const { financeChanges } = useOwnerData();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const guard = useRef(false);
  const href = '#orders/' + (row.custom ? 'custom-' : '') + row.order_id;

  async function cancel(event: SubmitEvent) {
    event.preventDefault();
    if (guard.current || !reason.trim()) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      await confirmedWrite(client, 'garage_void_cash_movement', { p_id: row.id, p_reason: reason.trim() }, row.id);
      setConfirming(false);
    } catch (error) {
      if ((error as { code?: string }).code === '40001') {
        setConfirming(false);
      } else {
        setMessage('Отмена не подтверждена. Повторите с той же причиной.');
      }
    } finally {
      guard.current = false;
      setBusy(false);
      financeChanges.dispatchEvent(new Event('void'));
    }
  }

  return <article class="owner-board-card cash-activity-row" aria-label={kinds[row.kind]}>
    <div>
      <strong>{kinds[row.kind]}</strong>
      <div>{movementDay(row.moved_on)}{' · '}{methods[row.method]}</div>
      {row.vehicle && <div>{row.order_available ? <a href={href}>{row.vehicle}</a> : <span>{row.vehicle}</span>}</div>}
      {row.payee && <div>{row.payee}</div>}
      {row.note && <div>{row.note}</div>}
      {row.voided_at && <div>Запись отменена. {row.void_reason}</div>}
    </div>
    {row.kind !== 'mechanic_unpaid' && <strong>{row.kind === 'customer_cash' ? '+' : '−'}{money(row.amount_kopeks)}</strong>}
    {!row.voided_at && (confirming
      ? <form onSubmit={cancel} aria-label="Подтверждение отмены">
        <label>Причина отмены<input required maxLength={240} value={reason} disabled={busy}
          onInput={event => setReason(event.currentTarget.value)} /></label>
        <div class="button-row">
          <button class="button" type="submit" disabled={busy || !reason.trim()}>Подтвердить отмену</button>
          <button class="button" type="button" disabled={busy} onClick={() => { setConfirming(false); setMessage(''); }}>Назад</button>
        </div>
        {message && <p role="alert">{message}</p>}
      </form>
      : <button class="button" type="button" onClick={() => setConfirming(true)}>Отменить запись</button>)}
  </article>;
}

function BankRow({ receipt }: { receipt: AlfortReceipt }) {
  return <article class="owner-board-card cash-activity-row" aria-label="Поступление ALFORT">
    <div>
      <strong>Поступление ALFORT</strong>
      <div>{movementDay(receipt.received_on)}{' · '}{methods.bank_byn}</div>
      {receipt.cancelled && <div>Поступление отменено</div>}
    </div>
    <strong>+{money(receipt.amount_kopeks)}</strong>
    <details>
      <summary>Акты в платеже ({receipt.lines.length})</summary>
      <ul>{receipt.lines.map(line => <li key={line.number}>
        Акт № {line.number}{' · '}{line.vehicle}{' · '}{money(line.amount_kopeks)}
      </li>)}</ul>
    </details>
  </article>;
}

export function OwnerCashFlow({ client, covered = false }: { client: Client; covered?: boolean }) {
  const [month, setMonth] = useState(() => workshopDay().slice(0, 7));
  const { cashSubmission: commands, financeChanges } = useOwnerData();
  const receipt = useSyncExternalStore(commands.subscribe, commands.get);
  const [adding, setAdding] = useState(false);
  const [activity, setActivity] = useState<ReturnType<typeof cashFlowForMonth> | null>(null);
  const [failed, setFailed] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const epoch = useRef(0);

  async function load(signal?: AbortSignal) {
    const current = ++epoch.current;
    setFailed(false);
    try {
      const [movements, receipts] = await Promise.all([
        readRpc<CashMovement[]>(client, 'garage_cash_movements', { p_month: month + '-01' }, signal),
        readRpc<AlfortReceipt[]>(client, 'garage_alfort_receipts', {}, signal),
      ]);
      if (current === epoch.current) setActivity(cashFlowForMonth(month, movements, receipts));
    } catch {
      if (current === epoch.current && !signal?.aborted) setFailed(true);
    }
  }

  useEffect(() => {
    // The finance menu can change receipts while this month stays mounted underneath.
    if (covered) return;
    const controller = new AbortController();
    // Keep an open cancellation form and its reason while revalidating this month.
    const revalidate = () => { void load(controller.signal); };
    financeChanges.addEventListener('receipts', revalidate);
    financeChanges.addEventListener('void', revalidate);
    revalidate();
    return () => {
      controller.abort();
      epoch.current++;
      financeChanges.removeEventListener('receipts', revalidate);
      financeChanges.removeEventListener('void', revalidate);
    };
  }, [client, month, covered, financeChanges]);

  useEffect(() => {
    if (covered || receipt?.state !== 'saved') return;
    const confirmation = receipt.args.p_kind === 'mechanic_unpaid' ? 'Отметка сохранена.' : 'Движение сохранено.';
    setAnnouncement(confirmation + (adding ? ' В форме остался другой черновик.' : ''));
    const savedMonth = receipt.args.p_moved_on.slice(0, 7);
    if (savedMonth === month) void load();
    else setMonth(savedMonth);
    commands.clear(receipt);
  }, [receipt, covered]);

  return <section class="owner-board owner-cash-flow">
    <h1 data-route-heading tabIndex={-1}>Движение денег</h1>
    <p>Фактические поступления и выплаты по дате движения. Исторические операции без подтверждённой даты в итог не входят.</p>
    <div class="cash-toolbar">
      <label>Месяц движения<input type="month" value={month} onChange={event => {
        if (/^\d{4}-\d{2}$/.test(event.currentTarget.value)) setMonth(event.currentTarget.value);
      }} /></label>
      {!adding && !receipt && <button class="button button-primary" type="button" onClick={() => { setAnnouncement(''); setAdding(true); }}>Добавить движение</button>}
    </div>
    {adding && <div hidden={!!receipt}>
      <MovementForm client={client} receipt={null} onClose={() => setAdding(false)} />
    </div>}
    {receipt && <MovementForm key={receipt.args.p_request_id + (receipt.state === 'rejected' ? '/edit' : '')}
      client={client} receipt={receipt} onClose={() => commands.clear(receipt)} />}
    {announcement && <p class="cash-confirmation" role="status">{announcement}</p>}
    {failed ? <p role="alert">Отчёт не загрузился.{' '}
      <button class="button" type="button" onClick={() => void load()}>Повторить</button>
    </p> : activity?.month !== month ? <p role="status">Загружаем движения…</p> : <>
      <dl class="owner-board-card cash-totals" aria-label="Итого за месяц">
        <div><dt>Поступления</dt><dd>{money(activity.inflowKopeks)}</dd></div>
        <div><dt>Выплаты и расходы</dt><dd>{money(activity.outflowKopeks)}</dd></div>
        <div><dt>Разница</dt><dd>{money(activity.netKopeks)}</dd></div>
      </dl>
      {activity.rows.length ? <ul class="cash-activity-list">
        {activity.rows.map(row => <li key={row.key}>
          {'movement' in row ? <ManualRow client={client} row={row.movement} /> : <BankRow receipt={row.receipt} />}
        </li>)}
      </ul> : <p>В этом месяце записей нет.</p>}
    </>}
  </section>;
}
