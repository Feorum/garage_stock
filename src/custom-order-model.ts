import { decimal, hundredths } from './pay-model';
import type { Staff } from './owner-model';
import type { CustomOrderSummary } from './dashboard-model';

type Kind = 'work' | 'preparation' | 'heat';
type WorkPay = { mechanic_id: string; name: string; kopeks: number };
type CustomWork = {
  id: string; name: string; kind: Kind; wrapping: boolean; payments: WorkPay[];
  price_kopeks?: number | null;
};
export type CustomerPriceMode = 'works' | 'manual';
export type PayDraft = { key: string; mechanic_id: string; name: string; amount: string };
export type WorkDraft = Omit<CustomWork, 'payments' | 'price_kopeks'> & { price: string; payments: PayDraft[] };

const steps: WorkDraft[] = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Подготовка', kind: 'preparation', wrapping: false, price: '', payments: [] },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Загрев', kind: 'heat', wrapping: false, price: '', payments: [] }
];

export function wrappingPresent(rows: WorkDraft[], services: string) {
  return rows.some(row => row.wrapping) || [services, ...rows.map(row => row.name)].join('\n').split('\n').some(line =>
    /(^|[^а-яё])(оклейка|поклейка)([^а-яё]|$)/iu.test(line) &&
    !/(^|[^а-яё])(без|не)\s+(оклейк|поклейк)/iu.test(line));
}

export function ensureWorkSteps(rows: WorkDraft[], services: string): WorkDraft[] {
  if (!wrappingPresent(rows, services)) return rows.filter(row => row.kind === 'work' || row.payments.length > 0);
  // Reuse pinned IDs, retaining pay rows and eliminating duplicates on repeat.
  return [...rows, ...steps.filter(step => !rows.some(row => row.id === step.id))];
}

export function asWorkDraft(works: CustomWork[]): WorkDraft[] {
  return works.map(({ price_kopeks, ...row }) => ({
    ...row, price: price_kopeks == null ? '' : decimal(price_kopeks),
    payments: row.payments.map(p => ({
      key: p.mechanic_id, mechanic_id: p.mechanic_id, name: p.name, amount: decimal(p.kopeks),
    })),
  }));
}

function invalidWorkName(row: WorkDraft) {
  const name = row.name.trim();
  return !name || (row.kind === 'work' && /^(подготовка|загрев)$/iu.test(name));
}

function asWorks(rows: WorkDraft[], roster: Staff[]): CustomWork[] | null {
  const works: CustomWork[] = [];
  if (rows.length > 102) return null;
  for (const row of rows) {
    if (invalidWorkName(row) || row.payments.length > 50) return null;
    const payments: WorkPay[] = [];
    for (const pay of row.payments) {
      const kopeks = hundredths(pay.amount);
      const name = pay.name || roster.find(person => person.id === pay.mechanic_id)?.name;
      if (!pay.mechanic_id || !name || kopeks === null || payments.some(p => p.mechanic_id === pay.mechanic_id)) return null;
      payments.push({ mechanic_id: pay.mechanic_id, kopeks, name });
    }
    works.push({ id: row.id, kind: row.kind, wrapping: row.wrapping, name: row.name.trim(), payments,
      ...(row.kind === 'work' && { price_kopeks: hundredths(row.price) }) });
  }
  return works;
}

export type NamedAmount = { name: string; kopeks: number };
export type CustomOrder = CustomOrderSummary & {
  services: string;
  works?: CustomWork[];
  customer_kopeks: number | null;
  customer_price_mode?: CustomerPriceMode;
  payments: NamedAmount[];
  allocations: NamedAmount[];
  version: number;
};
export type AmountLine = { key: string; name: string; amount: string };

function namedAmounts(rows: AmountLine[]): NamedAmount[] | null {
  const result: NamedAmount[] = [];
  for (const row of rows) {
    const kopeks = hundredths(row.amount), name = row.name.trim();
    if (!name || kopeks === null) return null;
    result.push({ name, kopeks });
  }
  return result;
}

interface CustomOrderFields {
  vehicle: string;
  visitDate: string;
  services: string;
  status: CustomOrder['status'];
  customer: string;
  priceMode: CustomerPriceMode;
  separatePayments: AmountLine[];
  allocations: AmountLine[];
  rows: WorkDraft[];
}

function matchesAmounts(current: NamedAmount[] | null, saved: NamedAmount[]) {
  return current?.length === saved.length &&
    current.every(({ name, kopeks }, i) => name === saved[i].name && kopeks === saved[i].kopeks);
}

export function workPriceSummary(rows: WorkDraft[]) {
  let count = 0, missing = 0, sum = 0;
  let invalid = false;
  for (const row of rows) {
    if (row.kind !== 'work') continue;
    count++;
    const price = hundredths(row.price);
    if (price === null && row.price.trim()) invalid = true;
    if (price === null || !row.name.trim()) missing++;
    else sum += price;
  }
  const overflow = sum > 999_999_999_999;
  return { total: count > 0 && missing === 0 && !overflow ? sum : null, count, invalid, overflow };
}

export function customOrderDraft(fields: CustomOrderFields, roster: Staff[], saved: CustomOrder | null) {
  const { vehicle, visitDate, services, status, customer, priceMode, rows } = fields;
  const workPrices = workPriceSummary(rows);
  const price = priceMode === 'works' ? workPrices.total : hundredths(customer);
  const invalidPrice = priceMode === 'manual' && customer.trim() !== '' && price === null;
  const payments = namedAmounts(fields.separatePayments);
  const allocations = namedAmounts(fields.allocations);
  const works = asWorks(rows, roster);
  // Only work accruals carry a mechanic ID. The separate lines are free-form names.
  const accruals = works?.flatMap(work => work.payments) ?? [];
  const duplicate = payments?.some(payment => accruals.some(accrual => {
    const name = payment.name.toLowerCase();
    const current = roster.find(person => person.id === accrual.mechanic_id);
    return name === accrual.name.trim().toLowerCase() || name === current?.name.trim().toLowerCase();
  }));
  const balance = price !== null && payments && allocations && works && !duplicate
    ? price - [...payments, ...allocations, ...accruals].reduce((sum, row) => sum + row.kopeks, 0) : null;
  const order = { vehicle: vehicle.trim(), visit_date: visitDate, services, status,
    customer_price_mode: priceMode, customer_kopeks: price, payments, allocations, works };
  const dirty = !saved || order.vehicle !== saved.vehicle || visitDate !== saved.visit_date ||
    services !== saved.services || status !== saved.status || invalidPrice || price !== saved.customer_kopeks ||
    priceMode !== (saved.customer_price_mode ?? 'manual') || workPrices.invalid || workPrices.overflow ||
    !matchesAmounts(payments, saved.payments) || !matchesAmounts(allocations, saved.allocations) ||
    JSON.stringify(works) !== JSON.stringify(asWorks(asWorkDraft(saved.works ?? []), roster));
  return { order, balance, dirty, duplicate, invalidPrice, workPrices, invalidName: !works && rows.some(invalidWorkName) };
}

type OrderIssue = { section: 'details' | 'prices' | 'payroll'; message: string };

export function customOrderIssue(
  { order, invalidPrice, invalidName, duplicate, workPrices }: ReturnType<typeof customOrderDraft>,
  nextStatus: CustomOrder['status'],
): OrderIssue | null {
  if (invalidName) {
    return { section: 'details', message: 'Введите название работы. Подготовка и загрев добавляются автоматически.' };
  }
  if (workPrices.invalid) {
    return { section: 'details', message: 'Введите цену работы в BYN с точностью до копейки.' };
  }
  if (workPrices.overflow) {
    return { section: 'details', message: 'Сумма цен работ превышает 9 999 999 999,99 BYN.' };
  }
  if (duplicate) {
    return { section: 'payroll', message: 'Исполнитель указан и в начислениях, и в отдельных выплатах. Сверьте обе записи.' };
  }
  if (!order.works || (nextStatus === 'closed' && order.works.some(row => !row.payments.length))) {
    return { section: 'payroll', message: 'Укажите фактических исполнителей и начисления по работам. Если начисления нет, введите 0.' };
  }
  if (!order.vehicle || !order.visit_date) return { section: 'details', message: 'Укажите автомобиль и дату заказа.' };
  if (!order.payments) {
    return { section: 'payroll', message: 'Для каждой выплаты укажите исполнителя и сумму с точностью до копейки.' };
  }
  if (invalidPrice || !order.allocations) {
    return { section: 'prices', message: 'Проверьте сумму для клиента, названия и суммы расходов.' };
  }
  return null;
}
