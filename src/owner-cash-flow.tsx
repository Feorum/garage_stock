import { useEffect, useRef, useState } from 'preact/hooks';
import { formatOrderDay } from './order-calendar';
import { decimal, hundredths } from './pay-model';
import { readRpc, uncertainWrite } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';
import './owner-cash-flow.css';

const kinds = {
  customer_cash: 'Наличные от клиента',
  mechanic: 'Выплата механику',
  contractor: 'Выплата подрядчику',
  materials: 'Расходники',
  rent: 'Аренда',
  other: 'Прочий расход',
  mechanic_unpaid: 'Выплата ожидается',
};
const methods = { cash: 'Наличные', bank_byn: 'Б/н BYN', none: 'Отметка без движения денег' };
type Kind = keyof typeof kinds;
type Method = keyof typeof methods;
type Order = {
  id: string;
  custom: boolean;
  number: string | null;
  vehicle: string;
  order_day: string;
  customer_kopeks: number | null;
};
type Mechanic = { id: string; name: string; active: boolean; email?: string | null };
type Movement = {
  id: string;
  moved_on: string;
  kind: Kind;
  amount_kopeks: number;
  method: Method;
  order_id: string | null;
  custom: boolean;
  order_number: string | null;
  vehicle: string | null;
  order_available: boolean;
  payee: string | null;
  note: string;
  voided_at: string | null;
  void_reason: string | null;
};
type Receipt = {
  id: string;
  received_on: string;
  amount_kopeks: number;
  cancelled: boolean;
  lines: Array<{ order_id: string | null; number: string; vehicle: string; amount_kopeks: number }>;
};
type Activity = { month: string; movements: Movement[]; receipts: Receipt[] };

const currencyFormat = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'BYN', currencyDisplay: 'code' });

function cashMoney(kopeks: bigint | number) {
  const total = BigInt(kopeks);
  const whole = total / 100n;
  const fraction = (total < 0n ? -(total % 100n) : total % 100n).toString().padStart(2, '0');
  // Preserve the minus sign for negative amounts below one BYN, without rounding.
  const signedWhole = whole === 0n && total < 0n ? -0 : whole;
  return currencyFormat.formatToParts(signedWhole)
    .map(part => part.type === 'fraction' ? fraction : part.value).join('');
}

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

function MovementForm({ client, onSaved, onClose }: {
  client: Client; onSaved(day: string, marker: boolean): void; onClose(): void;
}) {
  const [kind, setKind] = useState<Kind>('customer_cash');
  const [method, setMethod] = useState<'cash' | 'bank_byn'>('cash');
  const [day, setDay] = useState('');
  const [amount, setAmount] = useState('');
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<Order | null>(null);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [roster, setRoster] = useState<Mechanic[] | null>(null);
  const [mechanic, setMechanic] = useState('');
  const [contractor, setContractor] = useState('');
  const [note, setNote] = useState('');
  const [sourceConfirmed, setSourceConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const [ordersFailed, setOrdersFailed] = useState(false);
  const [rosterFailed, setRosterFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [rosterAttempt, setRosterAttempt] = useState(0);
  const [writing, setWriting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const writingRef = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const customerCash = kind === 'customer_cash';
  const marker = kind === 'mechanic_unpaid';
  const needsMechanic = kind === 'mechanic' || marker;
  const needsOrder = customerCash || needsMechanic || kind === 'contractor';
  const knownAmount = customerCash ? order?.customer_kopeks : null;
  const today = workshopDay();

  useEffect(() => {
    if (!needsOrder) return;
    const controller = new AbortController();
    setOrders(null);
    setOrdersFailed(false);
    const timer = setTimeout(() => {
      void readRpc<Order[]>(client, 'garage_cash_entry_orders', { p_kind: kind, p_query: query.trim() }, controller.signal)
        .then(result => { if (!controller.signal.aborted) setOrders(result); })
        .catch(() => { if (!controller.signal.aborted) setOrdersFailed(true); });
    }, query ? 180 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [client, kind, query, needsOrder, searchAttempt]);

  useEffect(() => {
    if (!needsMechanic) return;
    const controller = new AbortController();
    setRoster(null);
    setRosterFailed(false);
    void readRpc<Mechanic[]>(client, 'garage_mechanic_accounts', {}, controller.signal)
      .then(result => { if (!controller.signal.aborted) setRoster(result.filter(profile => profile.active)); })
      .catch(() => { if (!controller.signal.aborted) setRosterFailed(true); });
    return () => controller.abort();
  }, [client, needsMechanic, rosterAttempt]);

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

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (writingRef.current || (needsOrder && !order)) return;
    const amountKopeks = marker ? 0 : hundredths(amount);
    if (amountKopeks === null || (!marker && amountKopeks <= 0)) {
      setMessage('Укажите сумму больше нуля с точностью до копейки.');
      return;
    }
    const args = {
      p_kind: kind,
      p_moved_on: day,
      p_amount_kopeks: amountKopeks,
      p_method: marker ? 'none' : customerCash ? 'cash' : method,
      p_order_id: needsOrder ? order?.id : null,
      p_custom: needsOrder && Boolean(order?.custom),
      p_mechanic_id: needsMechanic ? mechanic : null,
      p_contractor: kind === 'contractor' ? contractor.trim() : null,
      p_note: note.trim(),
      p_confirmed_from_source: customerCash && knownAmount == null && sourceConfirmed,
    };
    const key = JSON.stringify(args);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    writingRef.current = true;
    setWriting(true);
    setMessage('');
    try {
      await readRpc<string>(client, 'garage_add_cash_movement', { ...args, p_request_id: request.current.id });
      onSaved(day, marker);
    } catch (error) {
      const problem = error as { code?: string; status?: number; message?: string };
      const lost = uncertainWrite(problem);
      setUncertain(lost);
      setMessage(lost ? 'Сохранение не подтверждено. Повторите отправку той же записи.' : operationError(problem, kind));
      if (!lost && (problem.code === '40001' || problem.code === '23505') && customerCash) {
        selectOrder(null);
        setSearchAttempt(number => number + 1);
      }
    } finally {
      writingRef.current = false;
      setWriting(false);
    }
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
        <label>Поиск заказа<input type="search" maxLength={120} value={query} placeholder="Машина, номер заказа или VIN"
          onInput={event => { setQuery(event.currentTarget.value); setOrders(null); selectOrder(null); }} /></label>
        <label>Заказ<select required value={order ? orderKey(order) : ''} disabled={orders === null}
          onChange={event => {
            const id = event.currentTarget.value;
            selectOrder(orders?.find(option => orderKey(option) === id) ?? null);
          }}>
          <option value="">{orders === null ? 'Загрузка заказов…' : 'Выберите заказ'}</option>
          {orders?.map(option => <option key={orderKey(option)} value={orderKey(option)}>{option.vehicle}
            {' · '}{option.number || 'Кастомный заказ'}{' · '}{formatOrderDay(option.order_day)}
          </option>)}
        </select></label>
        {ordersFailed && <p role="alert">Заказы не загрузились.{' '}
          <button type="button" class="button" onClick={() => setSearchAttempt(value => value + 1)}>Повторить поиск</button>
        </p>}
        {orders?.length === 0 && <p>Подходящих заказов нет.</p>}
      </>}
      {needsMechanic && <label>Учётная запись механика<select value={mechanic} required disabled={roster === null}
        onChange={event => setMechanic(event.currentTarget.value)}>
        <option value="">{roster === null ? 'Загрузка механиков…' : 'Выберите получателя'}</option>
        {roster?.map(profile => <option key={profile.id} value={profile.id}>
          {profile.name}{roster.some(other => other.name === profile.name && other.id !== profile.id)
            ? ' · ' + (profile.email || profile.id.slice(0, 8)) : ''}
        </option>)}
      </select></label>}
      {needsMechanic && rosterFailed && <p role="alert">Список механиков не загрузился.{' '}
        <button type="button" class="button" onClick={() => setRosterAttempt(value => value + 1)}>Повторить загрузку</button>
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
        disabled={writing || (needsOrder && !order) || (needsMechanic && !mechanic)}>
        {uncertain ? 'Повторить сохранение' : marker ? 'Сохранить отметку' : 'Сохранить движение'}
      </button>
      <button class="button" type="button" disabled={writing || uncertain} onClick={onClose}>Закрыть форму</button>
    </div>
    {message && <p role="alert">{message}</p>}
  </form>;
}

function ManualRow({ client, row, refresh }: { client: Client; row: Movement; refresh(): Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const guard = useRef(false);
  const orderLabel = [row.vehicle, row.order_number].filter(Boolean).join(' · ');
  const href = '#orders/' + (row.custom ? 'custom-' : '') + row.order_id;

  async function cancel(event: SubmitEvent) {
    event.preventDefault();
    if (guard.current || !reason.trim()) return;
    guard.current = true;
    setBusy(true);
    setMessage('');
    try {
      await readRpc<string>(client, 'garage_void_cash_movement', { p_id: row.id, p_reason: reason.trim() });
      setConfirming(false);
      await refresh();
    } catch (error) {
      if ((error as { code?: string }).code === '40001') {
        setConfirming(false);
        await refresh();
      } else {
        setMessage('Отмена не подтверждена. Повторите с той же причиной.');
      }
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  return <article class="owner-board-card cash-activity-row" aria-label={kinds[row.kind]}>
    <div>
      <strong>{kinds[row.kind]}</strong>
      <div>{movementDay(row.moved_on)}{' · '}{methods[row.method]}</div>
      {row.vehicle && <div>{row.order_available ? <a href={href}>{orderLabel}</a> : <span>{orderLabel}</span>}</div>}
      {row.payee && <div>{row.payee}</div>}
      {row.note && <div>{row.note}</div>}
      {row.voided_at && <div>Запись отменена. {row.void_reason}</div>}
    </div>
    {row.kind !== 'mechanic_unpaid' && <strong>{row.kind === 'customer_cash' ? '+' : '−'}{cashMoney(row.amount_kopeks)}</strong>}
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

function BankRow({ receipt }: { receipt: Receipt }) {
  return <article class="owner-board-card cash-activity-row" aria-label="Поступление ALFORT">
    <div>
      <strong>Поступление ALFORT</strong>
      <div>{movementDay(receipt.received_on)}{' · '}{methods.bank_byn}</div>
      {receipt.cancelled && <div>Поступление отменено</div>}
    </div>
    <strong>+{cashMoney(receipt.amount_kopeks)}</strong>
    <details>
      <summary>Акты в платеже ({receipt.lines.length})</summary>
      <ul>{receipt.lines.map(line => <li key={line.number}>
        Акт № {line.number}{' · '}{line.vehicle}{' · '}{cashMoney(line.amount_kopeks)}
      </li>)}</ul>
    </details>
  </article>;
}

export function OwnerCashFlow({ client }: { client: Client }) {
  const [month, setMonth] = useState(() => workshopDay().slice(0, 7));
  const [adding, setAdding] = useState(false);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [failed, setFailed] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const epoch = useRef(0);

  async function load(signal?: AbortSignal) {
    const current = ++epoch.current;
    setFailed(false);
    try {
      const [movements, receipts] = await Promise.all([
        readRpc<Movement[]>(client, 'garage_cash_movements', { p_month: month + '-01' }, signal),
        readRpc<Receipt[]>(client, 'garage_alfort_receipts', {}, signal),
      ]);
      if (current === epoch.current) setActivity({
        month, movements,
        receipts: receipts.filter(receipt => receipt.received_on.startsWith(month + '-')),
      });
    } catch {
      if (current === epoch.current && !signal?.aborted) setFailed(true);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setActivity(null);
    void load(controller.signal);
    return () => { controller.abort(); epoch.current++; };
  }, [client, month]);

  let inflows = 0n;
  let outflows = 0n;
  const rows = [
    ...(activity?.movements ?? []).map(row => {
      if (!row.voided_at && row.kind === 'customer_cash') inflows += BigInt(row.amount_kopeks);
      if (!row.voided_at && row.kind !== 'customer_cash' && row.kind !== 'mechanic_unpaid') outflows += BigInt(row.amount_kopeks);
      return { key: 'manual:' + row.id, day: row.moved_on, element: <ManualRow client={client} row={row} refresh={load} /> };
    }),
    ...(activity?.receipts ?? []).map(receipt => {
      if (!receipt.cancelled) inflows += BigInt(receipt.amount_kopeks);
      return { key: 'bank:' + receipt.id, day: receipt.received_on, element: <BankRow receipt={receipt} /> };
    }),
  ].sort((a, b) => b.day.localeCompare(a.day));

  return <section class="owner-board owner-cash-flow">
    <h1 data-route-heading tabIndex={-1}>Движение денег</h1>
    <p>Фактические поступления и выплаты по дате движения. Исторические операции без подтверждённой даты в итог не входят.</p>
    <div class="cash-toolbar">
      <label>Месяц движения<input type="month" value={month} onChange={event => {
        if (/^\d{4}-\d{2}$/.test(event.currentTarget.value)) setMonth(event.currentTarget.value);
      }} /></label>
      {!adding && <button class="button button-primary" type="button" onClick={() => setAdding(true)}>Добавить движение</button>}
    </div>
    {adding && <MovementForm client={client} onClose={() => setAdding(false)} onSaved={(day, marker) => {
      setAdding(false);
      setAnnouncement(marker ? 'Отметка сохранена.' : 'Движение сохранено.');
      const savedMonth = day.slice(0, 7);
      if (savedMonth === month) void load();
      else setMonth(savedMonth);
    }} />}
    <p class="sr-only" role="status">{announcement}</p>
    {failed ? <p role="alert">Отчёт не загрузился.{' '}
      <button class="button" type="button" onClick={() => void load()}>Повторить</button>
    </p> : activity?.month !== month ? <p role="status">Загружаем движения…</p> : <>
      <dl class="owner-board-card cash-totals" aria-label="Итого за месяц">
        <div><dt>Поступления</dt><dd>{cashMoney(inflows)}</dd></div>
        <div><dt>Выплаты и расходы</dt><dd>{cashMoney(outflows)}</dd></div>
        <div><dt>Разница</dt><dd>{cashMoney(inflows - outflows)}</dd></div>
      </dl>
      {rows.length ? <ul class="cash-activity-list">{rows.map(row => <li key={row.key}>{row.element}</li>)}</ul>
        : <p>В этом месяце записей нет.</p>}
    </>}
  </section>;
}
