import { alfortColumns, alfortCompletion, sourceText, type AlfortSource } from './alfort-source';
import type { DashboardOrder } from './dashboard-model';
import { orderDay } from './order-calendar';
import type { AlfortMirrorData, AlfortMirrorRow } from './owner-alfort-mirror';

export interface AlfortJournalOrder extends DashboardOrder {
  sheetRow?: AlfortMirrorRow;
  openSheetCard?: boolean;
  snapshotPeople?: string[];
}

export const sheetRowStatus = {
  planned: 'Запланирован',
  completed: 'Завершён по таблице',
  review: 'Требует проверки',
  removed: 'Заказа больше нет',
};

function verifiedVin(value: AlfortSource['vin']) {
  const vin = sourceText(value).normalize('NFKC').replace(/[\s‐‑‒–—−-]/gu, '').toUpperCase();
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? vin : '';
}

function sourceDay(value: AlfortSource['date']) {
  const raw = sourceText(value).trim();
  const match = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(raw);
  const iso = match ? [match[3], match[2].padStart(2, '0'), match[1].padStart(2, '0')].join('-') : raw;
  return /^[1-9]\d{3}-/.test(iso) ? orderDay({ planned_date: iso }) : '';
}

// Same source, date and VIN identify observations to compare, not an
// automatic link to an order. Only the server marks an ambiguous visit.
export function duplicateObservations(row: AlfortMirrorRow, source: AlfortMirrorData) {
  if (!row.issues.includes('DUPLICATE_SOURCE_OBSERVATION')) return [];
  const day = sourceDay(row.raw.date);
  const vin = verifiedVin(row.raw.vin);
  if (!day || !vin) return [];
  return source.rows.filter(other => other.state !== 'removed' && other.id !== row.id &&
    sourceDay(other.raw.date) === day && verifiedVin(other.raw.vin) === vin);
}

export function matchesAlfortVisit(row: AlfortMirrorRow, actual: DashboardOrder) {
  if (!row.order_id || row.order_id !== actual.id || actual.isCustom || row.state === 'removed' ||
      row.issues.some(issue => ['DUPLICATE_SOURCE_OBSERVATION', 'SOURCE_IDENTITY_CHANGED',
        'ALFORT_APPLICATION_IDENTITY_CHANGED'].includes(issue))) return false;
  const day = sourceDay(row.raw.date);
  const vin = verifiedVin(row.raw.vin);
  return Boolean(day && day === actual.details?.plannedDate && vin && vin === verifiedVin(actual.vin));
}

export function alfortJournalOrders(orders: DashboardOrder[], mirror: AlfortMirrorData): AlfortJournalOrder[] {
  const live = new Map(orders.filter(order => !order.isCustom).map(order => [order.id, order]));
  const byOrderId = new Map<string, AlfortMirrorRow>();
  const duplicateOrderIds = new Set<string>();
  for (const row of mirror.rows) {
    if (!row.order_id || row.state === 'removed') continue;
    if (byOrderId.has(row.order_id)) duplicateOrderIds.add(row.order_id);
    else byOrderId.set(row.order_id, row);
  }

  function sheetJournalRow(row: AlfortMirrorRow, actual?: DashboardOrder): AlfortJournalOrder {
    const date = sourceDay(row.raw.date);
    const vehicle = sourceText(row.raw.vehicle);
    const native = actual && (row.state === 'planned' || row.state === 'completed' && actual.status === 'closed');
    const snapshotPeople = row.state === 'removed' ?
      row.order_snapshot?.tasks.flatMap(task => task.status !== 'cancelled'
        ? task.people?.filter(member => member.status === 'confirmed').map(member => member.name) || [] : []) || [] : [];
    return {
      ...(actual || {
        id: row.id, href: '', isCustom: false, group: '',
        sourceLabel: 'GPT ALFORT', holder: '', people: [], performers: [], works: [],
        catalogueKopeks: null, catalogueRateMissing: false, archived: false, inReview: false,
        status: row.state, tone: row.state === 'planned' ? 'pending' : row.state,
      }),
      key: native ? actual.key : 'alfort-' + row.id, sheetRow: row, openSheetCard: !native,
      date, dateKind: date ? 'planned' : 'none', vehicle: vehicle || 'Автомобиль не указан',
      vin: sourceText(row.raw.vin), colour: sourceText(row.raw.colour), manager: sourceText(row.raw.manager_label),
      location: sourceText(row.raw.location).trim(),
      sheetCompletion: alfortCompletion(row.raw.completion),
      status: native ? actual.status : row.state,
      returned: native ? actual.returned : false,
      phaseLabel: native ? actual.phaseLabel : sheetRowStatus[row.state],
      archived: row.state === 'completed' || Boolean(actual?.archived),
      inReview: row.state === 'review' || Boolean(actual?.inReview),
      snapshotPeople: [...new Set(snapshotPeople.filter(Boolean))],
    };
  }

  if (!mirror.cutover_active) return orders.map(order => {
    const row = !duplicateOrderIds.has(order.id) && byOrderId.get(order.id);
    return row && matchesAlfortVisit(row, order) ? sheetJournalRow(row, order) : order;
  });
  const matched = new Set<string>();
  const physical = mirror.rows.map(row => {
    const actual = row.order_id && !duplicateOrderIds.has(row.order_id) ? live.get(row.order_id) : undefined;
    if (!actual || !matchesAlfortVisit(row, actual)) return sheetJournalRow(row);
    matched.add(actual.id);
    return sheetJournalRow(row, actual);
  });
  // Only an exact server binding replaces the application's own row.
  return physical.concat(orders.filter(order => order.isCustom || !matched.has(order.id)));
}

export type AlfortColumn = typeof alfortColumns[number][1] | 'people' | 'phase';
const columnWidths: Record<AlfortColumn, [number, number]> = {
  date: [5.9, .8], day: [3.8, .7], manager_label: [6, 1], vehicle: [10.5, 1.55], vin: [6, .8], colour: [5, .85],
  wrapping: [8, 1.2], tint: [7, 1], completion: [8, 1.2], location: [6, .95], handover: [7, 1], notes: [8.5, 1.4],
  people: [8, 1.25], phase: [7.4, 1],
};
const columnLabels = {
  ...Object.fromEntries(alfortColumns.map(([, key, label]) => [key, label])),
  date: 'Дата визита', handover: 'Дата выдачи авто', people: 'Исполнители', phase: 'Статус',
} as Record<AlfortColumn, string>;
export const alfortColumnIds: AlfortColumn[] = [...alfortColumns.map(([, key]) => key), 'people', 'phase'];

function alfortCell(order: AlfortJournalOrder, column: AlfortColumn) {
  if (column === 'people') return (order.snapshotPeople?.length ? order.snapshotPeople :
    (order.performers.length ? order.performers : order.people).map(person => person.name)).filter(Boolean).join(', ');
  if (column === 'phase') return order.phaseLabel;
  if (column === 'completion') return order.sheetCompletion;
  if (order.sheetRow) {
    const { raw } = order.sheetRow;
    if (column === 'date') return raw.date_display ?? (order.date ? order.date.split('-').reverse().join('.') : sourceText(raw.date));
    return sourceText(raw[column]);
  }
  switch (column) {
    case 'date': return order.date.split('-').reverse().join('.');
    case 'vehicle': return order.vehicle;
    case 'vin': return order.vin;
    case 'colour': return order.colour;
    case 'manager_label': return order.manager;
    case 'location': return order.location;
    default: return '';
  }
}

export const alfortOrderColumns = Object.fromEntries(alfortColumnIds.map(column => [column, {
  label: columnLabels[column],
  minWidth: columnWidths[column][0],
  weight: columnWidths[column][1],
  value: (order: AlfortJournalOrder) => alfortCell(order, column),
  ...(column === 'date' && { sortValue: (order: AlfortJournalOrder) => order.date }),
}])) as Record<AlfortColumn, {
  label: string; minWidth: number; weight: number;
  value: (order: AlfortJournalOrder) => string;
  sortValue?: (order: AlfortJournalOrder) => string;
}>;

export function matchesAlfortOrder(order: AlfortJournalOrder, query: string) {
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  return !needle || [order.date, order.phaseLabel, order.date.split('-').reverse().join('.'), verifiedVin(order.vin),
    ...alfortColumnIds.map(column => alfortCell(order, column)),
    order.sheetRow?.raw.wrapping_note, order.sheetRow?.raw.tint_note,
  ].some(value => value?.toLocaleLowerCase('ru-RU').includes(needle));
}
