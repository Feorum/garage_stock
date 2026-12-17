import { useEffect, useRef, useState } from 'preact/hooks';
import { decimal, money } from './pay-model';
import { useOwnerData } from './owner-data';
import { WorkFields, WorkPayments } from './custom-order-works';
import {
  asWorkDraft, customOrderDraft, customOrderIssue, ensureWorkSteps, workPriceSummary, wrappingPresent,
  type CustomOrder, type CustomerPriceMode, type AmountLine, type NamedAmount,
} from './custom-order-model';
import { errorText, isConflict, read, type Staff } from './owner-model';
import { workshopDay, type Client, type Navigate } from './workspace-types';
import { formatOrderDay } from './order-calendar';
import { OrderType } from './order-type';
import { OrderSectionBar, PhotoShortcut, type OrderSection } from './order-section-bar';
import { OwnerOrderNote } from './owner-order-note';
import { OrderPhotos } from './order-photos';
import { confirmOrderDeletion, deleteOrder } from './order-delete';
import './owner-detail.css';

export function CustomOrderError({ retry }: { retry: () => void }) {
  return <p role="alert" class="notice">Не удалось загрузить кастомные заказы.{' '}
    <button type="button" class="button" onClick={retry}>Повторить</button></p>;
}

function amountLines(items: NamedAmount[]): AmountLine[] {
  return items.map(i => ({ key: crypto.randomUUID(), name: i.name, amount: decimal(i.kopeks) }));
}
function AmountLines({ title, nameLabel, rows, change, addLabel }: {
  title: string; nameLabel: string; rows: AmountLine[]; change: (rows: AmountLine[]) => void; addLabel: string;
}) {
  const edit = (key: string, values: Partial<AmountLine>) => change(rows.map(r => r.key === key ? { ...r, ...values } : r));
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

function CustomerTotal({ total, mode, workPrices }: {
  total: number | null; mode: CustomerPriceMode; workPrices: ReturnType<typeof workPriceSummary>;
}) {
  return <div class="custom-client-total" aria-live="polite" aria-atomic="true">
    <span>Итого для клиента <small>{mode === 'works' ? 'По ценам работ' : 'Указано вручную'}</small>
      {mode === 'manual' && workPrices.count > 0 && <small>
        {workPrices.total === null ? 'Не все работы оценены' : 'По ценам работ — ' + money(workPrices.total)}
      </small>}
    </span>
    <strong>{total === null ? 'Сумма неизвестна' : money(total)}</strong>
  </div>;
}

function BackToList({ href, close }: { href: string; close(): void }) {
  if (!href) return null;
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
  const [firstDate] = useState(() => seed?.visit_date ?? workshopDay());
  const [visitDate, setDate] = useState(firstDate);
  const [services, setServices] = useState(seed?.services ?? '');
  const [status, setStatus] = useState<CustomOrder['status']>(seed?.status ?? 'open');
  const [priceMode, setPriceMode] = useState<CustomerPriceMode>(seed?.customer_price_mode ?? (seed ? 'manual' : 'works'));
  const [customer, setCustomer] = useState(seed?.customer_kopeks == null || priceMode === 'works' ? '' : decimal(seed.customer_kopeks));
  const [separatePayments, setSeparatePayments] = useState<AmountLine[]>(() => amountLines(seed?.payments ?? []));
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
  const [allocations, setAllocations] = useState<AmountLine[]>(() => amountLines(seed?.allocations ?? []));
  const [savedOrder, setSavedOrder] = useState(seed);
  const [section, setSection] = useState<OrderSection>(seed ? 'overview' : 'create');
  const [photosVisited, setPhotosVisited] = useState(false);
  const photoPanel = useRef<HTMLDivElement>(null);
  const manualPricing = useRef<HTMLInputElement>(null);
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
  const draft = customOrderDraft({
    vehicle, visitDate, services, status, customer, priceMode, separatePayments, allocations, rows,
  }, roster, savedOrder);
  const { dirty, balance } = draft;

  async function save(nextStatus = status) {
    if (lock.current || conflict) return;
    setFailed(true);
    const issue = customOrderIssue(draft, nextStatus);
    if (issue) {
      setSection(issue.section === 'details' ? editSection : issue.section);
      setMessage(issue.message);
      return;
    }
    lock.current = true; setSaving(true); setMessage('');
    const args = { p_order_id: seed?.id ?? null, p_expected_version: version, p_order: { ...draft.order, status: nextStatus } };
    const payload = JSON.stringify(args);
    if (request.current?.payload !== payload) request.current = { payload, id: crypto.randomUUID() };
    try {
      const result = await read<CustomOrder>(client, 'garage_save_custom_order', { ...args, p_request_id: request.current.id });
      window.dispatchEvent(new Event('garage-orders-changed'));
      if (!live.current) return;
      request.current = null;
      setFailed(false); setMessage(nextStatus === status ? 'Кастомный заказ сохранён.' : 'Заказ принят и закрыт.');
      setPriceMode(result.customer_price_mode ?? 'manual');
      setCustomer(result.customer_price_mode === 'works' || result.customer_kopeks == null ? '' : decimal(result.customer_kopeks));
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
    {seed && <BackToList href={returnHash} close={close} />}
    {seed ? <div class="order-sheet-title"><span>Кастомный заказ</span></div> :
      <OrderType custom disabled={saving} change={() => navigate('orders', 'new')}
        dirty={!!(vehicle || services || customer || priceMode !== 'works' || separatePayments.length || allocations.length || rows.length ||
          status !== 'open' || visitDate !== firstDate)} />}
    <OrderSectionBar selected={section} change={choose}
      sections={seed ? ['overview', 'prices', 'payroll', 'edit', 'photos'] : ['create', 'prices', 'payroll']} />
    {savedOrder && <header class="order-detail-head"><h2>{savedOrder.vehicle}</h2>
      <span class={'owner-board-phase phase-' + (savedOrder.status === 'closed' ? 'closed' : 'active')}>
        {savedOrder.status === 'closed' ? 'Закрыт' : 'Открыт'}
      </span>
    </header>}
    {seed && <div class="order-section-body" hidden={section !== 'overview'}>
      <dl class="order-facts"><div><dt>Дата заказа</dt><dd>{formatOrderDay(savedOrder!.visit_date)}</dd></div></dl>
      <section class="order-scope custom-work-overview"><h3>Состав работ</h3>
        {!!savedOrder?.works?.length && <ul>{savedOrder.works.map(row => <li key={row.id}>
          <div>
            <strong>{row.name}</strong>
            {row.payments.length > 0 && <span class="custom-work-people">{row.payments.map(p => p.name).join(', ')}</span>}
          </div>
          {row.kind === 'work' && row.price_kopeks != null
            ? <strong>{money(row.price_kopeks)}</strong>
            : <small>{row.kind === 'work' ? 'Цена не указана' : 'Этап оклейки'}</small>}
        </li>)}</ul>}
        {(savedOrder?.services || !savedOrder?.works?.length) &&
          <p class="order-detail-instructions">{savedOrder?.services || 'Работы пока не указаны.'}</p>}
      </section>
      {savedOrder && <CustomerTotal total={savedOrder.customer_kopeks} mode={savedOrder.customer_price_mode ?? 'manual'}
        workPrices={workPriceSummary(asWorkDraft(savedOrder.works ?? []))} />}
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
          <label>Состояние<select value={status} onChange={e => setStatus(e.currentTarget.value as CustomOrder['status'])}>
            <option value="open">Открыт</option><option value="closed">Закрыт</option>
          </select></label>
        </div>
        <WorkFields rows={rows} fixedSteps={wrappingPresent(rows, services)} change={next => setRows(ensureWorkSteps(next, services))} />
        <div class="custom-price-summary">
          <CustomerTotal total={draft.order.customer_kopeks} mode={priceMode} workPrices={draft.workPrices} />
          {priceMode === 'works' && draft.order.customer_kopeks === null && !draft.workPrices.invalid && !draft.workPrices.overflow &&
            <small>Итог появится, когда у каждой работы будет цена.</small>}
          <button type="button" class="button" onClick={() => {
            choose('prices');
            requestAnimationFrame(() => manualPricing.current?.focus());
          }}>Настроить сумму для клиента</button>
        </div>
        <label class="order-field">Дополнительное описание работ<textarea rows={3} maxLength={12000} value={services} onInput={e => {
          const value = e.currentTarget.value;
          setServices(value); setRows(ensureWorkSteps(rows, value));
        }} /></label>
      </fieldset>
      <fieldset disabled={saving} class="order-section-body custom-distribution" hidden={section !== 'prices'}>
        <legend>Цены и расходы</legend>
        <div class="custom-price-summary">
          <CustomerTotal total={draft.order.customer_kopeks} mode={priceMode} workPrices={draft.workPrices} />
          <label class="custom-wrap-choice">
            <input type="checkbox" ref={manualPricing} checked={priceMode === 'manual'} onChange={e => {
              const manual = e.currentTarget.checked;
              if (manual && customer === '' && draft.workPrices.total !== null) setCustomer(decimal(draft.workPrices.total));
              setPriceMode(manual ? 'manual' : 'works');
            }} />
            Указать общую сумму вручную
          </label>
          {priceMode === 'manual' &&
            <label class="order-field">Сумма для клиента, BYN<input class="custom-work-price" inputMode="decimal"
              value={customer} onInput={e => setCustomer(e.currentTarget.value)} /></label>}
        </div>
        <AmountLines title="Расходы и прочее распределение" nameLabel="Назначение (например, плёнка)" addLabel="Добавить расход или распределение" rows={allocations} change={setAllocations} />
        {balance !== null && <p>Свободный остаток <strong>{money(balance)}</strong></p>}
      </fieldset>
      <fieldset disabled={saving} class="order-section-body custom-distribution" hidden={section !== 'payroll'}>
        <legend>Оплата механиков</legend>
        {rosterError && <p role="alert">Не удалось загрузить механиков. <button type="button" onClick={() => retry(n => n + 1)}>Повторить</button></p>}
        <WorkPayments rows={rows} roster={roster} change={setRows} />
        <AmountLines title="Отдельные выплаты исполнителям" nameLabel="Имя исполнителя" addLabel="Добавить отдельную выплату" rows={separatePayments} change={setSeparatePayments} />
      </fieldset>
      {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
      {conflict && <button class="button" type="button" onClick={() => window.location.reload()}>Загрузить сохранённую версию</button>}
      {(section !== 'overview' && section !== 'photos' || dirty) && <button type="submit" class="button button-primary" disabled={saving || conflict}>
        {saving ? 'Сохранение…' : 'Сохранить заказ'}
      </button>}
    </form>
  </article>;
}
