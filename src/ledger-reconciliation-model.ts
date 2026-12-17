import { ledgerReadOnly, resultFor, settlementActStatus } from './ledger-shared.js';
import type { Calc, LedgerData, LedgerRow, Value } from './ledger-types';

export type LedgerProfile = 'orders' | 'settlement';
export type ReconciliationSource = { data: LedgerData; calc: Calc };
type RowKey = { row: LedgerRow; date: string | null; vins: string[] };
type Resolution =
  | 'linked'
  | 'order-only'
  | 'act-only'
  | 'without-act'
  | 'act-unknown';
type Reason = 'missing-date' | 'missing-vin' | 'multiple-vins' | 'collision' | 'no-counterpart';
export type ReconciliationRecord = {
  order?: RowKey;
  settlement?: RowKey;
  status: Resolution;
  reason?: Reason;
};

const VIN = /^[A-HJ-NPR-Za-hj-npr-z0-9]{17}$/;
const VIN_IN_TEXT = /(?<![\p{L}\p{N}\p{M}])[A-HJ-NPR-Za-hj-npr-z0-9]{17}(?![\p{L}\p{N}\p{M}])/gu;

function orderVin(value: Value): string[] {
  if (typeof value !== 'string') return [];
  const vin = value.trim();
  return VIN.test(vin) ? [vin.toUpperCase()] : [];
}

function settlementVins(value: Value): string[] {
  if (typeof value !== 'string') return [];
  return [...new Set([...value.matchAll(VIN_IN_TEXT)].map(([vin]) => vin.toUpperCase()))];
}

export function reconciliationDay(value: Value): string | null {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/.exec(input);
  const dotted = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(input);
  const date = iso
    ? `${iso[1]}-${iso[2]}-${iso[3]}`
    : dotted && `${dotted[3]}-${dotted[2].padStart(2, '0')}-${dotted[1].padStart(2, '0')}`;
  if (!date || date.startsWith('0000')) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}

function sourceRows(source: ReconciliationSource, section: LedgerProfile) {
  return source.data.rows.filter((row) =>
    !row.archived && row.section === section && !ledgerReadOnly(source.data.sheet, section, row));
}

export function reconciliationValue(source: ReconciliationSource, row: LedgerRow, column: string) {
  return resultFor(source.data.sheet, row, column, source.calc);
}

function rowKey(source: ReconciliationSource, row: LedgerRow, profile: LedgerProfile): RowKey {
  const day = reconciliationValue(source, row, 'A');
  const value = reconciliationValue(source, row, profile === 'orders' ? 'E' : 'C');
  return {
    row,
    date: day.status === 'error' ? null : reconciliationDay(day.value),
    vins: value.status === 'error' ? [] : (profile === 'orders' ? orderVin : settlementVins)(value.value),
  };
}

function actState(source: ReconciliationSource, row: LedgerRow): 'act-only' | 'without-act' | 'act-unknown' {
  const status = settlementActStatus(row, reconciliationValue(source, row, 'W'));
  return status === 'act' ? 'act-only' : status === 'owner' ? 'without-act' : 'act-unknown';
}

function index(keys: RowKey[]) {
  const indexed = new Map<string, RowKey[]>();
  for (const key of keys) {
    if (!key.date) continue;
    for (const vin of key.vins) {
      const identity = `${key.date} ${vin}`;
      const group = indexed.get(identity);
      if (group) group.push(key);
      else indexed.set(identity, [key]);
    }
  }
  return indexed;
}

function missingKey(key: RowKey): Reason | undefined {
  if (key.vins.length > 1) return 'multiple-vins';
  if (!key.date) return 'missing-date';
  if (!key.vins.length) return 'missing-vin';
}

export function reconcileLedger(orders: ReconciliationSource, settlement: ReconciliationSource): ReconciliationRecord[] {
  const orderKeys = sourceRows(orders, 'orders').map((row) => rowKey(orders, row, 'orders'));
  const settlementKeys = sourceRows(settlement, 'settlement').map((row) => ({
    key: rowKey(settlement, row, 'settlement'),
    status: actState(settlement, row),
  }));
  const actKeys = settlementKeys.filter(({ status }) => status === 'act-only').map(({ key }) => key);
  const ordersByKey = index(orderKeys);
  const actsByKey = index(actKeys);
  const paired = new Set<RowKey>();
  const records: ReconciliationRecord[] = orderKeys.map((order) => {
    const invalid = missingKey(order);
    if (invalid) return { order, status: 'order-only', reason: invalid };
    const identity = `${order.date} ${order.vins[0]}`;
    const acts = actsByKey.get(identity) || [];
    const duplicate = (ordersByKey.get(identity)?.length ?? 0) > 1 || acts.length > 1;
    if (duplicate) return { order, status: 'order-only', reason: 'collision' };
    const counterpart = acts[0];
    if (!counterpart) return { order, status: 'order-only', reason: 'no-counterpart' };
    if (counterpart.vins.length !== 1) return { order, status: 'order-only', reason: 'multiple-vins' };
    paired.add(counterpart);
    return { order, settlement: counterpart, status: 'linked' };
  });
  for (const { key, status } of settlementKeys) {
    if (paired.has(key)) continue;
    if (status !== 'act-only') {
      records.push({ settlement: key, status });
      continue;
    }
    const identity = `${key.date} ${key.vins[0]}`;
    const duplicate = (actsByKey.get(identity)?.length ?? 0) > 1 || (ordersByKey.get(identity)?.length ?? 0) > 1;
    records.push({
      settlement: key,
      status,
      reason: missingKey(key) || (duplicate ? 'collision' : 'no-counterpart'),
    });
  }
  return records;
}
