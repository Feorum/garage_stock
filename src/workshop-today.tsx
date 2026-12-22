import { useMemo, useState } from 'preact/hooks';
import { ArrowUpRight, ArrowRight, CalendarDays, ChevronRight, CircleAlert, CircleCheck, CircleDashed, Undo2 } from 'lucide-preact';
import { dashboardScopeHref, shiftDate, type DashboardOrder } from './dashboard-model';
import { Connection, NewOrderLink, Progress, Status } from './interface';
import { ManagerIntakes } from './owner-intakes';
import { MechanicComments, ReviewActions } from './owner-review';
import { hasOpenMechanicComments, missingReviewPrices, readyForClosure } from './owner-review-model';
import { useDashboardRows, useOwnerData, useResource, type Prices } from './owner-data';
import type { OwnerOrder } from './owner-model';
import { taskName, participants, isTerminal } from './shift-model';
import { money } from './pay-model';
import { workSummary, workshopOverview } from './workshop-model';
import { workshopDay, type Client } from './workspace-types';
import './workshop-today.css';

const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' });
const headingDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
const weekday = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'short' });
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit' });
const onDate = (day: string) => new Date(day + 'T12:00:00Z');

function GroupTitle({ title, count, href, action }: { title: string; count: number; href: string; action: string }) {
  return <div class="today-group-title">
    <h2>{title} <span>{count}</span></h2>
    <a href={href}>{action}<ArrowUpRight size={16} aria-hidden="true" /></a>
  </div>;
}

function Vehicle({ row }: { row: DashboardOrder }) {
  const meta = [row.isCustom && 'Кастомный', row.colour,
    row.date && row.date !== workshopDay() ? date.format(onDate(row.date)) : ''].filter(Boolean);
  return <span class="today-vehicle"><strong>{row.vehicle}</strong>
    {meta.length > 0 && <small>{meta.join(' · ')}</small>}
  </span>;
}

function Names({ people }: { people: DashboardOrder['people'] }) {
  if (!people.length) return <span class="today-names">Нет отметок</span>;
  return <span class="today-names">
    <span class="today-faces" aria-hidden="true">
      {people.slice(0, 3).map(person =>
        <span key={person.id} style={{ '--person': person.color || '#526f91' }}>{person.name?.slice(0, 1)}</span>)}
    </span>
    <span>{people.map(p => p.name || 'Механик').join(', ')}</span>
  </span>;
}

function ActiveVisit({ row, order }: { row: DashboardOrder; order?: OwnerOrder }) {
  const { done, total, remaining } = workSummary(row);
  const note = row.returned && order?.vehicle_workflow?.return_note?.trim();
  return <a class="today-row work-visit" href={row.href}>
    <Vehicle row={row} />
    <span class="today-scope" title={note || undefined}>
      {row.returned && <Status tone="returned" icon={Undo2}>{note ? 'Возврат · ' + note : 'На доработке'}</Status>}
      {remaining.length ? remaining.map(job => job.name).join(', ') : total ? 'Работы готовы' : 'Нет работ'}
    </span>
    <Names people={row.people} />
    <Progress done={done} total={total} />
    <ChevronRight size={16} aria-hidden="true" />
  </a>;
}

function PlannedVisit({ row, late = false }: { row: DashboardOrder; late?: boolean }) {
  return <a class="today-row planned-visit" href={row.href}>
    <Vehicle row={row} />
    <span class="today-scope">{row.works.map(job => job.name).join(' · ') || (row.isCustom ? 'Кастомный заказ' : 'Нет работ')}</span>
    <Status tone={late ? 'attention' : 'neutral'} icon={CalendarDays}>
      {!row.date ? 'Без даты' : row.dateKind === 'due' ? 'Срок' : late ? 'Проверить' : 'В плане'}
    </Status>
    <ChevronRight size={16} aria-hidden="true" />
  </a>;
}

function ReviewVisit({ client, row, order, prices, current, refresh }: {
  client: Client; row: DashboardOrder; order: OwnerOrder; prices: Prices | null; current: boolean; refresh(message?: string): void;
}) {
  const checks = order.tasks.filter(t => t.status === 'completed');
  const people = Array.from(new Map(checks.flatMap(task => participants(task)
    .filter(p => p.status === 'confirmed').map(p => [p.mechanic_id, { ...p, id: p.mechanic_id }]))).values());
  const missing = missingReviewPrices(order, prices?.get(order.id)?.tasks);
  const remaining = order.tasks.filter(task => !isTerminal(task));
  const ready = readyForClosure(order);
  const handed = order.vehicle_workflow?.handed_at;
  return <article class="today-row review-visit" data-order-id={order.id}>
    <a class="today-visit-link" href={row.href}><Vehicle row={row} /></a>
    <span class="today-scope">
      {remaining.length > 0 ? <Status tone="attention" icon={CircleDashed}>С остатком</Status>
        : !ready ? <Status tone="attention" icon={CircleDashed}>На проверке</Status>
        : missing.length ? <Status tone="attention" icon={CircleAlert}>Уточнить цену</Status>
        : <Status tone="ready" icon={CircleCheck}>К сверке</Status>}
      <small>{remaining.length ? remaining.map(taskName).join(', ') : missing.length ? missing.map(taskName).join(', ')
        : row.catalogueKopeks !== null ? 'По прайсу · ' + money(row.catalogueKopeks)
        : prices ? 'Сумма недоступна' : 'Цена не загружена'}</small>
    </span>
    <div class="today-sender"><Names people={people} />
      {handed && Number.isFinite(Date.parse(handed)) && <time dateTime={handed}>{clock.format(new Date(handed))}</time>}
    </div>
    {!ready && order.vehicle_workflow?.can_return
      ? <ReviewActions order={order} current={current} client={client} refresh={refresh} />
      : <a class="button button-small" href={row.href}>{ready ? 'Сверить' : 'Открыть'}<ChevronRight size={14} aria-hidden="true" /></a>}
  </article>;
}

function Week({ days, today, week }: Pick<ReturnType<typeof workshopOverview>, 'days' | 'week'> & { today: string }) {
  const tomorrow = shiftDate(today, 1);
  const [picked, setPicked] = useState('');
  const chosen = days.find(d => d.day === picked) || days.find(d => d.day === tomorrow && d.orders.length)
    || days.find(d => d.day === today)!;
  const max = Math.max(1, ...days.map(d => d.orders.length));
  const count = days.reduce((sum, d) => sum + d.orders.length, 0);
  const start = onDate(week);
  const end = onDate(days[6].day);
  return <aside class="today-week" aria-label="Запись на неделю">
    <div class="today-group-title"><h2>Запись на неделю</h2>
      <a href="#home" aria-label="Календарь заказов" title="Календарь заказов"><CalendarDays size={18} /></a>
    </div>
    <div class="today-week-range">
      <span>{start.getUTCMonth() === end.getUTCMonth() ? start.getUTCDate() : date.format(start)}–{date.format(end)}</span>
      <span>Визитов · {count}</span>
    </div>
    <div class="today-week-days" role="group" aria-label="Визиты по дням">
      {days.map(({ day, orders }) => <button key={day} type="button" aria-pressed={day === chosen.day} aria-current={day === today ? 'date' : undefined}
        title={date.format(onDate(day)) + ' · Визитов ' + orders.length} aria-description={date.format(onDate(day)) + ' · Визитов ' + orders.length}
        onClick={() => setPicked(day)}>
        <span>{orders.length}</span><span class="today-day-bar" style={{ height: 'max(3px, calc(var(--week-scale, 83px) * ' + orders.length / max + '))' }} />
        <span class="today-day-label">{weekday.format(onDate(day))}</span>
      </button>)}
    </div>
    <div class="today-selected-day" aria-live="polite">
      <GroupTitle title={chosen.day === today ? 'Сегодня' : chosen.day === tomorrow ? 'Завтра' : weekday.format(onDate(chosen.day))}
        count={chosen.orders.length} href={dashboardScopeHref(week, 'visits', chosen.day)} action={date.format(onDate(chosen.day))} />
      {chosen.orders.map(row => <a key={row.key} class="today-booking" href={row.href}>
        <span><strong>{row.vehicle}</strong><small>{row.dateKind === 'due' ? 'Срок · ' : ''}{row.works[0]?.name || row.phaseLabel}
          {row.works.length > 1 && ' +' + (row.works.length - 1)}</small></span>
        {row.isCustom && <span>Кастомный</span>}
      </a>)}
      {!chosen.orders.length && <p class="today-empty">На этот день записей нет.</p>}
    </div>
    <a class="button button-small today-schedule-link" href="#home">Открыть расписание <ArrowRight size={16} aria-hidden="true" /></a>
  </aside>;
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
  const byId = new Map(standard.data?.map(o => [o.id, o]));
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
        <div><h1 data-route-heading tabIndex={-1}>Мастерская</h1>{online && <Connection online />}</div>
      </div>
      <NewOrderLink />
    </header>
    {(failed || prices.failed) && <p class="notice notice-error" role="alert">
      {failed ? 'Часть заказов недоступна. Сведения о загрузке могут быть неполными.' : 'Не удалось обновить цены работ.'}
      {' '}<button class="button button-small" type="button" onClick={() => retry()}>Повторить</button>
    </p>}
    {message && <p class="notice" role="status">{message}</p>}
    {!standard.loaded || !custom.loaded ? <p role="status">Загружаем заказы…</p>
      : !standard.data ? null :
      <div class="today-grid">
        <div class="today-groups">
          <section aria-label="В работе">
            <GroupTitle title="В работе" count={working.length} action="В журнале" href="#orders?status=workshop" />
            {working.length ? <>
              <div class="today-table-head work-visit" aria-hidden="true">
                <span>Автомобиль</span><span>Осталось выполнить</span><span>Исполнители</span><span>Готово</span>
              </div>
              {working.map(row => <ActiveVisit key={row.key} row={row} order={byId.get(row.id)} />)}
            </> : <p class="today-empty">{standard.failed ? 'Нет актуальных данных.' : 'Сейчас нет машин в работе.'}</p>}
          </section>
          <section aria-label="План на сегодня">
            <GroupTitle title="Ещё сегодня" count={todayPlan.length} action="Все визиты дня" href={dashboardScopeHref(week, 'visits', today)} />
            {todayPlan.map(row => <PlannedVisit key={row.key} row={row} />)}
            {!todayPlan.length && <p class="today-empty">{failed ? 'Нет актуальных данных.' : 'Новых записей на сегодня нет.'}</p>}
          </section>
          <section aria-label="На проверке">
            <GroupTitle title="На проверке" count={review.length + comments.length} href="#shift"
              action={comments.length ? "Все на проверке" : "Все передачи"} />
            {review.map(order => <ReviewVisit key={order.id} order={order} row={dashboards.get(order.id)!} prices={prices.data}
              current={online && !standard.failed} client={client} refresh={retry} />)}
            {comments.map(order => <article key={order.id} class="today-comment-visit">
              <a href={'#orders/' + encodeURIComponent(order.id)}>{order.vehicle}</a>
              <MechanicComments order={order} />
            </article>)}
            {!review.length && !comments.length && <p class="today-empty">{standard.failed ? 'Нет актуальных данных.' : 'Нет заказов на проверке.'}</p>}
          </section>
          <ManagerIntakes intakes={intakes.data} failed={intakes.failed} retry={retry} />
          {backlog.length > 0 && <details class="today-backlog">
            <summary>Открытые заказы за прошлые дни и без даты · {backlog.length}</summary>
            {backlog.map(row => <PlannedVisit key={row.key} row={row} late />)}
          </details>}
        </div>
        <Week key={today} days={days} today={today} week={week} />
      </div>}
  </div>;
}
