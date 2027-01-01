import type { PrivatePricing, Payout } from './pay-model';
import type { GarageClient, Order, Task } from './shift-model';
import { isAlfortSource } from './alfort-source';
import { isWrappingOperation, participants, primaryTasks } from './shift-model';
import { WORKS, AVAILABLE_WORKS } from './catalogue.js';
import type { OwnerCreation } from './owner-order-create';

export interface OwnerOrder extends Order {
  owner_creation?: OwnerCreation;
  wrapping_needs_review?: boolean;
  vehicle_group_code: string;
  version: number;
  closed_at?: string | null;
  source_id?: string;
  source_name?: string;
  source_row_number?: number;
  manager_label?: string;
  owner_managed?: boolean;
  source_changed?: boolean;
}
export interface Staff {
  id: string;
  name: string;
}
export type Raw = Record<string, string | boolean | null>;
export interface OwnerIntake {
  source_key?: string | null;
  id: string;
  version: number;
  status: string;
  order_id?: string;
  source_id?: string;
  source_name?: string;
  row_numbers?: number[];
  source_missing?: boolean;
  original?: Raw;
  latest?: Raw;
  source_changed?: boolean;
  owner_managed?: boolean;
  observations?: { raw: Raw; row_number?: number }[];
  original_observations?: { raw: Raw; row_number?: number }[];
  last_noted_observations?: { raw: Raw; row_number?: number }[] | null;
  suggested_order?: Partial<OrderFields>;
  suggested_tasks?: Task[];
  issues?: string[];
}
export function intakeAlfortSource(intake?: OwnerIntake) {
  return [intake?.latest, intake?.original, intake?.observations?.[0]?.raw,
    intake?.original_observations?.[0]?.raw].find(isAlfortSource);
}
export interface OrderFields {
  vehicle: string;
  vin: string;
  colour: string;
  source: string;
  manager_label: string;
  vehicle_group_code: string;
  planned_date: string;
  due_date: string;
  priority: string;
  instructions: string;
}
export type Mode = 'new' | 'intake' | 'edit';
export interface EditorSeed {
  promptGift?: boolean;
  mode: Mode;
  order?: OwnerOrder;
  intake?: OwnerIntake;
}
export interface TaskPrice extends PrivatePricing {
  effective_gross_kopeks?: number | null;
  effective_tax_kopeks?: number | null;
  listed_kopeks?: number | null;
  task_id?: string;
  work_code?: string;
  status?: string;
  payout?: Payout | null;
}
export interface CommercialTerms {
  basis: 'catalogue' | 'agreed';
  agreed_total_kopeks: number | null;
  version: number;
  catalogue_total_kopeks: number | null;
  basis_total_kopeks: number | null;
  internal_total_kopeks: number | null;
}
export interface Money {
  effective_tax_kopeks?: number | null;
  effective_gross_kopeks?: number | null;
  agreed_total_kopeks?: number;
  commercial?: CommercialTerms;
  effective_total_kopeks?: number | null;
  items?: TaskPrice[];
  tasks?: TaskPrice[];
  status: string;
  net_amount?: number | null;
}
export type Mutate = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
export const hood = new Set(['W01', 'W03', 'W04']);
export function sameWorkOrHoodVariant(code: string, other: string | undefined) {
  return code === other || (hood.has(code) && hood.has(other || ''));
}
export const availableWorks = (group: string): string[] =>
  (AVAILABLE_WORKS as Record<string, string[]>)[group] || [];
export const workName = (code: string) => WORKS.find((w) => w.code === code)?.name || code;
export const statusText: Record<string, string> = {
  published: 'Открыт',
  closed: 'Закрыт',
  cancelled: 'Отменено',
  pending: 'Ожидает',
  in_progress: 'В работе',
  blocked: 'Приостановлено',
  completed: 'Выполнено',
};

// A historical order may have only a visit-wide mark. Keep that evidence
// without repeating the compatibility rows for newly tracked operations.
export function ownerServiceTasks(tasks: Task[]) {
  if (!tasks.some(task => task.stages)) return tasks;
  return tasks.filter(task => {
    if (!isWrappingOperation(task.work_code)) return true;
    const stage = task.work_code === 'OPS_PREP' ? 'prep' : 'heat';
    return task.status === 'completed' && !tasks.some(t => t.stages?.[stage].participants.length);
  });
}

export function orderPhase(order: OwnerOrder) {
  if (order.status === 'closed') return { label: 'Закрыт', tone: 'closed' };
  if (order.status === 'cancelled') return { label: 'Отменён', tone: 'closed' };
  const tasks = order.tasks.filter(task => task.status !== 'cancelled');
  const services = primaryTasks(tasks);
  if (services.length && services.every(task => task.status === 'completed')) {
    return { label: 'Выполнен', tone: 'completed' };
  }
  const active = order.vehicle_workflow?.state === 'active' || order.vehicle_workflow?.state === 'review'
    || tasks.some(task => ['in_progress', 'blocked', 'completed'].includes(task.status)
      || participants(task).some(person => person.status !== 'assigned'));
  return active ? { label: 'В работе', tone: 'active' } : { label: 'Запланирован', tone: 'pending' };
}

export const orderAuthor = (order: OwnerOrder) => order.source === 'manager' ? 'Менеджер' : 'Вы';
export const isArchived = (order: OwnerOrder) => order.status === 'closed' || order.status === 'cancelled';
export async function read<T>(
  client: GarageClient,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await client.rpc(name, args);
  if (result.error) throw result.error;
  return result.data as T;
}
export const isConflict = (error: unknown) => (error as { code?: string })?.code === '40001';
export function errorText(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (isConflict(error)) return 'Данные изменились. Проверьте актуальную версию.';
  if (code === '42501') return 'Недостаточно прав для этого действия.';
  if (code === 'P0001' || code === '23514' || code === '22P02')
    return 'Проверьте состав работ, команду и введённые данные.';
  return 'Не удалось подтвердить изменение. Проверьте подключение и повторите попытку.';
}
