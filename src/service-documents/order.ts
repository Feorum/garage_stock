import { actPrice, actTintName } from '../act-amounts.js';
import type { CustomOrder } from '../custom-order-model';
import type { Money, OwnerOrder } from '../owner-model';
import { readRpc } from '../workspace-rpc';
import { accessDenied } from '../workspace-resource';
import type { Client } from '../workspace-types';
import { customerPrice } from '../pay-model';
import { primaryTasks, taskName } from '../shift-model';
import { actVehicleName, findVehicleChoice, orderVehicleChoices } from '../vehicle-models';

export type DocumentKind = 'contract' | 'invoice' | 'workOrder';
export const documentLabels = { contract: 'Договор', invoice: 'Счёт-фактура', workOrder: 'Заказ-наряд' };
export interface Job { id: string; name: string; completed: boolean; kopeks: number | null; charge?: number | null }
export interface DocumentOrder {
  id: string; custom: boolean; version: number; closed: boolean;
  vehicle: string; brand: string; model: string; vin: string;
  jobs: Job[]; total: number | null; manual: boolean;
  customerId?: string;
  customerCharge?: number | null;
}

function vehicleFields(vehicle: string, group?: string) {
  const label = actVehicleName(vehicle, group);
  const match = findVehicleChoice(label, orderVehicleChoices);
  const brand = match?.brand ?? (label.includes(' ') ? label.split(' ')[0] : '');
  return { vehicle: label, brand, model: label.slice(brand.length).trim() };
}

function amount(value: number | null | undefined) {
  return value != null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Restrict what crosses into the document editor. Neither payout objects nor
// comments, manager data, shop costs or act/payment history are document fields.
export function standardOrder(order: OwnerOrder, prices: Money | null): DocumentOrder {
  const rows = new Map((prices?.tasks ?? prices?.items ?? []).map(row => [row.task_id, row]));
  const agreed = prices?.commercial?.agreed_total_kopeks ?? prices?.agreed_total_kopeks;
  const jobs = primaryTasks(order.tasks).filter(t => t.status !== 'cancelled').map(task => {
    const row = rows.get(task.id);
    return {
      id: task.id, completed: task.status === 'completed',
      name: task.work_code === 'W19' ? actTintName(task.work_name, task.options?.tint_percent) : taskName(task),
      kopeks: row ? amount(order.owner_creation ? row.effective_gross_kopeks : customerPrice(row)) : null,
      ...(order.owner_creation ? { charge: amount(row?.effective_tax_kopeks) } : {}),
    };
  });
  return { custom: false, id: order.id, version: order.version, closed: order.status === 'closed',
    ...vehicleFields(order.vehicle, order.vehicle_group_code), vin: order.vin ?? '',
    ...(order.owner_creation ? { customerId: order.owner_creation.customer_id, customerCharge: amount(prices?.effective_tax_kopeks) } : {}),
    jobs, total: amount(order.owner_creation ? prices?.effective_gross_kopeks : agreed ?? prices?.effective_total_kopeks),
    manual: agreed != null };
}

export function customOrder(order: CustomOrder): DocumentOrder {
  const closed = order.status === 'closed';
  const jobs = (order.works ?? []).filter(row => row.kind === 'work').map(row => ({
    id: row.id, name: row.name, kopeks: amount(row.price_kopeks), completed: closed,
  }));
  // Older manual orders may have only a total and private free text. Ask for
  // a customer-facing description instead of copying that text to a file.
  if (order.customer_price_mode !== 'works' && !jobs.length && (order.customer_kopeks != null || order.services?.trim())) {
    jobs.push({ id: order.id, name: '', kopeks: amount(order.customer_kopeks), completed: closed });
  }
  return { custom: true, id: order.id, version: order.version, closed, ...vehicleFields(order.vehicle), vin: '',
    jobs, total: amount(order.customer_kopeks), manual: order.customer_price_mode !== 'works' };
}

// A temporary failure must not mask a denial arriving from another read.
export async function checkedReads<T extends unknown[]>(requests: [...T]): Promise<{ [I in keyof T]: Awaited<T[I]> }> {
  const failures: unknown[] = [];
  const values = await Promise.all(requests.map(async request => {
    try { return await request; }
    catch (error) {
      // Revoke immediately even if a sibling request has stalled.
      if (accessDenied(error)) throw error;
      failures.push(error);
    }
  }));
  if (failures.length) throw failures[0];
  return values as { [I in keyof T]: Awaited<T[I]> };
}

export async function readVisit(client: Client, source: DocumentOrder, kind: DocumentKind) {
  const params = { p_order_id: source.id };
  if (source.custom) {
    const fresh = await readRpc<CustomOrder>(client, 'garage_custom_orders', params);
    return fresh?.id === source.id ? customOrder(fresh) : null;
  }
  const [orders, prices] = await checkedReads([
    readRpc<OwnerOrder[]>(client, 'garage_list_orders'),
    kind === 'contract' ? null : readRpc<Money>(client, 'garage_order_financials', params),
  ]);
  const fresh = orders.find(item => item.id === source.id && item.status !== 'cancelled');
  if (!fresh || fresh.owner_creation?.documents_enabled === false) return null;
  if (kind !== 'contract' && !prices) throw new Error('Empty order financials');
  return standardOrder(fresh, prices);
}

export async function orderStillCurrent(client: Client, source: DocumentOrder, kind: DocumentKind) {
  const fresh = await readVisit(client, source, kind);
  return !!fresh && fresh.customerId === source.customerId &&
    (kind === 'contract' || JSON.stringify(fresh) === JSON.stringify(source));
}

function pricedSum(jobs: Job[]) {
  return jobs.reduce<number | null>((total, job) =>
    total === null || job.kopeks === null ? null : amount(total + job.kopeks), jobs.length ? 0 : null);
}

export function orderPrice(order: DocumentOrder) {
  return order.total ?? (order.manual ? null : pricedSum(order.jobs));
}

export function customerQuote(order: DocumentOrder, kind: 'invoice' | 'workOrder', includePlanned = false) {
  const jobs = order.jobs.filter(job => job.completed || (kind === 'invoice' && includePlanned && !order.closed));
  const partial = jobs.length !== order.jobs.length;
  const sum = pricedSum(jobs);
  // A custom manual total can be explicitly unknown even when reference
  // work prices exist. They do not establish an agreement with the customer.
  const unagreed = order.manual && order.total === null;
  const target = unagreed ? null : partial ? sum : order.total ?? sum;
  // Only custom manual prices can legitimately differ from the line sum.
  // For a standard order never conceal a discrepancy in known allocations.
  const group = !partial && order.manual && order.total != null && jobs.length > 0 &&
    (sum === null || order.custom && order.total !== sum);
  const lines = group ? [{ name: jobs.map(job => job.name).join(', '), kopeks: order.total }] : jobs;
  return { partial, target, grouped: group, lines: lines.map(job => ({
    name: job.name, count: '1', price: unagreed || job.kopeks === null ? '' : actPrice(job.kopeks),
  })) };
}
