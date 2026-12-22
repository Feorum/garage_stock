import { mondayOf, shiftDate } from './dashboard-model';
import { orderDay } from './order-calendar';
import { workshopDay } from './workspace-types';

export type CalendarLayout = 'rows' | 'columns';
export interface CalendarPreference { layout: CalendarLayout; version: number }

export const calendarStates = {
  planned: 'В плане', work: 'В работе', review: 'На проверке',
  completed: 'Выполнен', returned: 'Возвращён', cancelled: 'Отменён',
};

export interface CalendarVisit {
  id: string;
  custom: boolean;
  day: string;
  place: string | null;
  vehicle: string;
  vin_suffix: string | null;
  status: keyof typeof calendarStates;
  works: string[];
  can_work: boolean;
  personal: boolean;
}

export interface CalendarWeek extends CalendarPreference {
  visits: CalendarVisit[];
}

export function validPreference(value: CalendarPreference | null): value is CalendarPreference {
  return !!value && (value.layout === 'columns' || value.layout === 'rows') &&
    Number.isSafeInteger(value.version) && value.version >= 0;
}

export function calendarStart(week?: string) {
  return week && week >= '0001-01-01' && week <= '9999-12-17' &&
    orderDay({ planned_date: week }) && mondayOf(week) === week ? week : mondayOf(workshopDay());
}

export function adjacentMonday(week: string, direction: -1 | 1) {
  const next = shiftDate(week, 7 * direction);
  return next >= '0001-01-01' && next <= '9999-12-17' ? next : '';
}

export function dayPreview(count: number, layout: CalendarLayout, expanded: boolean) {
  const limit = layout === 'columns' ? 3 : 2;
  const visible = expanded || count <= 3 ? count : limit;
  return { visible, hidden: count - visible, expandable: count > 3 };
}

export function workVisit(visit: CalendarVisit) {
  return visit.custom === false && visit.can_work === true;
}

export function visitKey(visit: CalendarVisit) {
  return (visit.custom ? 'c-' : 's-') + visit.id;
}
