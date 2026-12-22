import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  Calendar, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, CircleX, Clock3, Columns3,
  MapPin, Rows3, Undo2, UserRoundCheck, Wrench, X,
} from 'lucide-preact';
import { shiftDate } from './dashboard-model';
import { IconButton, Modal } from './interface';
import { MechanicBoard } from './mechanic-board';
import type { BoardChanges } from './mechanic-board-data';
import { useMechanicWeek } from './mechanic-calendar-data';
import {
  adjacentMonday, calendarStart, calendarStates, dayPreview, visitKey, workVisit,
  type CalendarLayout, type CalendarVisit,
} from './mechanic-calendar-model';
import { workshopDay, type Client, type Navigate, type Profile } from './workspace-types';
import './mechanic-calendar.css';

const stateIcons = {
  planned: Calendar, work: Wrench, review: Clock3, completed: CircleCheck, returned: Undo2, cancelled: CircleX,
};
const dayNames = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const period = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const acrossMonths = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const dateOf = (day: string) => new Date(day + 'T12:00:00Z');
const plural = new Intl.PluralRules('ru-RU');

function orderCount(n: number) {
  const form = plural.select(n);
  return n + (form === 'one' ? ' заказ' : form === 'few' ? ' заказа' : ' заказов');
}

function CalendarDetail({ visit, close }: { visit: CalendarVisit; close(): void }) {
  return <Modal title={visit.vehicle} className="mechanic-calendar-detail" dismiss={close}>
    <header>
      <h2 tabIndex={-1} data-panel-start>{visit.vehicle}</h2>
      <IconButton icon={X} label="Закрыть сведения" onClick={close} />
    </header>
    <p>{visit.place || 'Место не указано'} · {visit.vin_suffix ? 'VIN …' + visit.vin_suffix : 'VIN не указан'}</p>
    <p class={'calendar-state tone-' + visit.status}>{calendarStates[visit.status]}</p>
    <h3>Работы</h3>
    {visit.works.length ? <ul>{visit.works.map((work, index) => <li key={index}>{work}</li>)}</ul> : <p>Работы не указаны.</p>}
    <p class="mechanic-calendar-message">Только просмотр</p>
  </Modal>;
}

function VisitCard({ visit, open }: { visit: CalendarVisit; open(visit: CalendarVisit): void }) {
  const personal = visit.personal && workVisit(visit);
  const Icon = stateIcons[visit.status];
  const vin = visit.vin_suffix ? 'VIN …' + visit.vin_suffix : 'VIN не указан';
  const label = [visit.vehicle, vin, visit.place || 'Место не указано', calendarStates[visit.status],
    personal && 'Вы участвуете', !workVisit(visit) && 'Только просмотр'].filter(Boolean).join(', ');
  return <button type="button" class={'mechanic-calendar-card tone-' + visit.status + (personal ? ' is-personal' : '')}
    data-calendar-visit={visitKey(visit)} aria-label={label} title={label} onClick={event => {
      // Safari does not focus a button tapped with the pointer. The read-only
      // dialog needs that exact opener to restore focus on dismissal.
      event.currentTarget.focus({ preventScroll: true });
      open(visit);
    }}>
    <strong class={visit.vehicle.length > 5 ? 'mc-long-name' : undefined}>{visit.vehicle}</strong>
    <span class="mc-vin">{visit.vin_suffix ? <><span>VIN </span>…{visit.vin_suffix}</> : '—'}</span>
    <span class="mc-place"><MapPin size={12} aria-hidden="true" /><span>{visit.place || '—'}</span></span>
    <span class="mc-state"><Icon size={14} aria-hidden="true" /><span>{calendarStates[visit.status]}</span></span>
    {personal && <UserRoundCheck class="mc-mine" size={15} aria-hidden="true" />}
  </button>;
}

function Day({ day, weekday, visits, layout, expanded, toggle, open }: {
  day: string; weekday: number; visits: CalendarVisit[]; layout: CalendarLayout;
  expanded: boolean; toggle(): void; open(visit: CalendarVisit): void;
}) {
  const { visible, hidden, expandable } = dayPreview(visits.length, layout, expanded);
  const date = dateOf(day);
  const label = period.format(date);
  return <section class="mechanic-calendar-day" aria-labelledby={'calendar-day-' + day}>
    <h2 id={'calendar-day-' + day} class="mechanic-calendar-day-heading" aria-current={day === workshopDay() ? 'date' : undefined}>
      <time dateTime={day} aria-label={dayNames[weekday] + ', ' + label}>
        <span>{dayNames[weekday]}</span><b>{date.getUTCDate()}</b>
      </time>
    </h2>
    <div class="mc-visits">
      {visits.slice(0, visible).map(visit => <VisitCard key={visitKey(visit)} visit={visit} open={open} />)}
      {!visits.length && <span class="mc-empty" aria-label="Нет заказов">—</span>}
      {expandable && <button class="mc-more" type="button" onClick={toggle} aria-expanded={expanded}
        aria-label={(expanded ? 'Свернуть' : 'Показать ещё ' + orderCount(hidden)) + ', ' + label}>
        {expanded ? 'Скрыть' : (layout === 'columns' ? '+' : 'Ещё ') + hidden}
        <ChevronDown size={14} aria-hidden="true" />
      </button>}
    </div>
  </section>;
}

interface CalendarProps {
  client: Client;
  profile: Profile;
  actions: BoardChanges;
  navigate: Navigate;
  recordId?: string;
  week?: string;
}

export function MechanicCalendar({ client, profile, actions, navigate, recordId, week }: CalendarProps) {
  const [picked, setPicked] = useState(() => calendarStart(week));
  const start = recordId ? calendarStart(week) : picked;
  const [weekend, setWeekend] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [details, setDetails] = useState('');
  const [submitted, setSubmitted] = useState('');
  const opener = useRef<{ id: string; y: number } | null>(null);
  const region = useRef<HTMLElement>(null);
  const { layout, choose, ready, saving, visits, refresh, warning, dismissWarning } =
    useMechanicWeek(client, profile.id, start, !!recordId);
  useLayoutEffect(() => {
    if (!recordId) return actions.bindRefresh(refresh);
  }, [actions.bindRefresh, refresh, recordId]);

  useLayoutEffect(() => {
    if (recordId) {
      if (start !== picked) setPicked(start);
      window.scrollTo(0, 0);
      return;
    }
    const position = opener.current;
    if (!position || !region.current) return;
    opener.current = null;
    const el = region.current.querySelector<HTMLButtonElement>('[data-calendar-visit="' + CSS.escape(position.id) + '"]');
    window.scrollTo(0, position.y);
    (el ?? region.current.querySelector('h1'))?.focus({ preventScroll: true });
  }, [recordId, start]);

  function open(visit: CalendarVisit) {
    if (!workVisit(visit)) {
      setDetails(visitKey(visit));
      return;
    }
    setSubmitted('');
    opener.current = { id: visitKey(visit), y: window.scrollY };
    navigate('calendar/' + start, visit.id);
  }
  function changeWeek(day: string) {
    if (!day) return;
    setDetails('');
    setSubmitted('');
    setWeekend(false);
    setExpanded([]);
    setPicked(day);
  }
  const feedback = visits === null
    ? <p role="alert">Не удалось загрузить календарь. <button class="button" onClick={refresh}>Повторить</button></p>
    : visits === undefined ? <p role="status">Загружаем расписание…</p> : null;

  if (recordId) {
    if (!visits) return feedback;
    if (week !== start || !visits.some(v => v.id === recordId && workVisit(v)))
      return <p role="status">Заказ недоступен для работы. <button class="button" onClick={() => navigate('calendar')}>В календарь</button></p>;
    return <MechanicBoard key={recordId} client={client} profile={profile} recordId={recordId} section="my-work"
      actions={actions} navigate={navigate} calendar={{ start, returnToWeek: submittedId => {
        if (submittedId) setSubmitted(submittedId);
        navigate('calendar');
      } }} />;
  }

  const previous = adjacentMonday(start, -1);
  const next = adjacentMonday(start, 1);
  const end = shiftDate(start, 6);
  const byDay = new Map<string, CalendarVisit[]>();
  for (const visit of visits ?? []) {
    const list = byDay.get(visit.day) ?? [];
    list.push(visit);
    byDay.set(visit.day, list);
  }
  const sat = shiftDate(start, 5);
  const weekendCount = (byDay.get(sat)?.length ?? 0) + (byDay.get(end)?.length ?? 0);
  const readonly = visits?.find(visit => visitKey(visit) === details);
  function renderDay(weekday: number) {
    const day = shiftDate(start, weekday);
    return <Day key={day} day={day} weekday={weekday} visits={byDay.get(day) ?? []}
      layout={weekday < 5 ? layout : 'rows'} open={open} expanded={expanded.includes(day)}
      toggle={() => setExpanded(old => old.includes(day) ? old.filter(d => d !== day) : [...old, day])} />;
  }
  return <section ref={region} class="mechanic-calendar">
    <div class="mc-heading">
      <h1 data-route-heading tabIndex={-1}>Календарь</h1>
      {visits && <span class="mb-list-count" aria-label={orderCount(visits.length)}>{visits.length}</span>}
      <div role="group" aria-label="Вид календаря" class="mc-switch" aria-busy={saving}>
        <button type="button" disabled={!ready || saving} aria-pressed={layout === 'columns'} onClick={() => void choose('columns')}>
          <Columns3 size={15} aria-hidden="true" />Столбцы
        </button>
        <button type="button" disabled={!ready || saving} aria-pressed={layout === 'rows'} onClick={() => void choose('rows')}>
          <Rows3 size={15} aria-hidden="true" />Строки
        </button>
      </div>
    </div>
    <div class="mechanic-calendar-toolbar">
      <IconButton icon={ChevronLeft} label="Предыдущая неделя" disabled={!previous} onClick={() => changeWeek(previous)} />
      <strong class="mechanic-calendar-period" aria-live="polite">
        {(start.slice(0, 7) === end.slice(0, 7) ? period : acrossMonths)
          .formatRange(dateOf(start), dateOf(end)).replace(/\s*г\./gu, '')}
      </strong>
      <IconButton icon={ChevronRight} label="Следующая неделя" disabled={!next} onClick={() => changeWeek(next)} />
    </div>
    {warning && <p class="mb-feedback" role="alert">{warning} <button class="button" onClick={dismissWarning}>Закрыть</button></p>}
    {submitted && <p role="status" class="mb-notice">Автомобиль передан владельцу. <a href={'#history/' + encodeURIComponent(submitted)}>Открыть в истории</a></p>}
    {feedback}
    {visits && <>
      <div class="mc-legend" aria-label="Обозначения">
        <span class="mc-mine"><UserRoundCheck size={15} aria-hidden="true" />Вы участвуете</span>
        {(['work','planned','completed','review','returned','cancelled'] as const).map(status => {
          if (['review','returned','cancelled'].includes(status) && !visits.some(v => v.status === status)) return null;
          const Icon = stateIcons[status];
          return <span key={status} class={'tone-' + status}><Icon size={14} aria-hidden="true" />
            {status === 'completed' ? 'Готово' : calendarStates[status]}</span>;
        })}
      </div>
      <div class={'mechanic-calendar-week mc-' + layout} role="region" aria-label="Расписание по дням">
        {[0,1,2,3,4].map(renderDay)}
      </div>
      {!visits.length && <p class="mechanic-calendar-message">На эту неделю заказов пока нет.</p>}
      <button class="mc-weekend" type="button" aria-expanded={weekend} onClick={() => setWeekend(v => !v)}>
        <span>Выходные <span>{shortDate.formatRange(dateOf(sat), dateOf(end))}</span></span>
        <span>{orderCount(weekendCount)}<ChevronDown size={17} aria-hidden="true" /></span>
      </button>
      {weekend && <div class="mc-rows mc-weekend-days" role="region" aria-label="Заказы в выходные">{[5,6].map(renderDay)}</div>}
    </>}
    {readonly && <CalendarDetail visit={readonly} close={() => setDetails('')} />}
  </section>;
}
