import { useEffect, useRef, useState } from 'preact/hooks';
import { decimal, hundredths, money } from './pay-model';
import { useOwnerData } from './owner-data';
import { WorkFields, WorkPayments, asWorkDraft, asWorks, ensureWorkSteps, wrappingPresent, type CustomWork } from './custom-order-works';
import { errorText, isConflict, read, type Staff } from './owner-model';
import { workshopDay, type Client, type Navigate } from './workspace-types';
import { formatOrderDay } from './order-calendar';
import { OrderSectionBar, PhotoShortcut, type OrderSection } from './order-section-bar';
import { OwnerOrderNote } from './owner-order-note';
import { OrderPhotos } from './order-photos';
import { confirmOrderDeletion, deleteOrder } from './order-delete';
import './owner-detail.css';
import type { CustomOrderSummary as Summary } from './dashboard-model';

type Item = { name: string; kopeks: number };
type CustomOrder = Summary & {
  services: string;
  works?: CustomWork[];
  customer_kopeks: number | null;
  payments: Item[];
  allocations: Item[];
  version: number;
};
type Line = { key: string; name: string; amount: string };

export function OrderType({ custom, change }: { custom: boolean; change: (custom: boolean) => void }) {
  return <label class="order-field">Тип заказа
    <select value={custom ? 'custom' : 'standard'} onChange={e => change(e.currentTarget.value === 'custom')}>
      <option value="standard">Стандарт</option><option value="custom">Кастомный</option>
    </select>
  </label>;
}

export function CustomOrderError({ retry }: { retry: () => void }) {
  return <p role="alert" class="notice">Не удалось загрузить кастомные заказы.{' '}
    <button type="button" class="button" onClick={retry}>Повторить</button></p>;
}

function lines(items: Item[]): Line[] {
  return items.map(i => ({ key: crypto.randomUUID(), name: i.name, amount: decimal(i.kopeks) }));
}
function items(rows: Line[]): Item[] | null {
  const result: Item[] = [];
  for (const row of rows) {
    const kopeks = hundredths(row.amount), name = row.name.trim();
    if (!name || kopeks === null) return null;
    result.push({ name, kopeks });
  }
  return result;
}
function AmountLines({ title, nameLabel, rows, change, addLabel }: {
  title: string; nameLabel: string; rows: Line[]; change: (rows: Line[]) => void; addLabel: string;
}) {
  const edit = (key: string, values: Partial<Line>) => change(rows.map(r => r.key === key ? { ...r, ...values } : r));
  return <fieldset><legend>{title}</legend>
    {rows.map((r, i) => <div class="form-grid" key={r.key}>
      <label>{nameLabel} {i + 1}<input value={r.name} required maxLength={240}
        onInput={e => edit(r.key, { name: e.currentTarget.value })} /></label>
      <label>Сумма, BYN<input inputMode="decimal" value={r.amount} required
        onInput={e => edit(r.key, { amount: e.currentTarget.value })} /></label>
      <button class="button" type="button" aria-label={'Убрать строку ' + (i + 1) + ' · ' + title}
        onClick={() => change(rows.filter(row => row.key !== r.key))}>Убрать</button>
    </div>)}
    <button class="button" type="button" onClick={() => change([...rows, { key: crypto.randomUUID(), name: '', amount: '' }])}>{addLabel}</button>
  </fieldset>;
}

function BackToList({ href, close }: { href: string; close(): void }) {
  return <a class="order-back" href={href} onClick={event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    close();
  }}>К списку заказов</a>;
}

export function CustomOrderPage({ client, record, navigate, close = () => navigate('orders'), returnHash = '#orders' }: {
  client: Client; record: string; navigate: Navigate; close?: () => void; returnHash?: string;
}) {
  const creating = record === 'new';
  const [loaded, setLoaded] = useState<CustomOrder | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (creating) return;
    let live = true;
    read<CustomOrder>(client, 'garage_custom_orders', { p_order_id: record })
      .then(row => { if (live) { setLoaded(row); setError(''); } })
      .catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [client, record, creating, attempt]);
  if (!creating && !loaded) return <div><BackToList href={returnHash} close={close} />
    {error ? <p role="alert">{error} <button type="button" class="button" onClick={() => setAttempt(n => n + 1)}>Повторить</button></p>
      : <p role="status">Загрузка заказа…</p>}</div>;
  return <CustomOrderEditor client={client} seed={loaded} navigate={navigate} close={close} returnHash={returnHash} />;
}

function CustomOrderEditor({ client, seed, navigate, close, returnHash }: {
  client: Client; seed: CustomOrder | null; navigate: Navigate; close: () => void; returnHash: string;
}) {
  const [vehicle, setVehicle] = useState(seed?.vehicle ?? '');
  const [visitDate, setDate] = useState(seed?.visit_date ?? workshopDay());
  const [services, setServices] = useState(seed?.services ?? '');
  const [status, setStatus] = useState<Summary['status']>(seed?.status ?? 'open');
  const [customer, setCustomer] = useState(seed?.customer_kopeks == null ? '' : decimal(seed.customer_kopeks));
  const [payments, setPayments] = useState<Line[]>(() => lines(seed?.payments ?? []));
  const store = useOwnerData();
  const [roster, setRoster] = useState<Staff[]>([]);
  const [rosterError, setRosterError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    store.staff.read(attempt > 0).then(people => {
      if (!cancelled) { setRoster(people); setRosterError(false); }
    }).catch(() => { if (!cancelled) setRosterError(true); });
    return () => { cancelled = true; };
  }, [store, attempt]);
  const [rows, setRows] = useState(() => asWorkDraft(seed?.works ?? []));
  const [allocations, setAllocations] = useState<Line[]>(() => lines(seed?.allocations ?? []));
  const [savedOrder, setSavedOrder] = useState(seed);
  const [section, setSection] = useState<OrderSection>(seed ? 'overview' : 'create');
  const [photosVisited, setPhotosVisited] = useState(false);
  const photoPanel = useRef<HTMLDivElement>(null);
  function choose(next: OrderSection) {
    if (next === 'photos') setPhotosVisited(true);
    setSection(next);
  }
  const editSection = seed ? 'edit' : 'create';
  const version = savedOrder?.version ?? 0;
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [conflict, setConflict] = useState(false);
  const [failed, setFailed] = useState(false);
  const live = useRef(true), lock = useRef(false);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const deleteRequest = useRef<{ version: number; id: string } | null>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const price = customer.trim() ? hundredths(customer) : null;
  const pay = items(payments), expenses = items(allocations);
  const works = asWorks(rows, roster);
  const accrued = works?.flatMap(work => work.payments) ?? [];
  const duplicate = pay?.some(p => accrued.some(a => {
    const name = p.name.toLowerCase();
    const currentName = roster.find(person => person.id === a.mechanic_id)?.name.trim().toLowerCase();
    return name === a.name.trim().toLowerCase() || name === currentName;
  }));
  const balance = price !== null && pay && expenses && works && !duplicate
    ? price - [...pay, ...expenses, ...accrued].reduce((sum, row) => sum + row.kopeks, 0) : null;
  const draft = { vehicle: vehicle.trim(), visit_date: visitDate, services, status, customer_kopeks: price, payments: pay, allocations: expenses, works };
  const dirty = !savedOrder || vehicle.trim() !== savedOrder.vehicle || visitDate !== savedOrder.visit_date ||
    JSON.stringify(works) !== JSON.stringify(asWorks(asWorkDraft(savedOrder.works ?? []), roster)) ||
    services !== savedOrder.services || status !== savedOrder.status || price !== savedOrder.customer_kopeks ||
    (customer.trim() !== '' && price === null) ||
    JSON.stringify(pay) !== JSON.stringify(savedOrder.payments.map(({name, kopeks}) => ({name, kopeks}))) ||
    JSON.stringify(expenses) !== JSON.stringify(savedOrder.allocations.map(({name, kopeks}) => ({name, kopeks})));
  async function save(nextStatus = status) {
    if (lock.current || conflict) return;
    setFailed(true);
    if (!works || duplicate || (nextStatus === 'closed' && works.some(row => !row.payments.length))) {
      const invalidName = rows.some(row => !row.name.trim() || row.kind === 'work' && /^(подготовка|загрев)$/iu.test(row.name.trim()));
      setSection(invalidName ? editSection : 'payroll');
      setMessage(duplicate ? 'Исполнитель указан и в начислениях, и в отдельных выплатах. Сверьте обе записи.' :
        invalidName ? 'Введите название работы. Подготовка и загрев добавляются автоматически.' :
        'Укажите фактических исполнителей и начисления по работам. Если начисления нет, введите 0.');
      return;
    }
    if (!vehicle.trim() || !visitDate || (customer.trim() && price === null) || !pay || !expenses) {
      if (!vehicle.trim() || !visitDate) {
        setSection(editSection);
        setMessage('Укажите автомобиль и дату заказа.');
      } else if (!pay) {
        setSection('payroll');
        setMessage('Для каждой выплаты укажите исполнителя и сумму с точностью до копейки.');
      } else {
        setSection('prices');
        setMessage('Проверьте сумму для клиента, названия и суммы расходов.');
      }
      return;
    }
    lock.current = true; setSaving(true); setMessage('');
    const args = { p_order_id: seed?.id ?? null, p_expected_version: version, p_order: { ...draft, status: nextStatus } };
    const payload = JSON.stringify(args);
    if (request.current?.payload !== payload) request.current = { payload, id: crypto.randomUUID() };
    try {
      const result = await read<CustomOrder>(client, 'garage_save_custom_order', { ...args, p_request_id: request.current.id });
      window.dispatchEvent(new Event('garage-orders-changed'));
      if (!live.current) return;
      request.current = null;
      setFailed(false); setMessage(nextStatus === status ? 'Кастомный заказ сохранён.' : 'Заказ принят и закрыт.');
      setRows(asWorkDraft(result.works ?? [])); setSavedOrder(result); setStatus(result.status);
      if (!seed) navigate('orders', 'custom-' + result.id);
    } catch (e) {
      if (live.current) {
        setConflict(isConflict(e));
        setMessage((e as { code?: string })?.code === '22023'
          ? 'Проверьте работы, исполнителей и суммы в заказе.' : errorText(e));
      }
    } finally {
      lock.current = false;
      if (live.current) setSaving(false);
    }
  }
  async function remove() {
    if (!savedOrder || lock.current || conflict || !confirmOrderDeletion(savedOrder.vehicle)) return;
    lock.current = true;
    setSaving(true); setFailed(true); setMessage('');
    if (deleteRequest.current?.version !== version) deleteRequest.current = { version, id: crypto.randomUUID() };
    try {
      await deleteOrder(client, savedOrder.id, true, version, deleteRequest.current.id);
      window.dispatchEvent(new Event('garage-orders-changed'));
      if (live.current) close();
    } catch (failure) {
      if (live.current) { setConflict(isConflict(failure)); setMessage(errorText(failure)); }
    } finally {
      lock.current = false;
      if (live.current) setSaving(false);
    }
  }
  return <article class="owner-order-detail order-sheet custom-order-form">
    <BackToList href={returnHash} close={close} />
    {seed ? <div class="order-sheet-title"><span>Кастомный заказ</span></div> :
      <OrderType custom change={() => navigate('orders', 'new')} />}
    <OrderSectionBar selected={section} change={choose}
      sections={seed ? ['overview', 'prices', 'payroll', 'edit', 'photos'] : ['create', 'prices', 'payroll']} />
    <header class="order-detail-head"><h2>{savedOrder?.vehicle || 'Новый кастомный заказ'}</h2>
      {savedOrder && <span class={'owner-board-phase phase-' + (savedOrder.status === 'closed' ? 'closed' : 'active')}>
        {savedOrder.status === 'closed' ? 'Закрыт' : 'Открыт'}
      </span>}
    </header>
    {seed && <div class="order-section-body" hidden={section !== 'overview'}>
      <dl class="order-facts"><div><dt>Дата заказа</dt><dd>{formatOrderDay(savedOrder!.visit_date)}</dd></div></dl>
      <section class="order-scope"><h3>Состав работ</h3>
        <p class="order-detail-instructions">{savedOrder?.services || (!savedOrder?.works?.length && 'Работы пока не указаны.')}</p>
        {!!savedOrder?.works?.length && <ul>{savedOrder.works.map(row => <li key={row.id}>
          <strong>{row.name}</strong>{row.payments.length > 0 && ' · ' + row.payments.map(p => p.name).join(', ')}
        </li>)}</ul>}
      </section>
      <footer class="order-sheet-footer">
        {savedOrder?.status === 'open' && <div class="order-accept-row">
          <button class="button button-primary" type="button" disabled={saving || conflict || dirty} onClick={() => void save('closed')}>
            Принять и закрыть заказ
          </button>
          {dirty && <span class="field-hint">Сохраните изменения перед закрытием заказа.</span>}
        </div>}
        <OwnerOrderNote client={client} orderId={seed.id} custom />
        <div class="order-footer-actions"><PhotoShortcut open={() => {
          choose('photos');
          requestAnimationFrame(() => photoPanel.current?.focus());
        }} />
          <button class="order-cancel-link" type="button" disabled={saving || conflict} onClick={() => void remove()}>Удалить заказ</button>
        </div>
      </footer>
    </div>}
    {savedOrder && photosVisited && <div class="order-section-body" hidden={section !== 'photos'} ref={photoPanel} tabIndex={-1}>
      <OrderPhotos client={client} orderId={savedOrder.id} upload={savedOrder.status === 'open'} initialLoad custom />
    </div>}
    <form class="custom-order-editor" noValidate onSubmit={e => { e.preventDefault(); void save(); }}>
      <fieldset class="order-section-body" disabled={saving} hidden={section !== editSection}>
        <legend>Данные заказа</legend>
        <div class="form-grid">
          <label>Автомобиль<input required maxLength={240} value={vehicle} onInput={e => setVehicle(e.currentTarget.value)} /></label>
          <label>Дата заказа<input type="date" required value={visitDate} onInput={e => setDate(e.currentTarget.value)} /></label>
          <label>Состояние<select value={status} onChange={e => setStatus(e.currentTarget.value as Summary['status'])}>
            <option value="open">Открыт</option><option value="closed">Закрыт</option>
          </select></label>
        </div>
        <label class="order-field">Работы<textarea rows={3} maxLength={12000} value={services} onInput={e => {
          const value = e.currentTarget.value;
          setServices(value); setRows(ensureWorkSteps(rows, value));
        }} /></label>
        <WorkFields rows={rows} fixedSteps={wrappingPresent(rows, services)} change={next => setRows(ensureWorkSteps(next, services))} />
      </fieldset>
      <fieldset disabled={saving} class="order-section-body custom-distribution" hidden={section !== 'prices'}>
        <legend>Цены и расходы</legend>
        <label class="order-field">Сумма для клиента, BYN<input inputMode="decimal" value={customer} onInput={e => setCustomer(e.currentTarget.value)} /></label>
        <AmountLines title="Расходы и прочее распределение" nameLabel="Назначение (например, плёнка)" addLabel="Добавить расход или распределение" rows={allocations} change={setAllocations} />
        {balance !== null && <p>Свободный остаток <strong>{money(balance)}</strong></p>}
      </fieldset>
      <fieldset disabled={saving} class="order-section-body custom-distribution" hidden={section !== 'payroll'}>
        <legend>Оплата механиков</legend>
        {rosterError && <p role="alert">Не удалось загрузить механиков. <button type="button" onClick={() => retry(n => n + 1)}>Повторить</button></p>}
        <WorkPayments rows={rows} roster={roster} change={setRows} />
        <AmountLines title="Отдельные выплаты исполнителям" nameLabel="Имя исполнителя" addLabel="Добавить отдельную выплату" rows={payments} change={setPayments} />
      </fieldset>
      {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
      {conflict && <button class="button" type="button" onClick={() => window.location.reload()}>Загрузить сохранённую версию</button>}
      {(section !== 'overview' && section !== 'photos' || dirty) && <button type="submit" class="button button-primary" disabled={saving || conflict}>
        {saving ? 'Сохранение…' : 'Сохранить заказ'}
      </button>}
    </form>
  </article>;
}
