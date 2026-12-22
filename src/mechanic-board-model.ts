import {
  finishedAt, hasPersonalMark, isTerminal, isWrappingOperation, lastPersonalMark, legacyStageParticipants, mine, ownStage, participants,
  primaryTasks, taskName, wrappingStages, type Order, type Task, type VehicleWorkflow, type WrappingStage,
} from './shift-model';
import { newestFirst } from './order-calendar';
import type { Profile } from './workspace-types';

export interface BoardTask extends Task {
  can_check_work?: boolean;
  can_uncheck_work?: boolean;
}
export interface BoardOrder extends Order {
  alfort_sheet_history?: boolean;
  tasks: BoardTask[];
  vehicle_workflow?: VehicleWorkflow & { can_submit?: boolean; has_unfinished_work?: boolean };
}

export type Change = {
  orderId: string;
  requestId: string;
} & (
  | { action: 'check'; taskId: string }
  | { action: 'uncheck'; taskId: string; version: number }
  | { action: 'submit'; taskId?: never; version: number; note: string }
  | { action: 'stage'; taskId?: string; stage: WrappingStage; checked: boolean }
  | { action: 'comment'; taskId?: never; note: string }
);
export function changeKey(change: Change) {
  if (change.action === 'stage') return 'stage/' + change.orderId;
  if (change.action === 'comment') return 'comment/' + change.orderId;
  return change.taskId || change.orderId;
}

export interface ChangeState {
  change: Change;
  status: 'pending' | 'unknown' | 'rejected';
  message?: string;
}

export function isWorkOpen(order: BoardOrder) {
  const state = order.vehicle_workflow?.state;
  return order.status === 'published' && (!state || state === 'available' || state === 'active');
}

type Mechanic = Pick<Profile, 'id' | 'name' | 'color'>;

function projectPendingWork(task: BoardTask, change: ChangeState | undefined, mechanic: Mechanic): BoardTask {
  if (change?.status !== 'pending' || !['check', 'uncheck'].includes(change.change.action)) return task;
  const previous = participants(task);
  const own = previous.find(member => member.mechanic_id === mechanic.id);
  if (change.change.action === 'check') {
    if (task.status === 'cancelled' || !task.can_check_work || own?.status === 'confirmed') return task;
    return {
      ...task, status: 'completed', my_status: 'confirmed', can_uncheck_work: true,
      participants: [...previous.filter(member => member.mechanic_id !== mechanic.id),
        { ...own, mechanic_id: mechanic.id, name: own?.name || mechanic.name, color: own?.color ?? mechanic.color,
          status: 'confirmed' }],
    };
  }
  if (!task.can_uncheck_work) return task;
  const others = previous.filter(member => member.mechanic_id !== mechanic.id);
  return {
    ...task, status: others.some(member => member.status === 'confirmed') ? task.status : 'pending',
    my_status: null, can_check_work: true, participants: others,
  };
}

function workProgress(order: BoardOrder, tasks: BoardTask[], pending: boolean) {
  const completed = tasks.filter(task => task.status === 'completed').length;
  const unfinished = tasks.filter(task => !isTerminal(task)).length;
  // A private order may contain work this mechanic cannot see. Keep its server warning even during a check.
  const serverReportsWork = order.vehicle_workflow?.has_unfinished_work === true && (!pending || order.source === 'owner');
  return { completed, total: completed + unfinished, partial: unfinished > 0 || serverReportsWork };
}

export function boardWork(order: BoardOrder, mechanic: Mechanic, changes: Record<string, ChangeState>, history: boolean) {
  const workChanges = Object.values(changes).filter(({ change }) =>
    change.orderId === order.id && (change.action === 'check' || change.action === 'uncheck'));
  const taskPending = workChanges.some(change => change.status === 'pending');
  const taskUnknown = workChanges.some(change => change.status === 'unknown');
  const editable = !history && isWorkOpen(order);
  let tasks = primaryTasks(order.tasks);
  if (history) {
    tasks = [...tasks].sort((a, b) => newestFirst(
      a.completed_at || finishedAt(a, mechanic.id), b.completed_at || finishedAt(b, mechanic.id),
    ));
  } else if (editable && taskPending) {
    tasks = tasks.map(task => projectPendingWork(task, changes[task.id], mechanic));
  }
  const compatibility = order.tasks.filter(task => isWrappingOperation(task.work_code));
  const ownConfirmation = hasPersonalMark({ ...order, tasks: [...tasks, ...compatibility] }, mechanic.id);
  const canSubmit = editable && (taskPending ? ownConfirmation : !!order.vehicle_workflow?.can_submit);
  return { tasks, taskPending, taskUnknown, ownConfirmation, canSubmit, ...workProgress(order, tasks, taskPending) };
}

// A saved check changes the version. Advance the draft only if the work the mechanic reviewed still matches.
export function handoffChecklist(tasks: readonly BoardTask[], partial: boolean) {
  return JSON.stringify([partial, tasks.map(task => [task.id, taskName(task), task.status,
    participants(task).filter(member => member.status === 'confirmed').map(member => member.mechanic_id).sort(),
    ...wrappingStages.map(stage => task.stages?.[stage].participants.map(member => member.mechanic_id).sort() || [])])]);
}

export function matchesSavedHandoff(order: BoardOrder, checklist: string) {
  if (!isWorkOpen(order) || !order.vehicle_workflow?.can_submit) return false;
  const tasks = primaryTasks(order.tasks);
  const { partial } = workProgress(order, tasks, false);
  return handoffChecklist(tasks, partial) === checklist;
}

export function activeVisits(orders: BoardOrder[], mechanic: string) {
  // A migrated payroll allocation without a check time is still needed for
  // settlement, but it does not put a car in this mechanic's active strip.
  return orders.filter(order => isWorkOpen(order) && (
    primaryTasks(order.tasks).some(task => task.status !== 'cancelled' &&
      (mine(task, mechanic) === 'confirmed' || wrappingStages.some(stage => ownStage(task, stage, mechanic)?.confirmed_at))) ||
    wrappingStages.some(stage => legacyStageParticipants(order, stage).some(person => person.mechanic_id === mechanic))
  ))
    .sort((a, b) => newestFirst(lastPersonalMark(a, mechanic), lastPersonalMark(b, mechanic)));
}

export function stageControl(tasks: BoardTask[], stage: WrappingStage, mechanic: string) {
  const eligible = tasks.filter(task => task.status !== 'cancelled' && task.stages);
  const marked = eligible.filter(task => ownStage(task, stage, mechanic));
  const checked = marked.length === 0 ? false : marked.length === eligible.length ? true : 'mixed';
  const allowed = checked === true
    ? marked.some(task => task.stages?.[stage].can_uncheck_work)
    : eligible.some(task => !ownStage(task, stage, mechanic) && task.stages?.[stage].can_check_work);
  return { checked, allowed, intent: checked !== true } as const;
}
