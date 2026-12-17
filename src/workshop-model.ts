import { dashboardMetricOrders, mondayOf, shiftDate, type DashboardOrder } from './dashboard-model';
import { newestFirst } from './order-calendar';
import type { OwnerOrder } from './owner-model';

export function inWorkshop(order: DashboardOrder) {
  return !order.archived && !order.inReview && order.status === 'published'
    && (order.returned || order.tone === 'active' || order.tone === 'completed');
}

/** Keep the live queue independent of the selected calendar day and of the sheet row order. */
export function workshopOverview(rows: DashboardOrder[], standard: OwnerOrder[], today: string) {
  const visits = dashboardMetricOrders(rows, 'visits');
  const working = visits.filter(inWorkshop).sort((a, b) => Number(!!b.returned) - Number(!!a.returned));
  const pending = visits.filter(row => !row.archived && !row.inReview && !inWorkshop(row));
  const week = mondayOf(today);
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = shiftDate(week, i);
    return { day, orders: visits.filter(row => row.date === day) };
  });
  const review = standard.filter(order => order.status === 'published' && order.vehicle_workflow?.state === 'review')
    .sort((a, b) => newestFirst(a.vehicle_workflow?.handed_at, b.vehicle_workflow?.handed_at));
  return {
    working, review, days, week,
    todayPlan: pending.filter(row => row.date === today),
    backlog: pending.filter(row => !row.date || row.date < today),
  };
}

export function workSummary(row: DashboardOrder) {
  const current = row.works.filter(task => task.status !== 'cancelled');
  const remaining = current.filter(task => task.status !== 'completed');
  return { done: current.length - remaining.length, total: current.length, remaining };
}
