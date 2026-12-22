import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CalendarDays, ChevronLeft, ChevronRight, MapPin, X } from 'lucide-preact';
import { subscribeBoardUpdates } from './board-updates';
import { mondayOf, shiftDate } from './dashboard-model';
import { IconButton, Modal } from './interface';
import { orderDay } from './order-calendar';
import { readRpc } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';
import './mechanic-calendar.css';

const statusText = {
  planned: 'Запланирован', work: 'В работе', review: 'На проверке',
  completed: 'Выполнен', returned: 'Возвращён', cancelled: 'Отменён',
};

interface CalendarVisit {
  id: string;
  custom: boolean;
  day: string;
  place: string | null;
  vehicle: string;
  vin_suffix: string | null;
  status: keyof typeof statusText;
  works: string[];
}

const weekday = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const period = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const earliest = '0001-01-01';
const latest = '9999-12-17';
const dateOf = (day: string) => new Date(day + 'T12:00:00Z');

function CalendarDetail({ visit, close }: { visit: CalendarVisit; close(): void }) {
  return <Modal title={visit.vehicle} className="mechanic-calendar-detail" dismiss={close}>
    <header>
      <h2 tabIndex={-1} data-panel-start>{visit.vehicle}</h2>
      <IconButton icon={X} label="Закрыть сведения" onClick={close} />
    </header>
    <p>{visit.place || 'Место не указано'} · {visit.vin_suffix ? 'VIN …' + visit.vin_suffix : 'VIN не указан'}</p>
    <p class={'calendar-state tone-' + visit.status}>{statusText[visit.status]}</p>
    <h3>Работы</h3>
    {visit.works.length ? <ul>{visit.works.map((work, index) => <li key={index}>{work}</li>)}</ul> : <p>Работы не указаны.</p>}
  </Modal>;
}

function Week({ start, byDay, today, open }: {
  start: string; byDay: Map<string, CalendarVisit[]>; today: string; open(visit: CalendarVisit): void;
}) {
  return <div class="mechanic-calendar-week">
    {Array.from({ length: 7 }, (_, index) => shiftDate(start, index)).map(day => {
      const date = dateOf(day);
      const visits = byDay.get(day);
      return <section class="mechanic-calendar-day" aria-labelledby={'calendar-day-' + day} key={day}>
        <h2 id={'calendar-day-' + day} class="mechanic-calendar-day-heading" aria-current={day === today ? 'date' : undefined}>
          <time dateTime={day}><span>{weekday.format(date)}</span><strong>{shortDate.format(date).replace(/\.$/u, '')}</strong></time>
        </h2>
        {visits?.length ? <ul>{visits.map(visit => <li key={(visit.custom ? 'c-' : 's-') + visit.id}>
          <button type="button" class={'mechanic-calendar-card tone-' + visit.status} onClick={() => open(visit)}>
            <span class="mechanic-calendar-place"><MapPin size={13} aria-hidden="true" />{visit.place || 'Место не указано'}</span>
            <strong>{visit.vehicle}</strong>
            <span>{visit.vin_suffix ? 'VIN …' + visit.vin_suffix : 'VIN не указан'}</span>
            <span class="calendar-state">{statusText[visit.status]}</span>
          </button>
        </li>)}</ul> : <span class="mechanic-calendar-empty" aria-label="Нет заказов">—</span>}
      </section>;
    })}
  </div>;
}

export function MechanicCalendar({ client, profileId }: { client: Client; profileId: string }) {
  const today = workshopDay();
  const currentWeek = mondayOf(today);
  const [picked, setPicked] = useState(today);
  const start = mondayOf(picked);
  const next = shiftDate(start, 7);
  const end = shiftDate(start, 13);
  const [snapshot, setSnapshot] = useState<{ start: string; visits: CalendarVisit[] | null } | null>(null);
  const [open, setOpen] = useState<{ custom: boolean; id: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const visibleColumn = useRef(0);

  useEffect(() => {
    const ctl = new AbortController();
    let request = 0;
    async function read() {
      const sequence = ++request;
      try {
        const visits = await readRpc<CalendarVisit[]>(client, 'garage_mechanic_calendar', { p_start: start }, ctl.signal);
        if (!Array.isArray(visits)) throw new Error('Invalid calendar response');
        if (!ctl.signal.aborted && sequence === request) setSnapshot({ start, visits });
      } catch {
        if (!ctl.signal.aborted && sequence === request) setSnapshot({ start, visits: null });
      }
    }
    const refresh = () => { if (!document.hidden && navigator.onLine) void read(); };
    void read();
    const disconnect = subscribeBoardUpdates(client, profileId, refresh, undefined, 'calendar', false);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => {
      ctl.abort();
      disconnect();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.clearInterval(timer);
    };
  }, [client, profileId, start, retry]);

  function restoreColumn() {
    const container = scroller.current;
    const week = container?.firstElementChild as HTMLElement | null;
    if (container && week) container.scrollLeft = visibleColumn.current * week.clientWidth / 7;
  }
  function scrollToDay(day: string) {
    const weekdayIndex = (dateOf(day).getUTCDay() + 6) % 7;
    visibleColumn.current = Math.min(4, Math.max(0, weekdayIndex - 1));
    restoreColumn();
  }
  useLayoutEffect(() => scrollToDay(picked), [picked]);
  useEffect(() => {
    const portrait = window.matchMedia('(orientation: portrait)');
    const restore = () => { if (portrait.matches) requestAnimationFrame(restoreColumn); };
    portrait.addEventListener('change', restore);
    return () => portrait.removeEventListener('change', restore);
  }, []);

  const visits = snapshot?.start === start ? snapshot.visits : undefined;
  const byDay = new Map<string, CalendarVisit[]>();
  for (const visit of visits ?? []) {
    const others = byDay.get(visit.day);
    if (others) others.push(visit);
    else byDay.set(visit.day, [visit]);
  }
  const active = visits?.find(visit => visit.id === open?.id && visit.custom === open?.custom);
  function select(day: string) {
    setOpen(null);
    if (day === picked) scrollToDay(day);
    setPicked(day);
  }

  return <section class="mechanic-calendar">
    <h1 data-route-heading tabIndex={-1}>Расписание заказов</h1>
    <div class="mechanic-calendar-toolbar">
      <strong class="mechanic-calendar-period">{period.formatRange(dateOf(start), dateOf(end))}</strong>
      <div class="mechanic-calendar-controls">
        <IconButton icon={ChevronLeft} label="Предыдущая неделя" disabled={start <= earliest} onClick={() => select(shiftDate(start, -7))} />
        <IconButton icon={ChevronRight} label="Следующая неделя" disabled={!next || next > latest} onClick={() => select(next)} />
        <label class="mechanic-calendar-picker" title="Выбрать дату">
          <CalendarDays size={19} aria-hidden="true" />
          <input type="date" aria-label="Выбрать дату" value={picked} min={earliest} max={latest} onChange={event => {
            const day = orderDay({ planned_date: event.currentTarget.value });
            if (day && day >= earliest && day <= latest) select(day);
          }} />
        </label>
        <button type="button" class="button button-small" aria-pressed={start === currentWeek} onClick={() => select(today)}>
          Текущая неделя
        </button>
      </div>
    </div>
    {visits === null ? <p role="alert">Не удалось загрузить календарь. <button class="button" onClick={() => setRetry(n => n + 1)}>Повторить</button></p>
      : visits === undefined ? <p role="status">Загружаем расписание…</p> : null}
    <div class="mechanic-calendar-scroll" role="region" aria-label="Расписание по дням" tabIndex={0} ref={scroller} onScroll={event => {
      const element = event.currentTarget;
      const week = element.firstElementChild as HTMLElement | null;
      if (week && element.scrollWidth > element.clientWidth) {
        visibleColumn.current = Math.round(element.scrollLeft * 7 / week.clientWidth);
      }
    }}>
      <Week start={start} today={today} byDay={byDay} open={setOpen} />
      <Week start={next} today={today} byDay={byDay} open={setOpen} />
    </div>
    {visits?.length === 0 && <p class="mechanic-calendar-message">Заказов на эти две недели пока нет.</p>}
    {active && <CalendarDetail visit={active} close={() => setOpen(null)} />}
  </section>;
}
