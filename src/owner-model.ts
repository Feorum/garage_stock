import type { PrivatePricing, Payout } from './pay-model';
import type { GarageClient, Order, Task } from './shift-model';
import { isAlfortSource } from './alfort-source';
import { isWrappingOperation, participants } from './shift-model';
import { WORKS, AVAILABLE_WORKS } from './catalogue.js';
import { compareOrderDays, orderDay } from './order-calendar';

export interface OwnerOrder extends Order {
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
export interface Choice {
  id?: string;
  work_code: string;
  options: { tint_percent?: number };
  assigned_to: string | null;
  mechanic_ids: string[];
  instructions: string;
}
export interface Draft {
  fields: OrderFields;
  choices: Choice[];
}
export type Mode = 'new' | 'intake' | 'edit';
export interface EditorSeed {
  promptGift?: boolean;
  mode: Mode;
  order?: OwnerOrder;
  intake?: OwnerIntake;
}
export interface TaskPrice extends PrivatePricing {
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
  agreed_total_kopeks?: number;
  commercial?: CommercialTerms;
  effective_total_kopeks?: number | null;
  items?: TaskPrice[];
  tasks?: TaskPrice[];
  status: string;
  net_amount?: number | null;
}
export type Mutate = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
export const protectedTask = (t: Task) =>
  ['in_progress', 'blocked', 'completed'].includes(t.status) || Boolean(t.working_mechanic_id);
export const hood = new Set(['W01', 'W03', 'W04']);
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

export function orderPhase(order: OwnerOrder) {
  if (order.status === 'closed') return { label: 'Закрыт', tone: 'closed' };
  if (order.status === 'cancelled') return { label: 'Отменён', tone: 'closed' };
  const tasks = order.tasks.filter(task => task.status !== 'cancelled');
  if (tasks.length && tasks.every(task => task.status === 'completed')) {
    return { label: 'Выполнен', tone: 'completed' };
  }
  const active = order.vehicle_workflow?.state === 'active' || order.vehicle_workflow?.state === 'review'
    || tasks.some(task => ['in_progress', 'blocked', 'completed'].includes(task.status)
      || participants(task).some(person => person.status !== 'assigned'));
  return active ? { label: 'В работе', tone: 'active' } : { label: 'Запланирован', tone: 'pending' };
}

export const orderAuthor = (order: OwnerOrder) => order.source === 'manager' ? 'Менеджер' : 'Вы';
export const isArchived = (order: OwnerOrder) => order.status === 'closed' || order.status === 'cancelled';
export const fieldLabel: Record<keyof OrderFields, string> = {
  vehicle: 'Автомобиль',
  vin: 'VIN',
  colour: 'Цвет',
  source: 'Источник заказа',
  manager_label: 'Менеджер',
  vehicle_group_code: 'Группа автомобилей',
  planned_date: 'Плановая дата',
  due_date: 'Срок выполнения',
  priority: 'Приоритет',
  instructions: 'Указания',
};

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
export function initialDraft({ mode, order, intake }: EditorSeed): Draft {
  const seed =
    order ||
    (mode === 'intake'
      ? { ...(intake?.latest || intake?.original || {}), ...intake?.suggested_order, source: 'manager' }
      : {});
  const fields: OrderFields = {
    vehicle: '',
    vin: '',
    colour: '',
    source: 'owner',
    manager_label: '',
    vehicle_group_code: '',
    planned_date: '',
    due_date: '',
    priority: 'normal',
    instructions: '',
  };
  for (const key of Object.keys(fields) as (keyof OrderFields)[]) {
    const value = (seed as Record<string, unknown>)[key];
    if (typeof value === 'string') fields[key] = value;
  }
  const tasks = order?.tasks || intake?.suggested_tasks || [];
  return {
    fields,
    choices: tasks
      .filter((t) => t.status !== 'cancelled' && t.work_code && !isWrappingOperation(t.work_code))
      .map((t) => ({
        ...(mode === 'edit' ? { id: t.id } : {}),
        work_code: t.work_code!,
        options: t.options || {},
        assigned_to: t.assigned_to || null,
        mechanic_ids: fields.source === 'owner' ? participants(t).map((m) => m.mechanic_id) : [],
        instructions: t.instructions || '',
      })),
  };
}
export function quoteTasks(choices: Choice[]) {
  return choices.map(({ mechanic_ids: _team, ...task }) => task);
}
export function listEntries(orders: OwnerOrder[], intakes: OwnerIntake[], query: string, filter: string) {
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  const matches = (values: unknown[]) =>
    values.some((v) =>
      String(v || '')
        .toLocaleLowerCase('ru-RU')
        .includes(needle),
    );
  const rows: {
    id: string;
    source: string;
    label: string;
    row: number;
    day: string;
    order?: OwnerOrder;
    intake?: OwnerIntake;
  }[] = [];
  for (const order of orders) {
    if (
      filter === 'review' ||
      (filter === 'handoff' && order.vehicle_workflow?.state !== 'review') ||
      (filter === 'open' && order.status !== 'published') ||
      (filter === 'closed' && !isArchived(order))
    )
      continue;
    if (
      !matches([order.vehicle, order.vin, order.order_number, order.manager_label, order.vehicle_group_name])
    )
      continue;
    rows.push({
      id: order.id,
      source: order.source_id || '',
      label: order.source_name || 'Другие заказы',
      row: order.source_row_number || 0,
      day: orderDay(order),
      order,
    });
  }
  for (const intake of intakes) {
    if (intake.order_id || intake.status !== 'pending' || ['closed', 'handoff'].includes(filter)) continue;
    const raw = intake.latest || intake.original || {};
    if (!matches([raw.vehicle, raw.vin, raw.manager_label, intake.source_name])) continue;
    rows.push({
      id: intake.id,
      source: intake.source_id || '',
      label: intake.source_name || 'Заявки менеджеров',
      row: intake.row_numbers?.length ? Math.min(...intake.row_numbers) : 0,
      day: orderDay(intake.suggested_order || {}),
      intake,
    });
  }
  return rows.sort(
    (a, b) =>
      compareOrderDays(a.day, b.day) || Number(!a.source) - Number(!b.source) ||
      a.label.localeCompare(b.label, 'ru') ||
      a.source.localeCompare(b.source) ||
      (a.row || Infinity) - (b.row || Infinity) || a.id.localeCompare(b.id),
  );
}
