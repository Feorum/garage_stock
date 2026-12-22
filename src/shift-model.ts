import { sourceText, type AlfortSource } from './alfort-source';
import { workshopDay } from './workspace-types';
import { compareOrderDays, newestFirst, orderDay, workshopOrderDay } from './order-calendar';

export type ParticipantStatus = 'assigned' | 'working' | 'blocked' | 'confirmed';
export interface Participant {
  mechanic_id: string;
  name: string;
  color?: string | null;
  status: ParticipantStatus;
  confirmed_at?: string;
  confirmation_origin?: 'mechanic' | 'historical' | 'owner_recorded';
  blocker_reason?: string;
}
export interface TaskNote {
  id: string;
  mechanic_id: string;
  name: string;
  note: string;
  created_at: string;
  action: string;
}
export const wrappingStages = ['prep', 'heat'] as const;
export type WrappingStage = typeof wrappingStages[number];
export const stageLabel: Record<WrappingStage, string> = { prep: 'Подготовка', heat: 'Загрев' };
export interface StageState {
  participants: Participant[];
  can_check_work: boolean;
  can_uncheck_work: boolean;
}
export interface MechanicComment {
  id: string;
  author: string;
  created_at: string;
  note: string;
}
export interface Task {
  id: string;
  work_name: string;
  work_code?: string;
  options?: { tint_percent?: number };
  status: string;
  version: number;
  instructions?: string;
  blocker_reason?: string;
  completed_at?: string;
  assigned_to?: string;
  assigned_name?: string;
  working_mechanic_id?: string;
  working_name?: string;
  participants?: Participant[];
  stages?: Record<WrappingStage, StageState>;
  my_status?: ParticipantStatus | null;
  can_see_notes?: boolean;
  roster_locked?: boolean;
  notes?: TaskNote[];
}
export type VehicleState = 'available' | 'active' | 'review' | 'closed' | 'cancelled';
export type HandoffTask = Pick<Task, 'id' | 'work_name' | 'work_code' | 'options' | 'status'>;
export interface VehicleWorkflow {
  state: VehicleState;
  origin?: 'explicit' | 'existing_work' | null;
  holder_id?: string | null;
  holder_name?: string | null;
  taken_at?: string | null;
  handed_at?: string | null;
  handed_by?: string | null;
  handoff_note?: string | null;
  returned_at?: string | null;
  return_note?: string | null;
  completed_count: number;
  unfinished_count: number;
  can_take: boolean;
  can_handoff: boolean;
  can_return: boolean;
  can_close: boolean;
  handoff_tasks?: HandoffTask[];
}
export interface Order {
  version: number;
  vehicle_workflow?: VehicleWorkflow;
  id: string;
  vehicle: string;
  source: string;
  status: string;
  priority: string;
  planned_date?: string;
  due_date?: string;
  colour?: string;
  vin?: string;
  vehicle_group_name?: string;
  instructions?: string;
  instructions_from_manager?: boolean;
  manager_comment?: string;
  manager_comment_updated_at?: string;
  mechanic_comments?: MechanicComment[];
  related_visit_ids?: string[];
  alfort_source?: AlfortSource;
  alfort_source_ambiguous?: boolean;
  source_missing?: boolean;
  tasks: Task[];
}
export interface GarageClient {
  rpc(name: string, params?: Record<string, unknown>): PromiseLike<{data: unknown; error?: { code?: string; message?: string } | null}>;
}
export const participantLabel: Record<ParticipantStatus, string> = {
  assigned: 'Назначено', working: 'В работе', blocked: 'Приостановлено', confirmed: 'Подтверждено'
};
export const taskLabel: Record<string, string> = {
  pending: 'Ожидает начала', in_progress: 'В работе', blocked: 'Приостановлено', completed: 'Выполнено', cancelled: 'Отменено'
};
export function isWrappingOperation(code: string | undefined) {
  return code === 'OPS_PREP' || code === 'OPS_HEAT';
}

export function primaryTasks<T extends Task>(tasks: T[]) {
  return tasks.filter(task => !isWrappingOperation(task.work_code));
}
export function ownStage(task: Task, stage: WrappingStage, mechanic: string) {
  return task.stages?.[stage].participants.find(member => member.mechanic_id === mechanic);
}
export function confirmedBy(task: Task, mechanic: string) {
  return task.status !== 'cancelled' &&
    (mine(task, mechanic) === 'confirmed' || wrappingStages.some(stage => ownStage(task, stage, mechanic)));
}

export function taskName(task: Pick<Task, 'work_name' | 'work_code' | 'options'>) {
  const tint = task.work_code === 'W19' && task.options?.tint_percent;
  return tint ? `${task.work_name} · ${tint}%` : task.work_name;
}
export function wasReturned(order: Order) {
  const flow = order.vehicle_workflow;
  if (order.status !== 'published' || (flow && flow.state !== 'available' && flow.state !== 'active')) return false;
  return flow?.returned_at ? newestFirst(flow.returned_at, flow.handed_at) < 0 : Boolean(flow?.return_note);
}

export function isTerminal(task: Task) { return task.status === 'completed' || task.status === 'cancelled'; }

// During an additive rollout an older reader can still return the single-mechanic fields.
export function participants(task: Task): Participant[] {
  if (Array.isArray(task.participants)) return task.participants;
  const mechanic_id = task.working_mechanic_id || task.assigned_to;
  if (!mechanic_id) return [];
  const statuses: Record<string, ParticipantStatus> = { pending: 'assigned', in_progress: 'working', blocked: 'blocked', completed: 'confirmed' };
  const status = statuses[task.status];
  return status ? [{ mechanic_id, name: task.working_name || task.assigned_name || 'Механик', status, confirmed_at: task.completed_at }] : [];
}
export function mine(task: Task, id: string) {
  if (task.my_status !== undefined) return task.my_status;
  return participants(task).find(member => member.mechanic_id === id)?.status ?? null;
}
const localTimestamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export function today() { return workshopDay(); }
export function dayLabel(date?: string) {
  if (!date) return '';
  const parts = date.split('-');
  return parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : date;
}
export function instantLabel(value?: string) {
  if (!value) return '';
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? '' : localTimestamp.format(instant);
}
export function sortVisits<T extends Order>(orders: T[]) {
  return orders.map(order => ({ order, day: orderDay(order) })).sort((a, b) =>
    compareOrderDays(a.day, b.day) ||
    a.order.id.localeCompare(b.order.id)).map(({ order }) => order);
}
export function matchingWork(order: Order, query: string) {
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  if (!needle) return [];
  const tasks = primaryTasks(order.tasks).flatMap(task => {
    const name = taskName(task);
    const stages = wrappingStages.filter(stage => task.stages?.[stage].participants.length &&
      stageLabel[stage].toLocaleLowerCase('ru-RU').includes(needle));
    if (name.toLocaleLowerCase('ru-RU').includes(needle)) return [name];
    return stages.map(stage => name + ' · ' + stageLabel[stage]);
  });
  const historical = order.tasks.length ? [] : [
    sourceText(order.alfort_source?.wrapping), sourceText(order.alfort_source?.tint),
  ].filter(work => work.toLocaleLowerCase('ru-RU').includes(needle));
  return [...new Set([...tasks, ...historical])];
}

export function matchesVisit(order: Order, query: string) {
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  if (!needle) return true;
  if (/^\d{4}$/.test(needle)) return !!order.vin?.endsWith(needle);
  return [order.vehicle, order.vin].some(value => value?.toLocaleLowerCase('ru-RU').includes(needle)) ||
    matchingWork(order, query).length > 0;
}
export function finishedAt(task: Task, id: string) {
  return participants(task).find(person => person.mechanic_id === id)?.confirmed_at || task.completed_at || '';
}

export function legacyStageParticipants(order: Order, stage: WrappingStage) {
  const hasDetails = order.tasks.some(task => task.stages?.[stage].participants.length);
  const closed = order.status !== 'published' || order.vehicle_workflow?.state === 'review';
  if (hasDetails || (!closed && order.tasks.some(task => task.stages))) return [];
  const code = stage === 'prep' ? 'OPS_PREP' : 'OPS_HEAT';
  return order.tasks.filter(task => task.work_code === code && task.status !== 'cancelled')
    .flatMap(task => participants(task).filter(person => person.status === 'confirmed'));
}

export function hasPersonalMark(order: Order, id: string) {
  return primaryTasks(order.tasks).some(task => confirmedBy(task, id)) ||
    wrappingStages.some(stage => legacyStageParticipants(order, stage).some(person => person.mechanic_id === id));
}

export function hasMechanicHistory(order: Order, id: string) {
  const flow = order.vehicle_workflow;
  return hasPersonalMark(order, id) || flow?.handed_by === id ||
    (!!flow?.handed_at && !flow.handed_by && flow.holder_id === id);
}

export function taskParticipationAt(task: Task, id: string) {
  const times = wrappingStages.map(stage => ownStage(task, stage, id)?.confirmed_at);
  if (mine(task, id) === 'confirmed') {
    // The task's overall completion may have been recorded by a colleague.
    const own = participants(task).find(member => member.mechanic_id === id);
    times.push(own?.confirmed_at ?? (task.participants ? undefined : task.completed_at));
  }
  return times.sort(newestFirst)[0];
}

export function lastPersonalMark(order: Order, id: string) {
  const marks = primaryTasks(order.tasks).filter(task => confirmedBy(task, id)).map(task => taskParticipationAt(task, id));
  const legacyMarks = wrappingStages.flatMap(stage => legacyStageParticipants(order, stage)
    .filter(person => person.mechanic_id === id).map(person => person.confirmed_at));
  return [...marks, ...legacyMarks].sort(newestFirst)[0];
}

export function historyOrderDate(order: Order, id: string) {
  const flow = order.vehicle_workflow;
  const handoff = flow?.handed_by === id || (!flow?.handed_by && flow?.holder_id === id) ? flow?.handed_at : undefined;
  const mark = lastPersonalMark(order, id);
  const handed = !!handoff && newestFirst(handoff, mark) <= 0;
  const latest = handed ? handoff : mark;
  const actualDay = workshopOrderDay(latest);
  return { day: actualDay || orderDay(order), timestamp: actualDay ? latest : undefined, handed };
}

export function sortHistoryVisits<T extends Order>(orders: T[], mechanic: string, include: (order: T, id: string) => boolean = hasMechanicHistory) {
  return orders.filter(order => include(order, mechanic))
    .map(order => ({ order, ...historyOrderDate(order, mechanic) }))
    .sort((a, b) => b.day.localeCompare(a.day) || newestFirst(a.timestamp, b.timestamp) || a.order.id.localeCompare(b.order.id))
    .map(({ order }) => order);
}
