import { finishedAt, isTerminal, participants, taskName, type Order, type Task, type VehicleWorkflow } from './shift-model';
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
);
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
  if (change?.status !== 'pending' || !change.change.taskId) return task;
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
  const workChanges = Object.values(changes).filter(({ change }) => change.orderId === order.id && change.taskId);
  const taskPending = workChanges.some(change => change.status === 'pending');
  const taskUnknown = workChanges.some(change => change.status === 'unknown');
  const editable = !history && isWorkOpen(order);
  let tasks = order.tasks;
  if (history) {
    tasks = [...tasks].sort((a, b) => newestFirst(
      a.completed_at || finishedAt(a, mechanic.id), b.completed_at || finishedAt(b, mechanic.id),
    ));
  } else if (editable && taskPending) {
    tasks = tasks.map(task => projectPendingWork(task, changes[task.id], mechanic));
  }
  const ownConfirmation = tasks.some(task => task.status !== 'cancelled' && participants(task).some(person =>
    person.status === 'confirmed' && person.mechanic_id === mechanic.id));
  const canSubmit = editable && (taskPending ? ownConfirmation : !!order.vehicle_workflow?.can_submit);
  return { tasks, taskPending, taskUnknown, ownConfirmation, canSubmit, ...workProgress(order, tasks, taskPending) };
}

// A saved check changes the version. Advance the draft only if the work the mechanic reviewed still matches.
export function handoffChecklist(tasks: readonly BoardTask[], partial: boolean) {
  return JSON.stringify([partial, tasks.map(task => [task.id, taskName(task), task.status,
    participants(task).filter(member => member.status === 'confirmed').map(member => member.mechanic_id).sort()])]);
}

export function matchesSavedHandoff(order: BoardOrder, checklist: string) {
  if (!isWorkOpen(order) || !order.vehicle_workflow?.can_submit) return false;
  const { partial } = workProgress(order, order.tasks, false);
  return handoffChecklist(order.tasks, partial) === checklist;
}
