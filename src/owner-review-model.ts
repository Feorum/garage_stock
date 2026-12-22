import type { Money, OwnerOrder } from './owner-model';
import { usesSeparateStageBudget, type Payroll } from './order-payroll-model';
import { isTerminal, isWrappingOperation } from './shift-model';

export interface ReviewRate {
  task_id: string;
  net_kopeks: number | null;
  effective_kopeks: number | null;
}

export function hasOpenMechanicComments(order: OwnerOrder) {
  return order.status === 'published' && order.vehicle_workflow?.state !== 'review' && Boolean(order.mechanic_comments?.length);
}

export function needsReview(order: OwnerOrder) {
  return order.status === 'published' && (order.vehicle_workflow?.state === 'review' || hasOpenMechanicComments(order));
}

export function canVerify(order: OwnerOrder) {
  const flow = order.vehicle_workflow;
  if (order.status !== 'published') return false;
  if (flow) return flow.can_close && flow.completed_count > 0 && flow.unfinished_count === 0;
  return order.tasks.some(t => t.status === 'completed') && order.tasks.every(isTerminal);
}

export function readyForClosure(order: OwnerOrder) {
  return order.vehicle_workflow?.state === 'review' && canVerify(order);
}

export interface ReviewSnapshot {
  order_id: string;
  order_version: number;
  token: string;
  financials: Money;
  payroll: Payroll;
  requires_acknowledgement: boolean;
}

export type ReviewProblem = 'error' | 'changed';

export function reviewProblem(order: OwnerOrder, snapshot: ReviewSnapshot): ReviewProblem | null {
  if (snapshot?.order_id !== order.id || !snapshot.token || typeof snapshot.requires_acknowledgement !== 'boolean') {
    return 'error';
  }
  if (snapshot.order_version !== order.version) return 'changed';
  return validAmounts(snapshot, order) ? null : 'error';
}

function validAmounts(snapshot: ReviewSnapshot, order: OwnerOrder) {
  // A reported null can be acknowledged. An omitted work or amount cannot.
  const amount = (value: unknown) => value === null ? snapshot.requires_acknowledgement : Number.isSafeInteger(value);
  const { financials, payroll } = snapshot;
  if (!financials || !amount(financials.effective_total_kopeks) || !Array.isArray(financials.tasks)
      || typeof payroll?.applicable !== 'boolean') return false;
  const prices = new Map(financials.tasks.map(t => [t.task_id, t.effective_kopeks]));
  if (!order.tasks.every(t => t.status === 'cancelled' || isWrappingOperation(t.work_code) || amount(prices.get(t.id)))) return false;
  if (!payroll.applicable) return true;
  if (usesSeparateStageBudget(payroll) && (
    !Array.isArray(payroll.prep_ids) || !Array.isArray(payroll.heat_ids) ||
    !amount(payroll.direct_kopeks) || !amount(payroll.rounding_kopeks) || !amount(payroll.cap_kopeks)
  )) return false;
  return Array.isArray(payroll.people) && payroll.people.every(p => amount(p.kopeks))
    && amount(payroll.total_kopeks) && amount(payroll.reserve_kopeks) && amount(payroll.additional_kopeks);
}

export function closingPayrollAmounts(payroll: Payroll) {
  // The review token covers server amounts. Do not recalculate the editor's open-order projection here.
  const fundKopeks = payroll.reserve_kopeks == null || payroll.additional_kopeks == null
    ? null : payroll.reserve_kopeks + payroll.additional_kopeks;
  const stageKopeks = payroll.total_kopeks == null || payroll.direct_kopeks == null || payroll.rounding_kopeks == null
    ? null : payroll.total_kopeks - payroll.direct_kopeks - payroll.rounding_kopeks;
  return { fundKopeks, stageKopeks };
}

export function missingReviewPrices(order: OwnerOrder, rates?: ReviewRate[]) {
  const absent = new Set(rates?.filter(rate => rate.effective_kopeks === null).map(rate => rate.task_id));
  return order.tasks.filter(task => task.status === 'completed' && !isWrappingOperation(task.work_code) && absent.has(task.id));
}
