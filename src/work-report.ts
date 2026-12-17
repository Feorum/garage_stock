import { newestFirst } from './order-calendar';
import { isTerminal, type Order, type Participant, type Task } from './shift-model';
import { workshopDay } from './workspace-types';

interface Filters { start: string; end: string; worker: string }
interface CompletedWork { order: Order; task: Task; people: Participant[]; completedAt: string }

function contributors(task: Task): Participant[] {
  if (task.participants?.length) return task.participants;
  // Older activity rows can have only the recorded worker, even with an empty participants list.
  return task.working_mechanic_id
    ? [{ mechanic_id: task.working_mechanic_id, name: task.working_name || 'Механик', status: 'confirmed' }]
    : [];
}

export function workReport(orders: Order[], { start, end, worker }: Filters) {
  const valid = !start || !end || start <= end;
  const staff = new Map<string, string>();
  const results: CompletedWork[] = [];
  let unfinished = 0;
  let blocked = 0;

  for (const order of orders) {
    for (const task of order.tasks) {
      const people = contributors(task);
      for (const person of people) staff.set(person.mechanic_id, person.name);
      if (worker && !people.some(person => person.mechanic_id === worker)) continue;

      // The period applies to completed work. Open work is the current queue for this mechanic.
      if (order.status === 'published' && !isTerminal(task)) {
        unfinished++;
        if (task.status === 'blocked' || people.some(person => person.status === 'blocked')) blocked++;
      }
      if (!valid || task.status !== 'completed' || !task.completed_at) continue;
      const day = workshopDay(task.completed_at);
      if (!day || (start && day < start) || (end && day > end)) continue;
      results.push({ order, task, people, completedAt: task.completed_at });
    }
  }

  results.sort((a, b) => newestFirst(a.completedAt, b.completedAt));
  const counts = new Map<string, number>();
  for (const { people } of results) {
    for (const person of people) counts.set(person.mechanic_id, (counts.get(person.mechanic_id) ?? 0) + 1);
  }
  return { staff, valid, results, counts, unfinished, blocked };
}
