import { useMemo, useState } from 'preact/hooks';
import { ArrowUpRight, ArrowRight, CalendarDays, ChevronRight, ClipboardCheck, MessageSquare, Undo2 } from 'lucide-preact';
import { dashboardScopeHref, type DashboardOrder } from './dashboard-model';
import { maskedVin } from './dashboard-order-table';
import { VisitColour, VisitPeople, VisitPlace, VisitStatus } from './dashboard-visit';
import { Connection, NewOrderLink, Progress } from './interface';
import { ManagerIntakes } from './owner-intakes';
import { ReviewActions } from './owner-review';
import { hasOpenMechanicComments, missingReviewPrices, readyForClosure } from './owner-review-model';
import { useDashboardRows, useOwnerData, useResource, type Prices } from './owner-data';
import type { OwnerOrder } from './owner-model';
import { newestFirst } from './order-calendar';
import { workSummary, workshopOverview } from './workshop-model';
import { workshopDay, type Client } from './workspace-types';
import './workshop-today.css';

const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' });
const headingDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const plurals = new Intl.PluralRules('ru-RU');
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
const onDate = (day: string) => new Date(day + 'T12:00:00Z');

function GroupTitle({ title, count, href, action }: { title: string; count: number; href: string; action: string }) {
  return <div class="today-group-title">
    <h2>{title} <span>{count}</span></h2>
    <a href={href}>{action}<ArrowUpRight size={16} aria-hidden="true" /></a>
  </div>;
}

function VisitRow({ row, today, kind, reviewLabel }: {
  row: DashboardOrder; today: string; kind: 'work' | 'planned' | 'review'; reviewLabel?: string;
}) {
  const { done, total } = workSummary(row);
  const due = row.details?.dueDate;
  const { date: visitDate } = row;
  const oldPlan = kind === 'planned' && visitDate && visitDate < today && row.dateKind !== 'due';
  const dateLabel = due ? 'Срок · ' + date.format(onDate(due))
    : visitDate && visitDate !== today ? date.format(onDate(visitDate)) : '';
  return <a class={`today-row ${kind}-visit`} href={row.href} data-order-id={row.id}>
    <span class="today-vehicle">
      <strong>{row.vehicle}</strong>
      <small>{[maskedVin(row.vin), row.isCustom && 'Кастомный'].filter(Boolean).join(' · ') || 'VIN не указан'}</small>
    </span>
    <span class="today-place"><VisitPlace location={row.location} /><VisitColour colour={row.colour} /></span>
    <VisitPeople people={row.performers} />
    <span class="today-completion">
      {total ? <Progress done={done} total={total} /> :
        <span class="today-no-progress">{row.isCustom ? 'Нет данных о работах' : 'Нет работ'}</span>}
      <span class="today-current">
        <VisitStatus order={row} label={reviewLabel || (!visitDate && kind === 'planned' ? 'Без даты'
          : oldPlan ? 'Проверить дату' : undefined)} tone={oldPlan ? 'attention' : undefined} />
        {dateLabel && <small>{dateLabel}</small>}
      </span>
    </span>
    <ChevronRight class="today-visit-arrow" size={16} aria-hidden="true" />
  </a>;
}

function ReviewVisit({ client, row, order, prices, current, refresh, today }: {
  client: Client; row: DashboardOrder; order: OwnerOrder; prices: Prices | null; current: boolean;
  refresh(message?: string): void; today: string;
}) {
  const missing = missingReviewPrices(order, prices?.get(order.id)?.tasks);
  const ready = readyForClosure(order);
  const remaining = workSummary(row).remaining.length;
  const label = remaining ? 'С остатком · ' + remaining : missing.length ? 'Уточнить цену' : ready ? 'Ждёт решения' : undefined;
  if (!ready && order.vehicle_workflow?.can_return) {
    return <article class="today-review-item">
      <VisitRow row={row} today={today} kind="review" reviewLabel={label} />
      <ReviewActions order={order} current={current} client={client} refresh={refresh} />
    </article>;
  }
  return <VisitRow row={row} today={today} kind="review" reviewLabel={label} />;
}

function Week({ days, today, week }: Pick<ReturnType<typeof workshopOverview>, 'days' | 'week'> & { today: string }) {
  const [picked, setPicked] = useState('');
  const chosen = days.find(d => d.day === picked);
  const max = Math.max(1, ...days.map(d => d.orders.length));
  const count = days.reduce((sum, d) => sum + d.orders.length, 0);
  const start = onDate(week);
  const end = onDate(days[6].day);
  return <section class="today-week" aria-label="Загрузка недели">
    <div class="today-side-heading">
      <h2>Загрузка недели</h2>
      <a href="#home" aria-label="Календарь заказов" title="Календарь заказов"><CalendarDays size={18} aria-hidden="true" /></a>
    </div>
    <div class="today-week-range">
      <span>{start.getUTCMonth() === end.getUTCMonth() ? start.getUTCDate() : date.format(start)}–{date.format(end)}</span>
      <span>Визитов · {count}</span>
    </div>
    <div class="today-week-days" role="group" aria-label="Визиты по дням">
      {days.map(({ day, orders }, index) => <button key={day} type="button" aria-pressed={day === picked}
        aria-current={day === today ? 'date' : undefined} aria-controls={day === picked ? 'today-selected-day' : undefined}
        aria-label={date.format(onDate(day)) + ' · Визитов ' + orders.length}
        onClick={() => setPicked(picked === day ? '' : day)}>
        <span>{orders.length}</span>
        <span class="today-bar-scale" aria-hidden="true">
          <span class="today-day-bar" style={{ height: 'max(3px, ' + (orders.length / max * 100) + '%)' }} />
        </span>
        <span>{weekdays[index]}</span>
      </button>)}
    </div>
    {chosen && <div class="today-selected-day" id="today-selected-day">
      <a class="today-day-journal" href={dashboardScopeHref(week, 'visits', chosen.day)}>
        {date.format(onDate(chosen.day))} · В журнал <ArrowUpRight size={14} aria-hidden="true" />
      </a>
      {chosen.orders.map(row => <a key={row.key} class="today-booking" href={row.href}>
        <strong>{row.vehicle}</strong>
        <small>{[maskedVin(row.vin), row.phaseLabel].filter(Boolean).join(' · ')}</small>
      </a>)}
      {!chosen.orders.length && <p class="today-empty">На этот день записей нет.</p>}
    </div>}
  </section>;
}

function Attention({ comments, returned, reviewCount }: {
  comments: OwnerOrder[]; returned: OwnerOrder[]; reviewCount: number;
}) {
  const messages = comments.flatMap(order => (order.mechanic_comments || []).map(comment => ({ order, comment })))
    .sort((a, b) => newestFirst(a.comment.created_at, b.comment.created_at));
  const returns = [...returned].sort((a, b) => newestFirst(a.vehicle_workflow?.returned_at, b.vehicle_workflow?.returned_at));
  const latest = messages[0];
  const lastReturn = returns[0];
  const commentForms: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'комментарий', few: 'комментария' };
  const commentCount = messages.length + ' ' + (commentForms[plurals.select(messages.length)] || 'комментариев');
  return <section class="today-attention" aria-label="Требует внимания">
    <div class="today-side-heading"><h2>Требует внимания</h2></div>
    {latest && <a class="today-attention-link" href={'#orders/' + encodeURIComponent(latest.order.id)}>
      <span class="today-attention-icon is-comment"><MessageSquare size={18} aria-hidden="true" /></span>
      <span><strong>Комментарий к {latest.order.vehicle}</strong>
        <span class="today-comment-preview">{latest.comment.note}</span>
        <small>{latest.comment.author}
          {Number.isFinite(Date.parse(latest.comment.created_at)) &&
            <> · <time dateTime={latest.comment.created_at}>{clock.format(new Date(latest.comment.created_at))}</time></>}
        </small>
      </span><ChevronRight size={16} aria-hidden="true" />
    </a>}
    {lastReturn && <a class="today-attention-link" href={'#orders/' + encodeURIComponent(lastReturn.id)}>
      <span class="today-attention-icon is-return"><Undo2 size={18} aria-hidden="true" /></span>
      <span><strong>Возврат · {lastReturn.vehicle}</strong>
        {lastReturn.vehicle_workflow?.return_note && <small>{lastReturn.vehicle_workflow.return_note}</small>}
      </span><ChevronRight size={16} aria-hidden="true" />
    </a>}
    {(reviewCount > 0 || messages.length > 0) && <a class="today-attention-link" href="#shift">
      <span class="today-attention-icon is-review"><ClipboardCheck size={18} aria-hidden="true" /></span>
      <span><strong>{reviewCount ? 'На проверке' : 'Комментарии механиков'}</strong>
        <small>{[reviewCount > 0 && reviewCount + (reviewCount === 1 ? ' передан' : ' передано'),
          messages.length > 0 && commentCount].filter(Boolean).join(' · ')}</small>
      </span><ChevronRight size={16} aria-hidden="true" />
    </a>}
    {!latest && !lastReturn && !reviewCount && <p class="today-empty">Новых сообщений, возвратов и передач нет.</p>}
  </section>;
}

export function WorkshopToday({ client, online }: { client: Client; online: boolean }) {
  const store = useOwnerData();
  const standard = useResource(store.orders);
  const custom = useResource(store.custom);
  const intakes = useResource(store.intakes);
  const prices = useResource(store.prices);
  const [message, setMessage] = useState('');
  const today = workshopDay();
  const rows = useDashboardRows();
  const { working, review, todayPlan, backlog, week, days } = useMemo(() =>
    workshopOverview(rows, standard.data || [], today), [rows, standard.data, today]);
  const comments = standard.data?.filter(hasOpenMechanicComments) || [];
  const returnedIds = new Set(working.filter(order => order.returned).map(order => order.id));
  const returned = standard.data?.filter(order => returnedIds.has(order.id)) || [];
  const dashboards = new Map(rows.filter(r => !r.isCustom).map(row => [row.id, row]));
  const retry = (feedback?: string) => {
    if (feedback) setMessage(feedback);
    void store.refreshBoard();
  };
  const failed = standard.failed || custom.failed;
  return <div class="today-workspace">
    <header class="today-header">
      <div>
        <time dateTime={today}><CalendarDays size={15} aria-hidden="true" /><span>{headingDate.format(onDate(today))}</span></time>
        <div><h1 data-route-heading tabIndex={-1}>Мастерская</h1><Connection online={online} /></div>
      </div>
      <NewOrderLink />
    </header>
    {(failed || prices.failed) && <p class="notice notice-error" role="alert">
      {failed ? 'Часть заказов недоступна. Сведения о загрузке могут быть неполными.' : 'Не удалось обновить цены работ.'}
      {' '}<button class="button button-small" type="button" onClick={() => retry()}>Повторить</button>
    </p>}
    {message && <p class="notice" role="status">{message}</p>}
    {!standard.loaded || !custom.loaded ? <p role="status">Загружаем заказы…</p>
      : !standard.data && !custom.data?.length ? null :
      <div class="today-grid">
        <div class="today-groups">
          <section aria-label="В работе">
            <GroupTitle title="В работе" count={working.length} action="В журнал" href="#orders?status=workshop" />
            {working.map(row => <VisitRow key={row.key} row={row} today={today} kind="work" />)}
            {!working.length && <p class="today-empty">{standard.failed ? 'Нет актуальных данных.' : 'Сейчас нет машин в работе.'}</p>}
          </section>
          <section aria-label="План на сегодня">
            <GroupTitle title="Ещё сегодня" count={todayPlan.length} action="В журнал" href={dashboardScopeHref(week, 'visits', today)} />
            {todayPlan.map(row => <VisitRow key={row.key} row={row} today={today} kind="planned" />)}
            {!todayPlan.length && <p class="today-empty">{failed ? 'Нет актуальных данных.' : 'Новых записей на сегодня нет.'}</p>}
          </section>
          <section aria-label="На проверке">
            <GroupTitle title="На проверке" count={review.length} href="#shift" action="Все передачи" />
            {review.map(order => <ReviewVisit key={order.id} order={order} row={dashboards.get(order.id)!} prices={prices.data}
              current={online && !standard.failed} client={client} refresh={retry} today={today} />)}
            {!review.length && <p class="today-empty">{standard.failed ? 'Нет актуальных данных.' : 'Нет заказов на проверке.'}</p>}
          </section>
          <ManagerIntakes intakes={intakes.data} failed={intakes.failed} retry={retry} />
          {backlog.length > 0 && <details class="today-backlog">
            <summary>Ранее и без даты · {backlog.length}</summary>
            {backlog.map(row => <VisitRow key={row.key} row={row} today={today} kind="planned" />)}
          </details>}
        </div>
        <aside class="today-sidebar">
          <Week key={today} days={days} today={today} week={week} />
          <Attention comments={comments} returned={returned} reviewCount={review.length} />
          <a class="button today-schedule-link" href="#home">Открыть расписание <ArrowRight size={16} aria-hidden="true" /></a>
        </aside>
      </div>}
  </div>;
}
