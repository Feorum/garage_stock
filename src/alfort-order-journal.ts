import { alfortColumns, alfortCompletion, sourceText, type AlfortSource } from './alfort-source';
import type { CustomOrderSummary, DashboardOrder } from './dashboard-model';
import { orderDay } from './order-calendar';
import type { AlfortMirrorData, AlfortMirrorRow } from './owner-alfort-mirror';
import type { OwnerOrder } from './owner-model';

export interface AlfortJournalOrder extends DashboardOrder {
  sheetRow?: AlfortMirrorRow;
  openSheetCard?: boolean;
  confirmedPeople: string[];
}

export const sheetRowStatus = {
  planned: 'Запланирован',
  completed: 'Завершён по таблице',
  review: 'Требует проверки',
  removed: 'Заказа больше нет',
};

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
  const vin = sourceText(row.raw.vin).trim().toUpperCase();
  if (!day || !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return [];
  return source.rows.filter(other => other.state !== 'removed' && other.id !== row.id &&
    sourceDay(other.raw.date) === day && sourceText(other.raw.vin).trim().toUpperCase() === vin);
}

export function alfortJournalOrders(orders: DashboardOrder[], standard: OwnerOrder[], custom: CustomOrderSummary[],
  mirror: AlfortMirrorData): AlfortJournalOrder[] {
  const live = new Map(orders.filter(order => !order.isCustom).map(order => [order.id, order]));
  const rawStandard = new Map(standard.map(order => [order.id, order]));
  const rawCustom = new Map(custom.map(order => [order.id, order]));
  const byOrderId = new Map<string, AlfortMirrorRow>();
  const duplicateOrderIds = new Set<string>();
  for (const row of mirror.rows) {
    if (!row.order_id || row.state === 'removed') continue;
    if (byOrderId.has(row.order_id)) duplicateOrderIds.add(row.order_id);
    else byOrderId.set(row.order_id, row);
  }

  function applicationRow(order: DashboardOrder): AlfortJournalOrder {
    const confirmed = order.isCustom ? rawCustom.get(order.id)?.confirmed_performers || [] :
      (rawStandard.get(order.id)?.tasks || []).filter(task => task.status !== 'cancelled')
        .flatMap(task => task.participants?.filter(member => member.status === 'confirmed' && member.confirmed_at)
          .map(member => ({ id: member.mechanic_id, name: member.name })) || []);
    const names = new Map(confirmed.map(({ id, name }) => [id, name]));
    return { ...order, confirmedPeople: [...names.values()].filter(Boolean) };
  }

  function sheetJournalRow(row: AlfortMirrorRow, actual?: DashboardOrder): AlfortJournalOrder {
    const date = sourceDay(row.raw.date);
    const vehicle = sourceText(row.raw.vehicle);
    const native = actual && (row.state === 'planned' || row.state === 'completed' && actual.status === 'closed');
    const saved = row.order_snapshot;
    const snapshotPeople = row.order_id && duplicateOrderIds.has(row.order_id) ? [] :
      saved?.tasks.flatMap(task => task.status !== 'cancelled'
        ? task.people?.filter(member => member.status === 'confirmed').map(member => member.name) || [] : []) || [];
    return {
      ...(actual ? applicationRow(actual) : {
        id: row.id, href: '', isCustom: false, group: '',
        sourceLabel: 'GPT ALFORT', holder: '', people: [], confirmedPeople: [...new Set(snapshotPeople.filter(Boolean))], works: [],
        catalogueKopeks: null, catalogueRateMissing: false, archived: false, inReview: false,
        status: row.state, tone: row.state === 'planned' ? 'pending' : row.state,
      }),
      key: 'alfort-' + row.id, sheetRow: row, openSheetCard: !native,
      date, dateKind: date ? 'planned' : 'none', vehicle: vehicle || 'Автомобиль не указан',
      vin: sourceText(row.raw.vin), colour: sourceText(row.raw.colour), manager: sourceText(row.raw.manager_label),
      phaseLabel: native ? actual.phaseLabel : sheetRowStatus[row.state],
      archived: row.state === 'completed' || Boolean(actual?.archived),
      inReview: row.state === 'review' || Boolean(actual?.inReview),
    };
  }

  if (!mirror.cutover_active) return orders.map(order => {
    const row = !order.isCustom && !duplicateOrderIds.has(order.id) && byOrderId.get(order.id);
    return row ? sheetJournalRow(row, order) : applicationRow(order);
  });
  const physical = mirror.rows.map(row => sheetJournalRow(row,
    row.state !== 'removed' && row.order_id && !duplicateOrderIds.has(row.order_id) ? live.get(row.order_id) : undefined));
  // The list RPC already applies the manifest. An exact binding replaces its
  // application row, and pending or ambiguous spreadsheet rows remain distinct.
  const manual = orders.filter(order => order.isCustom || !byOrderId.has(order.id));
  return physical.concat(manual.map(applicationRow));
}

export type AlfortColumn = typeof alfortColumns[number][1] | 'people';
const columnWidths: Record<AlfortColumn, [number, number]> = {
  date: [5.5, .8], day: [3.8, .7], manager_label: [6, 1], vehicle: [7.5, 1.35], vin: [9.5, 1.2], colour: [5, .85],
  wrapping: [8, 1.2], tint: [7, 1], completion: [6.25, .85], location: [6, 1], handover: [7, 1], notes: [8.5, 1.4],
  people: [8, 1.4],
};
const columnLabels = {
  ...Object.fromEntries(alfortColumns.map(([, key, label]) => [key, label])),
  date: 'Дата', completion: 'Готовность', handover: 'Дата выдачи авто', people: 'Исполнители',
} as Record<AlfortColumn, string>;
export const alfortColumnIds: AlfortColumn[] = [...alfortColumns.map(([, key]) => key), 'people'];

function alfortCell(order: AlfortJournalOrder, column: AlfortColumn) {
  if (column === 'people') return order.confirmedPeople.join(', ');
  if (order.sheetRow) {
    const { raw } = order.sheetRow;
    if (column === 'completion') return alfortCompletion(raw.completion) || 'Пусто';
    return sourceText(column === 'date' ? raw.date_display ?? raw.date : raw[column]);
  }
  switch (column) {
    case 'date': return order.date.split('-').reverse().join('.');
    case 'vehicle': return order.vehicle;
    case 'vin': return order.vin;
    case 'colour': return order.colour;
    case 'manager_label': return order.manager;
    case 'completion': return alfortCompletion(order.status === 'closed' || order.tone === 'completed');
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
  return !needle || [order.date, order.phaseLabel, order.date.split('-').reverse().join('.'),
    ...alfortColumnIds.map(column => alfortCell(order, column)),
    order.sheetRow?.raw.wrapping_note, order.sheetRow?.raw.tint_note,
  ].some(value => value?.toLocaleLowerCase('ru-RU').includes(needle));
}
