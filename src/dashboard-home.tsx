import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-preact';
import { DashboardOverview } from './dashboard-overview';
import { dashboardScopeHref, mondayOf, ordersInWeek, shiftDate, type DashboardOrder } from './dashboard-model';
import { VisitPeople, VisitPlace, VisitStatus, visitStatus } from './dashboard-visit';
import { orderDay } from './order-calendar';
import { workshopDay } from './workspace-types';
import './dashboard-home.css';

const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const dateLabel = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const rangeDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateAt = (day: string) => new Date(day + 'T12:00:00Z');

function Visit({ order }: { order: DashboardOrder }) {
  const phase = visitStatus(order);
  return <li>
    <a href={order.href} class={'home-visit home-visit-' + phase.tone} data-order-id={order.id}>
      <strong>{order.vehicle}</strong>
      <VisitPlace location={order.location} />
      <VisitStatus order={order} />
      <VisitPeople people={order.performers} compact />
    </a>
  </li>;
}

function ScheduleWeek({ orders, start, today, selected }: {
  orders: DashboardOrder[]; start: string; today: string; selected: string;
}) {
  const [expanded, setExpanded] = useState(new Set<string>());
  const byDay = new Map<string, DashboardOrder[]>();
  for (const visit of ordersInWeek(orders, start)) {
    const day = byDay.get(visit.date);
    if (day) day.push(visit);
    else byDay.set(visit.date, [visit]);
  }
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = shiftDate(start, index);
    return { day, index, visits: byDay.get(day) ?? [] };
  }).filter(({ day }) => day);
  return <div class="home-schedule-week">
    {days.map(({ day, index, visits }) => {
      const open = expanded.has(day);
      const show = open ? visits : visits.slice(0, 3);
      const label = dateLabel.format(dateAt(day));
      return <section class="home-schedule-day" key={day} data-schedule-day={day}
        data-today={day === today || undefined} data-selected={day === selected || undefined}
        aria-label={label}>
        <a class="home-day-link" href={dashboardScopeHref(start, 'orders', day)}
          aria-label={label + ' · К журналу заказов'} aria-current={day === today ? 'date' : undefined}>
          <time dateTime={day}><span>{weekdays[index]}</span> <b>{Number(day.slice(-2))}</b></time>
          {visits.length > 0 && <span class="home-day-count" aria-label={'Заказов ' + visits.length}>{visits.length}</span>}
        </a>
        {show.length ? <ul id={'calendar-visits-' + day}>
          {show.map(visit => <Visit key={visit.key} order={visit} />)}
        </ul> : <span class="home-day-empty" aria-label="Нет заказов">—</span>}
        {visits.length > 3 && <button class="home-day-more" type="button" aria-expanded={open} aria-controls={'calendar-visits-' + day}
          onClick={() => setExpanded(current => {
            const next = new Set(current);
            if (next.has(day)) next.delete(day);
            else next.add(day);
            return next;
          })}>
          {open ? 'Свернуть' : 'Ещё ' + (visits.length - 3)}<ChevronDown size={15} aria-hidden="true" />
        </button>}
      </section>;
    })}
  </div>;
}

export function DashboardHome({ orders, query = '' }: { orders: DashboardOrder[]; query?: string }) {
  const today = workshopDay();
  const currentWeek = mondayOf(today);
  const params = new URLSearchParams(query);
  const selected = orderDay({ planned_date: params.get('day') });
  const start = mondayOf(orderDay({ planned_date: params.get('week') }) || selected || today);
  const next = shiftDate(start, 7);
  const previous = shiftDate(start, -7);
  const end = shiftDate(start, 13) || '9999-12-31';
  const visibleDay = selected >= start && selected <= end ? selected : '';
  const range = rangeDate.formatRange(dateAt(start), dateAt(end)).replace(/\s*г\./gu, '');
  const hasVisits = ordersInWeek(orders, start).length > 0 || (next && ordersInWeek(orders, next).length > 0);
  const grid = useRef<HTMLDivElement>(null);

  function select(week: string | null, day = '') {
    const weekStart = week || currentWeek;
    const search = new URLSearchParams();
    if (weekStart !== currentWeek || day && mondayOf(day) !== weekStart) search.set('week', weekStart);
    if (day) search.set('day', day);
    location.hash = search.size ? '#home?' + search : '#home';
  }

  useLayoutEffect(() => {
    const scroller = grid.current;
    const day = visibleDay && scroller?.querySelector<HTMLElement>('[data-selected]');
    if (!scroller || !day) return;
    const bounds = scroller.getBoundingClientRect();
    const card = day.getBoundingClientRect();
    if (card.left < bounds.left || card.right > bounds.right) {
      scroller.scrollLeft += card.left - bounds.left;
    }
  }, [start, visibleDay]);

  return <div class="dashboard-home">
    <section class="home-schedule" aria-label="Расписание заказов">
      <div class="home-schedule-header" role="group" aria-label="Период расписания">
        <h2 aria-live="polite">{range}</h2>
        <div class="home-schedule-controls">
          <button type="button" aria-label="Предыдущая неделя" title="Предыдущая неделя"
            disabled={!previous} onClick={() => select(previous)}><ChevronLeft size={18} aria-hidden="true" /></button>
          <button type="button" aria-label="Следующая неделя" title="Следующая неделя"
            disabled={!next} onClick={() => select(next)}><ChevronRight size={18} aria-hidden="true" /></button>
          <label class="home-schedule-picker" title="Выбрать неделю по дате">
            <CalendarDays size={18} aria-hidden="true" />
            <input type="date" value={visibleDay || start} aria-label="Выбрать неделю по дате"
              onChange={event => {
                const day = orderDay({ planned_date: event.currentTarget.value });
                if (day) select(day >= start && day <= end ? start : mondayOf(day), day);
              }} />
          </label>
          <button type="button" onClick={() => select(currentWeek, today)}>Сегодня</button>
        </div>
      </div>
      <div ref={grid} class="home-schedule-calendar" tabIndex={0} role="region" aria-label="Заказы по дням недели">
        <ScheduleWeek orders={orders} start={start} today={today} selected={visibleDay} />
        {next && <ScheduleWeek orders={orders} start={next} today={today} selected={visibleDay} />}
      </div>
      {!hasVisits && <p class="home-schedule-empty">Заказов на эти две недели пока нет.</p>}
    </section>
    <details class="home-weekly">
      <summary>Сводка за неделю</summary>
      <DashboardOverview orders={orders} weekStart={start} onWeekChange={select} layout="home" />
    </details>
  </div>;
}
