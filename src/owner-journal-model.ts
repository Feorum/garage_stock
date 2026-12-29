import type { ActPayment } from './act-payment-model.js';
import type { MonthRow, ResultDetail } from './owner-order-results-model';
import type { CashMovement } from './owner-cash-flow-model';
import { money } from './pay-model';

export const journalKinds = {
  customer_cash: 'Наличные от клиента',
  alfort: 'Поступление ALFORT',
  mechanic: 'Выплата механику',
  contractor: 'Оплата подрядчику',
  materials: 'Покупка материалов и плёнки',
  rent: 'Аренда',
  tax: 'Уплата налога',
  other: 'Прочие расходы',
  mechanic_unpaid: 'Выплата ожидается',
};
export type Kind = keyof typeof journalKinds;
export type Category = 'rent' | 'tax' | 'other';
export type Filter = 'all' | 'in' | 'out' | Kind;
export type Key = { order_id: string; custom: boolean };
export type Exact = string | number | bigint;
export type Cursor = { moved_on: string; event_key: string };
export type BankLine = { order_id: string; number: string; vehicle: string; amount_kopeks: number; available: boolean };
export type Entry = Omit<CashMovement, 'kind'> &
  Cursor & {
    kind: Exclude<Kind, 'tax'>;
    category: Category | null;
    expense_id: string | null;
    expense_title: string | null;
    mechanic_id: string | null;
    act_number: string | null;
    vin_suffix: string | null;
    confirmed_from_source: boolean;
    lines: BankLine[] | null;
  };
export type Act = ActPayment & {
  vin_suffix: string | null;
  receipt_id: string | null;
  received_on: string | null;
  transfer_kopeks: number | null;
  payment_after_period?: boolean;
};
export type Worker = {
  mechanic_id: string;
  name: string;
  accrual_count: number;
  missing: number;
  undated: number;
  accrued_kopeks: string | null;
  paid_kopeks: string | null;
};
export type Share = Key & {
  mechanic_id: string;
  person: string;
  vehicle: string;
  archived: boolean;
  vin_suffix: string | null;
  closed_on: string | null;
  act_number: string | null;
  origin: 'standard' | 'legacy' | 'custom' | null;
  accrued_kopeks: number | null;
  month_accrual: boolean;
  month_paid_kopeks: string | null;
  paid_kopeks: string | null;
  marked_on: string | null;
  balance_kopeks: string | null;
};
export type Expense = {
  id: string;
  period_start: string;
  category: Category;
  title: string;
  source: string;
  amount_kopeks: number | null;
  paid_kopeks: string | null;
  month_paid_kopeks: string | null;
  balance_kopeks: string | null;
  payments_complete: boolean;
  version: number;
  voided_at: string | null;
  allocated_kopeks: string;
};
export type Visit = Key & { vehicle: string; vin_suffix: string | null; closed_on: string | null };
export type Detail = { visits: Share[]; movements: Entry[] };
export type VisitDetail = Detail & {
  order: Visit & { status: string; archived: boolean; standalone?: NamedAmount[]; allocations?: NamedAmount[] };
  act: Act | null;
  result: ResultDetail & {
    source_token: string;
    confirmed_reference?: ResultDetail['reference'];
    rent_id?: string | null;
    other_id?: string | null;
  };
};
export type NamedAmount = { name: string; kopeks: number };
export type ChargeDetail = {
  expense: Expense;
  movements: Entry[];
  allocations: (Key & { vehicle: string; amount_kopeks: number; work_date: string })[];
};
export type WorkSummary = {
  period_start: string;
  known_count: number;
  visit_count: number;
  missing_charges: number;
  known_kopeks: string | null;
  charges_kopeks: string;
  allocated_kopeks: string;
  additional_kopeks: string;
  result_kopeks: string | null;
};
export type Totals = { received: string; spent: string; count: number };
export type Journal = {
  snapshot: string;
  month: string;
  as_of: string;
  next: Cursor | null;
  rows: Entry[];
  totals: Totals;
  selection: Totals;
  staff: Worker[];
  acts: Act[];
  results: (MonthRow & { vin_suffix: string | null })[];
  expenses: Expense[];
  pending: Visit[];
  work_summary?: WorkSummary;
};
export type HistoricData = Record<string, unknown> | null;
export type Change = {
  id: string;
  occurred_at: string;
  actor: string | null;
  action: string;
  reason: string | null;
  source_id: string;
  replacement_id: string | null;
  before_data: HistoricData;
  after_data: HistoricData;
};
export type Audit = { changes: Change[]; more: boolean };
export const actionLabels = {
  cash_add: 'Новое движение',
  cash_replace: 'Исправление операции',
  cash_void: 'Отмена операции',
  bank_add: 'Поступление ALFORT',
  bank_replace: 'Замена банковского платежа',
  bank_void: 'Отмена поступления',
  act_mark: 'Отметка об оплате акта',
  expense_save: 'Начисление за период',
  expense_void: 'Отмена начисления',
  result_save: 'Результат по заказу',
  film_save: 'Плёнка по заказу',
  payroll_save: 'Начисление механику',
  legacy_pay: 'Распределение по работе',
  custom_pay: 'Сумма по кастомному заказу',
  expense_payment_change: 'Изменение оплаты расхода',
};
export type Action = Exclude<keyof typeof actionLabels, 'expense_payment_change'>;
export type Draft = { action: Action; payload: Record<string, unknown> };
export interface Preview {
  token: string;
  before: HistoricData;
  after: HistoricData;
  reason_required: boolean;
  impact: {
    money_by_period: {
      period_start: string;
      net_before_kopeks: string;
      net_after_kopeks: string;
      net_delta_kopeks: string;
    }[];
    recipients: {
      mechanic_id?: string;
      payee: string;
      order_id: string;
      custom: boolean;
      kind: string;
      delta_kopeks: number;
      period_start: string;
    }[];
    act_changes: { before: HistoricData; after: HistoricData }[];
    expenses: { before: HistoricData; after: HistoricData }[];
    balances?: {
      name: string;
      vehicle: string;
      period_start: string;
      accrued: string | null;
      prior: string | null;
      next: string | null;
    }[];
    work_by_period?: { before: WorkSummary; after: WorkSummary }[];
  };
}

export function asCents(n: unknown): bigint | null {
  if (typeof n === 'bigint') return n;
  if (typeof n === 'number' && Number.isSafeInteger(n)) return BigInt(n);
  if (typeof n === 'string' && /^-?\d+$/.test(n)) return BigInt(n);
  return null;
}
export function display(n: unknown, fallback = 'Нет данных') {
  const cents = asCents(n);
  return cents == null ? fallback : money(cents);
}
export function amount(n: unknown, fallback = '—') {
  return display(n, fallback).replace(/\s*BYN$/u, '');
}
export function signed(n: bigint, currency = false) {
  return (n > 0n ? '+' : '') + (currency ? money(n) : amount(n));
}
export function net(t: Totals) {
  return BigInt(t.received) - BigInt(t.spent);
}
export function entryKind(row: Entry): Kind {
  return row.category === 'tax' ? 'tax' : row.kind;
}
export function isIncome(row: Entry) {
  return row.kind === 'alfort' || row.kind === 'customer_cash';
}
export const visitKey = (v: Key) => (v.custom ? 'custom-' : '') + v.order_id;
export const visitName = (v: { vehicle: string; vin_suffix?: string | null; custom?: boolean }) =>
  [v.vehicle, v.vin_suffix ? 'VIN …' + v.vin_suffix : '', v.custom && 'Кастомный'].filter(Boolean).join(' · ');
export const monthLabel = (month: string) =>
  new Date(month.slice(0, 7) + '-01T12:00:00Z')
    .toLocaleDateString('ru-RU', { year: 'numeric', month: 'long', timeZone: 'UTC' })
    .replace(/\s*г\.$/u, '');
export function monthShift(month: string, delta: number) {
  const date = new Date(month + '-01T12:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + delta);
  const next = date.toISOString().slice(0, 7);
  return /^\d{4}-\d\d$/.test(next) && !next.startsWith('0000') ? next : '';
}
export function subtotal(items: unknown[]) {
  const entries = items.map(asCents);
  const known = entries.filter((n): n is bigint => n !== null);
  const value = known.reduce((n, k) => n + k, 0n);
  return {
    value,
    count: items.length,
    missing: items.length - known.length,
    known: known.length,
    complete: known.length === items.length ? value : null,
  };
}
export function monthlyResult(report: Pick<Journal, 'results' | 'expenses' | 'pending'>) {
  const entries = subtotal(report.results.map(x => x.result_kopeks));
  const expenses = report.expenses.filter(x => !x.voided_at);
  const overhead = subtotal(expenses.map(x => x.amount_kopeks));
  const assigned = subtotal(expenses.map(x => x.allocated_kopeks));
  const complete =
    entries.complete !== null &&
    overhead.complete !== null &&
    report.pending.length === 0 &&
    assigned.complete !== null &&
    assigned.value <= overhead.value;
  const additional = overhead.value - assigned.value;
  return { entries, overhead, assigned, additional, complete, result: complete ? entries.value - additional : null };
}
export function statementLabel(s: Share) {
  const balance = asCents(s.balance_kopeks);
  if (s.paid_kopeks === null) return s.marked_on ? 'Выплата ожидается' : 'Нет отметки';
  if (balance == null) return 'Сумма уточняется';
  return balance < 0n ? 'Переплата' : balance === 0n ? 'Выплачено' : 'Остаток';
}
export function sourceDrift(detail: ResultDetail & { confirmed_reference?: ResultDetail['reference'] }) {
  const { saved, reference, confirmed_reference: confirmed } = detail;
  if (!saved) return [];
  const changed: string[] = [];
  if (
    reference.revenue_kopeks !== (confirmed ? confirmed.revenue_kopeks : saved.revenue_kopeks) ||
    (confirmed && reference.issued_act !== confirmed.issued_act)
  ) {
    changed.push(reference.issued_act ? 'сумма акта' : 'цена для клиента');
  }
  if (reference.film_kopeks !== (confirmed ? confirmed.film_kopeks : saved.consumables_kopeks)) changed.push('плёнка');
  if (reference.labor_kopeks !== (confirmed ? confirmed.labor_kopeks : saved.labor_kopeks)) changed.push('начисления');
  if (reference.other_kopeks !== undefined &&
      reference.other_kopeks !== (confirmed ? confirmed.other_kopeks : saved.other_kopeks))
    changed.push('расходы по заказу');
  if (reference.separate_custom_amounts !== (confirmed?.separate_custom_amounts ?? false))
    changed.push('отдельные суммы');
  return changed;
}
export function validatePage(data: Journal) {
  if (
    !data ||
    !data.snapshot ||
    ![data.rows, data.acts, data.staff, data.expenses, data.results, data.pending].every(Array.isArray) ||
    ![data.totals, data.selection].every(
      s => s && Number.isSafeInteger(s.count) && asCents(s.received) !== null && asCents(s.spent) !== null
    )
  )
    throw new Error('Invalid journal data');
  if (data.work_summary) {
    const result = monthlyResult(data);
    if (
      result.result !== asCents(data.work_summary.result_kopeks) ||
      result.assigned.value !== asCents(data.work_summary.allocated_kopeks) ||
      result.entries.known !== data.work_summary.known_count ||
      result.entries.count + data.pending.length !== data.work_summary.visit_count
    ) {
      throw new Error('Journal summary is inconsistent');
    }
  }
  return data;
}
