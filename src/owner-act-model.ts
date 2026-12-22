import type { Money, OwnerOrder } from './owner-model';
import { customerPrice } from './pay-model';
import { actTintName, actWorkGroups } from './act-amounts.js';
import { isWrappingOperation, taskName } from './shift-model';
import type { ActDocumentData } from './act-document';

export type ActFormat = NonNullable<ActDocumentData['mode']>;
export type ActQuote = {
  agreed_total_kopeks: number | null;
  listed: Record<string, number | null>;
  allocated: Record<string, number | null>;
};
export interface ActRecord {
  act_format?: ActFormat;
  pricing_snapshot?: ActQuote | null;
  number: string | null;
  suggested_number: string | null;
  contract_number: string;
  contract_date: string;
  act_date: string;
  version: number;
  vin: string;
  customer_name: string;
  contractor_name: string;
}

export type ActFields = Pick<ActDocumentData, 'number' | 'contractNumber' | 'contractDate' | 'actDate' | 'vin'>;

export function fieldsFrom(record: ActRecord): ActFields {
  return {
    number: record.number ?? record.suggested_number ?? '',
    actDate: record.act_date, contractNumber: record.contract_number,
    contractDate: record.contract_date, vin: record.vin || '',
  };
}

export function issueSnapshotAmount(record: ActRecord | null): number | null {
  const snapshot = record?.pricing_snapshot;
  // Match the payment register's backfill rule. An older reprint could create the first snapshot.
  if (!record?.number || !snapshot || (record.version !== 1 && record.act_format !== 'grouped')) return null;
  const agreed = snapshot.agreed_total_kopeks;
  if (agreed != null) return Number.isSafeInteger(agreed) && agreed >= 0 ? agreed : null;
  const amounts = Object.values(snapshot.allocated);
  if (!amounts.length) return null;
  let total = 0;
  for (const amount of amounts) {
    if (amount === null || !Number.isSafeInteger(amount) || amount < 0) return null;
    total += amount;
  }
  return Number.isSafeInteger(total) ? total : null;
}

export function actQuote(order: OwnerOrder, record: ActRecord | null, financials: Money | null): ActQuote | null {
  if (record?.pricing_snapshot) return record.pricing_snapshot;
  if (!financials) return null;
  const amounts = new Map((financials.tasks ?? financials.items ?? []).map(row => [row.task_id, row]));
  const allocated: ActQuote['allocated'] = {}, listed: ActQuote['listed'] = {};
  for (const task of order.tasks.filter(task => task.status === 'completed' && !isWrappingOperation(task.work_code))) {
    const row = amounts.get(task.id);
    const amount = row ? customerPrice(row) : null;
    allocated[task.id] = amount;
    listed[task.id] = row?.listed_kopeks === undefined ? amount : row.listed_kopeks;
  }
  return { agreed_total_kopeks: financials.commercial?.agreed_total_kopeks ?? null, allocated, listed };
}

function actJobs(order: OwnerOrder, quote: ActQuote, mode: ActFormat) {
  const prices = mode === 'discount' ? quote.listed : quote.allocated;
  // Later omitted completions belong to the order. An issued act retains its original work list.
  return order.tasks.filter(task => task.status === 'completed' && Object.hasOwn(prices, task.id)).map(task => ({
    id: task.id, workCode: task.work_code, name: mode === 'grouped' && task.work_code === 'W19'
      ? actTintName(task.work_name, task.options?.tint_percent) : taskName(task),
    kopeks: prices[task.id] ?? null,
  }));
}

export function actPreview(order: OwnerOrder, record: ActRecord | null, financials: Money | null) {
  const quote = actQuote(order, record, financials);
  const agreed = quote?.agreed_total_kopeks ?? null;
  // An existing number keeps its original layout, including acts issued before act_format was stored.
  const layout: ActFormat = record?.number ? record.act_format ?? (agreed == null ? 'weighted' : 'names') : 'grouped';
  const jobs = quote ? actJobs(order, quote, layout) : [];
  const groups = actWorkGroups(jobs);
  const unpriced = layout === 'names' ? [] : jobs.filter(job => job.kopeks == null);
  const lineTotal = jobs.reduce<number | null>((sum, job) =>
    sum === null || job.kopeks === null ? null : sum + job.kopeks, 0);
  const inconsistent = layout === 'grouped' && lineTotal !== null && agreed !== null && lineTotal !== agreed;
  const totalKopeks = !jobs.length || unpriced.length ? null : agreed ?? lineTotal;
  return { quote, layout, agreed, jobs, groups, unpriced, totalKopeks, inconsistent };
}

export function templateBytes(chunks: string[]) {
  if (!Array.isArray(chunks) || !chunks.length || chunks.some(chunk => typeof chunk !== 'string' || !chunk)) {
    throw new Error('Missing template');
  }
  const parts = chunks.map(chunk => atob(chunk));
  const result = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) result[offset++] = part.charCodeAt(i);
  }
  return result;
}

export function downloadAct(file: Uint8Array<ArrayBuffer>, filename: string) {
  const url = URL.createObjectURL(new Blob([file], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
