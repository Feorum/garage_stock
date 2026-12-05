import { instantLabel, taskName, type HandoffTask } from './shift-model';
import { statusText, type OwnerOrder } from './owner-model';

function SnapshotList({ title, tasks }: { title: string; tasks: HandoffTask[] }) {
  return (
    <div>
      <h4>{title}</h4>
      {tasks.length ? (
        <ul>
          {tasks.map((t) => (
            <li key={t.id}>
              {taskName(t)} · {statusText[t.status] || t.status}
            </li>
          ))}
        </ul>
      ) : (
        <p>Нет работ</p>
      )}
    </div>
  );
}

export function OwnerHandoff({ order }: { order: OwnerOrder }) {
  const workflow = order.vehicle_workflow;
  if (!workflow) return null;
  const snapshot = workflow.handoff_tasks || [];
  const caption = {
    available: 'Ожидает механика',
    active: 'Автомобиль в работе',
    review: 'Передан владельцу',
    closed: 'Заказ закрыт',
    cancelled: 'Заказ отменён',
  }[workflow.state];
  return (
    <section class="owner-handoff" aria-label="Передача автомобиля">
      <h3>{caption}</h3>
      {(workflow.holder_name || workflow.taken_at) && (
        <p>
          {[workflow.holder_name, workflow.taken_at && 'Принято в работу ' + instantLabel(workflow.taken_at)]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {workflow.handed_at && <p>Передача · {instantLabel(workflow.handed_at)}</p>}
      {workflow.handoff_note && (
        <div class="handoff-note">
          <strong>От механика</strong>
          <p>{workflow.handoff_note}</p>
        </div>
      )}
      {workflow.returned_at && <p>Последний возврат · {instantLabel(workflow.returned_at)}</p>}
      {workflow.return_note && <p class="handoff-note">Механику при возврате · {workflow.return_note}</p>}
      {snapshot.length > 0 && (
        <details class="order-handoff-history">
          <summary>Состав работ при передаче</summary>
          <div class="handoff-snapshot">
          <SnapshotList
            title="Выполнено при передаче"
            tasks={snapshot.filter((t) => t.status === 'completed')}
          />
          <SnapshotList
            title="Осталось при передаче"
            tasks={snapshot.filter((t) => !['completed', 'cancelled'].includes(t.status))}
          />
          {snapshot.some((t) => t.status === 'cancelled') && (
            <SnapshotList
              title="Отменено при передаче"
              tasks={snapshot.filter((t) => t.status === 'cancelled')}
            />
          )}
          </div>
        </details>
      )}
      {workflow.state === 'review' && !workflow.can_close && (
        <p class="muted">
          {workflow.unfinished_count
            ? 'Чтобы закрыть заказ, завершите или отмените оставшиеся работы.'
            : 'Для закрытия нужна хотя бы одна выполненная работа.'}
        </p>
      )}
    </section>
  );
}
