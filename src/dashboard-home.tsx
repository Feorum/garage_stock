import { DashboardOverview, DashboardWeekNavigation } from './dashboard-overview';
import { dashboardScopeHref, mondayOf, ordersInWeek, parseDashboardScope, shiftDate, type DashboardOrder } from './dashboard-model';
import { workshopDay } from './workspace-types';
import './dashboard-home.css';

const weekday = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' });
const date = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const longDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const dateKinds: Record<DashboardOrder['dateKind'], string> = {
  planned: 'Запись', visit: 'Визит', due: 'Срок выполнения', actual: 'Выполнение', none: '',
};

function Visit({ order }: { order: DashboardOrder }) {
  const tone = order.returned ? 'returned' : order.inReview ? 'review' : order.status === 'cancelled' ? 'cancelled' : order.tone;
  const work = order.works[0];
  return <li>
    <a href={order.href} class={'home-visit visit-tone-' + tone}>
      <span class="home-visit-meta">{dateKinds[order.dateKind]}
        {order.number && <span> · {order.number}</span>}
        {order.isCustom && <span> · Кастомный</span>}
      </span>
      <strong>{order.vehicle}</strong>
      {work && <span class="home-visit-work">{work.name}{order.works.length > 1 && ' +' + (order.works.length - 1)}</span>}
      <span class="home-visit-status">{order.returned ? 'Возврат' : order.inReview ? 'На проверке' : order.phaseLabel}</span>
    </a>
  </li>;
}

function Schedule({ orders, start, today }: { orders: DashboardOrder[]; start: string; today: string }) {
  const byDay = new Map<string, DashboardOrder[]>();
  for (const visit of ordersInWeek(orders, start)) {
    const day = byDay.get(visit.date);
    if (day) day.push(visit);
    else byDay.set(visit.date, [visit]);
  }
  const days = Array.from({ length: 7 }, (_, index) => shiftDate(start, index)).filter(Boolean).map(day => {
    const calendarDay = new Date(day + 'T12:00:00Z');
    return {
      day, weekdayLabel: weekday.format(calendarDay), dateLabel: longDate.format(calendarDay),
      shortDateLabel: date.format(calendarDay).replace(/\.$/u, ''), visits: byDay.get(day) ?? [],
    };
  });
  return <section class="home-schedule-week">
    <div class="home-schedule-dates">
      {days.map(({ day, weekdayLabel, dateLabel, shortDateLabel, visits }) =>
        <a class="home-day-link" key={day} href={dashboardScopeHref(start, 'orders', day)}
          aria-description={dateLabel + ' · ' + (visits.length ? 'Заказов ' + visits.length : 'Нет заказов')}
          aria-current={day === today ? 'date' : undefined}>
          <time dateTime={day}>
            <span class="home-weekday">{weekdayLabel}</span>
            <span class="home-date-wide">{shortDateLabel}</span>
            <span class="home-date-narrow">{Number(day.slice(-2))}</span>
          </time>
          {visits.length > 0 && <span class="home-day-busy" aria-hidden="true" />}
        </a>)}
    </div>
    {byDay.size > 0 && <div class="home-schedule-days">{days.map(({ day, weekdayLabel, dateLabel, visits }) =>
      <section class={'home-schedule-day' + (visits.length ? '' : ' is-empty')} key={day}
        aria-label={visits.length ? 'Заказы на ' + dateLabel : undefined}>
        <h3 class="home-agenda-heading"><time dateTime={day}>{weekdayLabel}, {dateLabel}</time></h3>
        {visits.length ? <ul>{visits.map(visit => <Visit key={visit.key} order={visit} />)}</ul>
          : <span class="home-day-empty" aria-hidden="true">—</span>}
      </section>)}</div>}
  </section>;
}

export function DashboardHome({ orders, query = '' }: { orders: DashboardOrder[]; query?: string }) {
  const today = workshopDay();
  const currentWeek = mondayOf(today);
  const start = parseDashboardScope(query).week || currentWeek;
  const next = shiftDate(start, 7);
  const hasVisits = ordersInWeek(orders, start).length > 0 || (next && ordersInWeek(orders, next).length > 0);
  const select = (week: string | null) => {
    location.hash = week && week !== currentWeek ? '#home?week=' + encodeURIComponent(week) : '#home';
  };
  return <div class="dashboard-home">
    <section class="home-schedule" aria-labelledby="home-schedule-title">
      <div class="home-schedule-heading">
        <h2 id="home-schedule-title">Расписание заказов</h2>
        <a href={dashboardScopeHref(start, 'orders')} aria-label="К журналу заказов">К журналу</a>
      </div>
      <DashboardWeekNavigation week={start} currentWeek={currentWeek} onChange={select} />
      <div class="home-schedule-calendar" role="group" aria-label="Заказы по дням недели">
        <Schedule orders={orders} start={start} today={today} />
        {next && <Schedule orders={orders} start={next} today={today} />}
      </div>
      {!hasVisits && <p class="home-schedule-empty">Заказов на эти две недели пока нет.</p>}
    </section>
    <details class="home-weekly">
      <summary>Сводка за неделю</summary>
      <DashboardOverview orders={orders} weekStart={start} onWeekChange={select} layout="home" />
    </details>
  </div>;
}
