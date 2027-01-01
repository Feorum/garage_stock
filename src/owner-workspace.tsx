import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ArrowLeft, ChartNoAxesColumn, List } from 'lucide-preact';
import { OwnerJournal } from './owner-journal';
import { WorkshopToday } from './workshop-today';
import { Modal, NewOrderLink, PanelActions } from './interface';
import { OwnerOrders } from './owner-orders';
import { OwnerOrderCreate } from './owner-order-create';
import { readRpc } from './workspace-rpc';
import { ReviewCard } from './owner-review';
import { hasOpenMechanicComments, needsReview, readyForClosure } from './owner-review-model';
import { orderAuthor, orderPhase, type OwnerOrder } from './owner-model';
import { Reports } from './reports';
import { isWrappingOperation, participants, taskName, type Task } from './shift-model';
import { ExecutorMarker } from './executor-marker';
import { useDashboardRows, useOwnerData, useResource, type Prices } from './owner-data';
import { OwnerTabWidgets } from './owner-tab-widgets';
import { useOwnerPreferencesPending } from './owner-preferences';
import { workshopDay, type Client, type Navigate, type Profile } from './workspace-types';
import { compareOrderDays, formatOrderDay, newestFirst, orderDay, weekdayClass, workshopOrderDay } from './order-calendar';
import './owner-workspace.css';
import { CustomOrderError, CustomOrderPage } from './owner-custom-orders';
import { dashboardScopeHref, lastDayOfWeek, mondayOf, parseDashboardScope } from './dashboard-model';
import { AlfortIntakeArchive, ManagerIntakes } from './owner-intakes';
import { AlfortMirrorCard, OwnerAlfortMirror } from './owner-alfort-mirror';
import { maskedVin } from './dashboard-order-table';
import { alfortJournalOrders, matchesAlfortVisit } from './alfort-order-journal';
import { DashboardHome } from './dashboard-home';
import { DashboardOrderList } from './dashboard-order-list';

function NewOrderEntry({ client, profile, record, navigate, dismiss, returnHash }: {
  client: Client; profile: Profile; record: string; navigate: Navigate; dismiss(): void; returnHash?: string;
}) {
  const [capability, setCapability] = useState<'loading' | 'ready' | 'legacy' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  const custom = record === 'custom-new';
  useEffect(() => {
    const request = new AbortController();
    setCapability('loading');
    readRpc<boolean>(client, 'garage_owner_creation_ready', {}, request.signal).then(result => {
      if (!request.signal.aborted) setCapability(result === true ? 'ready' : 'legacy');
    }).catch(error => {
      if (!request.signal.aborted) setCapability(error.code === 'PGRST202' ? 'legacy' : 'error');
    });
    return () => request.abort();
  }, [client, attempt]);
  if (capability === 'loading') return <p role="status">Загружаем форму…</p>;
  if (capability === 'error') return <p role="alert">Не удалось загрузить форму. <button class="button" type="button"
    onClick={() => setAttempt(value => value + 1)}>Повторить</button></p>;
  if (capability === 'ready') return <OwnerOrderCreate key={record} client={client} navigate={navigate} close={dismiss}
    initialMode={custom ? 'custom' : 'standard'} />;
  return custom ? <CustomOrderPage key={record} client={client} record="new" navigate={navigate} close={dismiss} returnHash={returnHash} />
    : <OwnerOrders client={client} profile={profile} navigate={navigate} recordId={record} closeDetail={dismiss} />;
}

interface Props {
  online: boolean;
  client: Client;
  profile: Profile;
  section: string;
  recordId?: string;
  query?: string;
  viewId?: string;
  title?: string;
  navigate: Navigate;
}
type Total = number | 'missing' | 'unavailable' | 'loading';

const monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'Europe/Minsk' });
const numberFormat = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function catalogueTotal(orders: OwnerOrder[], prices: Prices | null): Total {
  if (!prices) return 'loading';
  let total = 0;
  for (const order of orders) {
    const row = prices.get(order.id);
    if (!row) return 'unavailable';
    const rates = new Map(row.tasks.map(t => [t.task_id, t.net_kopeks]));
    const billable = order.tasks.filter(task => task.status !== 'cancelled' && !isWrappingOperation(task.work_code));
    if (!billable.length) return 'unavailable';
    for (const task of billable) {
      const amount = rates.get(task.id);
      if (amount === null) return 'missing';
      if (amount === undefined || !Number.isSafeInteger(amount)) return 'unavailable';
      total += amount;
    }
  }
  return Number.isSafeInteger(total) ? total : 'unavailable';
}

function BoardPrice({ total }: { total: Total }) {
  return <div class="owner-board-price">
    <span><strong>По прайсу</strong></span>
    {typeof total === 'number'
      ? <b>{numberFormat.format(total / 100)} <small>BYN</small></b>
      : <span class="unpriced">{total === 'missing' ? 'Ставка не указана' : total === 'loading' ? 'Загрузка…' : 'Стоимость недоступна'}</span>}
  </div>;
}

function closedDay(order: OwnerOrder) { return workshopOrderDay(order.closed_at); }
function MonthlyReport({ closed, prices, priceError, title, metric }: {
  closed: OwnerOrder[]; prices: Prices | null; priceError: boolean; title: string; metric: 'both' | 'count' | 'amount';
}) {
  const [month, setMonth] = useState('');
  const todayMonth = workshopDay().slice(0, 7);
  const months = [...new Set([todayMonth, ...closed.map(o => closedDay(o).slice(0, 7)).filter(Boolean)])].sort().reverse();
  const selected = months.includes(month) ? month : todayMonth;
  const monthly = closed.filter(o => closedDay(o).slice(0, 7) === selected);
  const monthLabel = (value: string) => {
    const label = monthFormat.format(new Date(value + '-15T12:00:00Z')).replace(/\s*г\.$/u, '');
    return label.charAt(0).toLocaleUpperCase('ru') + label.slice(1);
  };
  return <section class="owner-board-card owner-month" aria-label={title}>
    <h2>{title}</h2>
    {months.length > 1 ? <label class="month-filter">Месяц закрытия<select aria-label="Месяц отчёта" value={selected} onChange={e => setMonth(e.currentTarget.value)}>
      {months.map(key => <option key={key} value={key}>{monthLabel(key)}</option>)}</select></label> : <span>Месяц закрытия · {monthLabel(selected)}</span>}
    {metric !== 'amount' && <div class="owner-month-count">Закрыто заказов <b>{monthly.length}</b></div>}
    {metric !== 'count' && <BoardPrice total={priceError ? 'unavailable' : catalogueTotal(monthly, prices)} />}
  </section>;
}

function ServiceCredits({ tasks }: { tasks: Task[] }) {
  const services = tasks.filter(task => task.status === 'completed').sort((a, b) => newestFirst(a.completed_at, b.completed_at));
  if (!services.length) return null;
  return <ul class="owner-board-services">{services.map(task => {
    const people = participants(task).filter(person => person.status === 'confirmed');
    return <li key={task.id}>
      <span>{taskName(task)}</span>
      {people.length > 0 && <span class="owner-board-markers">{people.map(person =>
        <ExecutorMarker key={person.mechanic_id} id={person.mechanic_id} name={person.name || 'Механик'} color={person.color} />
      )}</span>}
    </li>;
  })}</ul>;
}

function HistoryCard({ order, day }: { order: OwnerOrder; day: string }) {
  const state = orderPhase(order);
  return <article class={'owner-board-card ' + weekdayClass(day)} data-order-id={order.id}>
    <a class="owner-board-open" href={'#orders/' + encodeURIComponent(order.id)}>
      <h2>{order.vehicle}</h2>
      <span class="owner-board-meta">
        {order.vin && <>{maskedVin(order.vin)} · </>}
        {order.colour && <>{order.colour} · </>}
        {day && 'Закрыт '}
        {day ? <time dateTime={day}>{formatOrderDay(day)}</time> : 'Дата закрытия не указана'}
        {' · '}{orderAuthor(order)} · Стандарт
      </span>
      <span class={'owner-board-phase phase-' + state.tone}>{state.label}</span>
    </a>
    <ServiceCredits tasks={order.tasks} />
  </article>;
}

export function TabWidgets({ tab }: { tab: string }) {
  const orders = useDashboardRows();
  return <OwnerTabWidgets key={tab} tab={tab} orders={orders} />;
}

export function OwnerReviewCount() {
  const store = useOwnerData();
  const orders = useResource(store.orders);
  const queue = orders.data && !orders.failed ? orders.data.filter(needsReview) : [];
  const count = queue.length;
  const comments = queue.filter(hasOpenMechanicComments).length;
  const summary = 'На проверке · ' + (count - comments) + '. Все работы выполнены · ' + queue.filter(readyForClosure).length +
    (comments ? '. Комментарии механиков · ' + comments : '');
  return <>
    {count > 0 && <span class="nav-review-count" aria-hidden="true" data-count={count > 99 ? '99+' : count} title={summary} />}
    <span class="sr-only" id="nav-review-status">{count > 0 && summary}</span>
  </>;
}

function Board({ client, online, section, query = '', viewId, title }: Props) {
  const store = useOwnerData();
  const { data: orders, failed: error, loaded: ordersLoaded } = useResource(store.orders);
  const { data: intakes, failed: intakeError, loaded: intakesLoaded } = useResource(store.intakes);
  const { data: prices, failed: priceError } = useResource(store.prices);
  const custom = useResource(store.custom);
  const mirror = useResource(store.mirror);
  const preferencesPending = useOwnerPreferencesPending();
  const rows = useDashboardRows();
  const [feedback, setFeedback] = useState('');
  const [selectedSheetRow, setSelectedSheetRow] = useState('');
  const [showSummary, setShowSummary] = useState(false);
  const { week, day, metric } = parseDashboardScope(query);
  const review = section === 'shift';
  const scoped = Boolean(week || day || metric !== 'orders' || new URLSearchParams(query).get('status') === 'workshop');
  const mirrorPage = section === 'orders' && !viewId && !scoped;
  useEffect(() => mirrorPage ? store.watchMirror() : undefined, [mirrorPage, store]);
  // The main view can be a Garage list or the ALFORT journal. A pending
  // mirror is not an empty mirror. Wait for the first complete view so a
  // sheet row cannot briefly open a different card. Refreshes keep the list.
  const ordersPending = section === 'orders' && (preferencesPending || !ordersLoaded || !custom.loaded ||
    (mirrorPage && (!mirror.loaded || (!mirror.data?.cutover_active && !intakesLoaded))));
  const sheet = mirrorPage && !ordersPending && mirror.data?.source_id ? mirror.data : null;
  const primaryMirror = Boolean(sheet?.cutover_active);
  const sheetJournal = useMemo(() => sheet ? {
    orders: alfortJournalOrders(rows, sheet),
    sheetOrder: sheet.cutover_active,
    openRow: setSelectedSheetRow,
  } : undefined, [rows, sheet]);
  const selectedSheet = sheet?.rows.find(row => row.id === selectedSheetRow);
  useEffect(() => { if (!mirrorPage) setSelectedSheetRow(''); }, [mirrorPage]);
  const showIntakes = (review && !week) || (section === 'orders' && !viewId && !scoped);
  function refreshReview(message?: string) {
    if (message) setFeedback(message);
    void store.refreshBoard();
  }
  const all = orders || [];
  const scheduled = [...all].sort((a, b) =>
    compareOrderDays(orderDay(a), orderDay(b)) || a.id.localeCompare(b.id));
  const closed = all.filter(o => o.status === 'closed').sort((a, b) =>
    newestFirst(a.closed_at, b.closed_at) || a.id.localeCompare(b.id));
  const weekEnd = week && lastDayOfWeek(week);
  const queue = review ? scheduled.filter(order => {
    if (!needsReview(order)) return false;
    if (!week) return true;
    const date = orderDay(order);
    return date >= week && date <= weekEnd;
  }) : [];
  const groups = [
    { label: 'Все работы выполнены', orders: queue.filter(readyForClosure) },
    { label: 'Требуют доработки', orders: queue.filter(order => !readyForClosure(order) && !hasOpenMechanicComments(order)) },
    { label: 'Комментарии механиков', orders: queue.filter(hasOpenMechanicComments) },
  ];
  const journal = section === 'orders' || section === 'home';
  const intakeList = !primaryMirror && showIntakes && <ManagerIntakes intakes={intakes} failed={intakeError}
    retry={refreshReview} attention={review} />;

  const journalSummary = section === 'orders' && !ordersPending && !primaryMirror && !scoped;
  return <div class={'owner-board owner-page-' + section}>
    {section === 'reports' ? <OwnerJournal client={client} online={online} query={query}/> :
    <div class={'owner-board-heading' + (section === 'home' || review ? ' home-board-heading' : '')}>
      <h1 data-route-heading tabIndex={-1}>{section === 'home' ? 'Расписание' : review ? 'К закрытию'
        : section === 'orders' ? title || 'Заказы' : 'Отчёты'}</h1>
      {journalSummary && <button class="button button-small journal-stats" type="button" aria-pressed={showSummary}
        aria-label="Сводка заказов" title="Сводка заказов" onClick={() => setShowSummary(!showSummary)}>
        <ChartNoAxesColumn size={17} aria-hidden="true" /><span>Сводка</span>
      </button>}
      {section === 'home' && <a class="button button-small calendar-journal" aria-label="К журналу заказов"
        href={dashboardScopeHref(mondayOf(orderDay({ planned_date: new URLSearchParams(query).get('week') }) || week || workshopDay()), 'orders')}>
        <List size={17} aria-hidden="true" /><span>К журналу</span>
      </a>}
      {(section === 'home' || review || section === 'orders') && <NewOrderLink className="home-new-order" />}
    </div>}
    {section === 'reports' && <h2 class="owner-history-title" id="report-widgets" tabIndex={-1}>Сводка заказов</h2>}
    {feedback && <p role="status" class="owner-review-feedback">{feedback}</p>}
    {(error || priceError) && <p role="alert" class="notice">{error ? 'Не удалось загрузить заказы.' : 'Не удалось загрузить цены работ.'}{' '}
      <button class="button" type="button" onClick={() => refreshReview()}>Повторить</button></p>}
    {(ordersPending || (!orders && !error)) && <p role="status">Загружаем заказы…</p>}
    {(section === 'reports' || (journalSummary && showSummary)) && <OwnerTabWidgets key={viewId || section} tab={viewId ? 'view-' + viewId : section} orders={rows}
      renderMonthly={section === 'reports' ? opts => orders && <MonthlyReport {...opts} closed={closed}
        prices={prices} priceError={priceError} /> : undefined} />}
    {section === 'reports' && <div id="report-alfort" tabIndex={-1}>
      <AlfortIntakeArchive intakes={intakes} failed={intakeError} retry={refreshReview} history /></div>}
    {journal && !ordersPending && <>
      {mirrorPage && mirror.failed && !sheet && <p class="notice" role="alert">
        Не удалось загрузить GPT ALFORT. Список заказов может быть неполным.{' '}
        <button class="button button-small" type="button" onClick={() => refreshReview()}>Повторить</button>
      </p>}
      {intakeList}
      {!primaryMirror && showIntakes && <AlfortIntakeArchive intakes={intakes} failed={intakeError}
        retry={refreshReview} history={false} />}
      {custom.failed && <CustomOrderError retry={refreshReview} />}
      {(orders || custom.data?.length || sheetJournal) ? (section === 'home' ? <DashboardHome orders={rows} query={query} />
        : <DashboardOrderList orders={rows} query={query} alfort={sheetJournal} />)
        : null}
    </>}
    {sheet && <OwnerAlfortMirror data={sheet} openRow={setSelectedSheetRow}
      refresh={() => store.refreshBoard()} failed={mirror.failed} />}
    {sheet && selectedSheet && <AlfortMirrorCard key={selectedSheet.id} row={selectedSheet} source={sheet}
      openOrder={rows.some(row => matchesAlfortVisit(selectedSheet, row)) &&
        sheet?.rows.filter(row => row.order_id === selectedSheet.order_id).length === 1}
      dismiss={() => setSelectedSheetRow('')} />}
    {review && <section class="owner-attention" aria-label="Требует внимания">
      {week && <div class="owner-attention-period">
        <span><time dateTime={week}>{formatOrderDay(week)}</time> — <time dateTime={weekEnd}>{formatOrderDay(weekEnd)}</time></span>
        <a href="#shift">За все даты</a>
      </div>}
      <section class="owner-attention-group" aria-label="Передачи и комментарии механиков">
        {orders && !error && !queue.length && <p class="owner-board-empty">Нет заказов на проверке.</p>}
        {groups.filter(group => group.orders.length > 0).map(group =>
          <section class="owner-attention-group" aria-label={group.label} key={group.label}>
            <h2>{group.label}{!error && <span> · {group.orders.length}</span>}</h2>
            <div class="owner-board-list">{group.orders.map(order =>
              <ReviewCard key={order.id} order={order} rates={priceError ? undefined : prices?.get(order.id)?.tasks}
                loadingPrices={!priceError && !prices} client={client} current={!error && online} refresh={refreshReview} />)}
            </div>
          </section>)}
      </section>
      {intakeList}
      <OwnerTabWidgets tab={section} orders={rows} />
    </section>}
    {orders && section === 'reports' && <>
      <h2 class="owner-history-title" id="report-history" tabIndex={-1}>История заказов</h2>
      {closed.length ? <div class="owner-board-list">{closed.map(order =>
        <HistoryCard key={order.id} order={order} day={closedDay(order)} />)}</div>
        : <p class="owner-board-empty">Закрытых заказов пока нет.</p>}
    </>}
  </div>;
}

function OrderDrawer({ children, dismiss, returnHash, toolLabel }: {
  children: ComponentChildren; dismiss(): void; returnHash: string; toolLabel?: string;
}) {
  const backLabel = returnHash.startsWith('#orders') ? 'К списку заказов'
    : returnHash.startsWith('#reports') ? 'К отчётам'
    : returnHash.startsWith('#home') ? 'К расписанию'
    : returnHash.startsWith('#shift') ? 'К закрытию'
    : !returnHash || returnHash === '#today' ? 'К обзору' : 'Назад';
  return <Modal title="Карточка заказа" className="owner-order-drawer" dismiss={dismiss}>
    <div class="owner-drawer-sheet">
      <div class="owner-drawer-caption" data-panel-start tabIndex={-1}>
        {toolLabel ? <span>Карточка заказа</span> : <button class="order-back" type="button" onClick={dismiss}>
          <ArrowLeft size={17} aria-hidden="true" />{backLabel}
        </button>}
        <PanelActions back={toolLabel ? { label: 'Назад · ' + toolLabel, run: dismiss } : undefined}
          close={dismiss} closeLabel="Закрыть карточку заказа" />
      </div>
      {children}
    </div>
  </Modal>;
}

export function OwnerOrderDialog({ client, profile, navigate, recordId, directReview, dismiss, returnHash, toolLabel }: {
  client: Client; profile: Profile; navigate: Navigate; recordId: string; directReview: boolean;
  dismiss(): void; returnHash: string; toolLabel?: string;
}) {
  return <OrderDrawer toolLabel={toolLabel} returnHash={returnHash} dismiss={dismiss}>
    {recordId === 'new' || recordId === 'custom-new'
      ? <NewOrderEntry key={recordId} client={client} profile={profile} record={recordId} navigate={navigate} dismiss={dismiss}
          returnHash={toolLabel ? '' : returnHash} />
      : recordId.startsWith('custom-')
      ? <CustomOrderPage key={recordId} client={client} record={recordId.slice(7)} navigate={navigate} close={dismiss} returnHash={toolLabel ? '' : returnHash} />
      : <OwnerOrders client={client} profile={profile} navigate={navigate} recordId={recordId}
          directReview={directReview} closeDetail={dismiss} />}
  </OrderDrawer>;
}

export function OwnerWorkspace(props: Props) {
  const { section, recordId, profile, navigate, client } = props;
  if (profile.role !== 'admin') return null;
  if (section === 'today') return <WorkshopToday client={client} online={props.online} />;
  if (!recordId) return <Board key={section} {...props} />;
  let title;
  let view;
  if (section === 'orders') {
    title = recordId === 'custom-new' ? 'Новый кастомный заказ' : 'Новый заказ';
    view = recordId === 'new' || recordId === 'custom-new'
      ? <NewOrderEntry key={recordId} client={client} profile={profile} record={recordId} navigate={navigate}
          dismiss={() => navigate('orders')} />
      : <OwnerOrders {...props} recordId={recordId} />;
  } else {
    title = 'Отчёт по работам';
    view = <Reports navigate={navigate} />;
  }
  return <div class="owner-board-detail">
    <div class="owner-detail-heading">
      <h1 data-route-heading tabIndex={-1}>{title}</h1>
      {section === 'orders' ? <a href="#orders">К списку заказов</a> : <a href="#reports">К отчётам</a>}
    </div>
    {section === 'reports' && <TabWidgets tab="reports-detail" />}
    {view}
  </div>;
}
