import type { ComponentChildren } from 'preact';
import { IconButton, Modal } from './interface';
import { Check, CircleAlert, LockKeyhole, NotebookText, WifiOff, X } from 'lucide-preact';
import { ExecutorMarker } from './executor-marker';
import type { BoardOrder, BoardTask } from './mechanic-board-model';
import { instantLabel, isTerminal, participants, taskName } from './shift-model';

export interface Draft {
  version: number;
  note: string;
  restored?: boolean;
  projected?: string;
}

export function WorkRow({
  task,
  ownId,
  readOnly,
  disabled,
  pending,
  toggle,
}: {
  task: BoardTask;
  ownId: string;
  readOnly: boolean;
  disabled: boolean;
  pending: boolean;
  toggle(checked: boolean): void;
}) {
  const checked = participants(task).filter((person) => person.status === 'confirmed');
  const ownCheck = task.my_status === 'confirmed' || checked.some((person) => person.mechanic_id === ownId);
  const allowed = !readOnly && task.status !== 'cancelled' &&
    (ownCheck ? task.can_uncheck_work : task.can_check_work);
  const name = taskName(task);
  const status = task.status === 'cancelled' ? 'Отменено'
    : task.status === 'completed' ? 'Готово' : task.status === 'blocked' ? 'Приостановлено'
    : task.status === 'in_progress' ? 'В работе' : 'Пока нет отметок';
  const descriptionId = 'participation-' + task.id;
  const markers = checked.length > 0 && (
    <span class="mb-executors" id={'mb-executors-' + task.id}>
      {checked.map((person) => (
        <ExecutorMarker key={person.mechanic_id} id={person.mechanic_id} name={person.name} color={person.color} />
      ))}
    </span>
  );
  const content = <>
    {!readOnly && task.status !== 'cancelled' && (
      <span class={'mb-box' + (ownCheck ? ' is-checked' : '')} aria-hidden="true">
        {ownCheck && <Check size={17} strokeWidth={2.5} />}
      </span>
    )}
    <span class="mb-work-text">
      <span class="mb-work-name">{name}</span>
      <span class="mb-work-state" id={descriptionId}>
        {pending ? 'Сохраняем отметку…' : status}
        {markers}
      </span>
      {!readOnly && !allowed && ownCheck && task.status !== 'cancelled' &&
        <span class="mb-fixed"><LockKeyhole size={12} /> Ваша отметка закреплена</span>}
    </span>
  </>;
  return (
    <li data-task-id={task.id}>
      {allowed ? (
        <button
          type="button"
          class="mb-work mb-check"
          role="checkbox"
          aria-checked={ownCheck}
          aria-label={name}
          aria-describedby={descriptionId}
          aria-description="Моё участие"
          aria-busy={pending}
          disabled={disabled || pending}
          onClick={() => toggle(!ownCheck)}
        >
          {content}
        </button>
      ) : (
        <div class="mb-work" role="group" aria-label={name} tabIndex={-1}>
          {content}
        </div>
      )}
      {task.status === 'blocked' && task.can_see_notes && task.blocker_reason && (
        <p class="mb-blocked">{task.blocker_reason}</p>
      )}
    </li>
  );
}

export function Instructions({ order }: { order: BoardOrder }) {
  const general =
    order.instructions &&
    order.instructions !== order.manager_comment &&
    !(order.instructions_from_manager && order.manager_comment_updated_at) &&
    order.instructions;
  const written = order.tasks.filter((task) => task.instructions || (task.can_see_notes && !!task.notes?.length));
  if (!general && !written.length && !order.manager_comment) return null;
  return (
    <details class="mb-instructions">
      <summary><NotebookText size={17} aria-hidden="true" /> Указания<span class="sr-only"> и заметки</span></summary>
      {general && (
        <div>
          <h4>Указания к заказу</h4>
          <p>{general}</p>
        </div>
      )}
      {order.manager_comment && (
        <div>
          <h4>Комментарий менеджера</h4>
          <p>{order.manager_comment}</p>
        </div>
      )}
      {written.map((task) => (
        <div key={task.id}>
          <h4>{taskName(task)}</h4>
          {task.instructions && <p>{task.instructions}</p>}
          {task.can_see_notes &&
            task.notes?.map((note) => (
              <p key={note.id}>
                <strong>{note.name || 'Механик'}</strong> · {instantLabel(note.created_at)}
                <br />
                {note.note}
              </p>
            ))}
        </div>
      ))}
    </details>
  );
}

function HandoffTasks({ order, partial }: { order: BoardOrder; partial: boolean }) {
  const remaining = order.tasks.filter(task => !isTerminal(task));
  const complete = order.tasks.filter(task => task.status === 'completed');
  return <div class="mb-confirm-jobs" aria-label="Доступные работы" role="group">
    {remaining.length ? <div class="mb-handoff-warning">
      <CircleAlert size={18} aria-hidden="true" />
      <div><strong>Осталось выполнить · {remaining.length}</strong>
        <ul>{remaining.map(task => <li key={task.id}>
          <span>{taskName(task)}</span>
          {task.status === 'blocked' && <small>Приостановлено</small>}
        </li>)}</ul>
      </div>
    </div> : partial
      ? <p class="mb-handoff-warning">В заказе остались работы. Владелец увидит их при проверке.</p>
      : order.vehicle_workflow?.has_unfinished_work == null &&
        <p class="mb-handoff-warning">Передаёте весь заказ. В списке показаны только доступные вам работы.</p>}
    {complete.length > 0 && <details open={complete.length <= 3 || !partial}>
      <summary>Выполнено · {complete.length}</summary>
      <ul>{complete.map(task => {
        const people = participants(task).filter(person => person.status === 'confirmed');
        return <li key={task.id}>
          <Check size={17} aria-hidden="true" />
          <span>{taskName(task)}</span>
          {people.length > 0 && <small>{people.map(p => p.name).join(', ')}</small>}
        </li>;
      })}</ul>
    </details>}
  </div>;
}

export function handoffLabel(partial: boolean) {
  return partial ? 'Передать с остатком' : 'Передать владельцу';
}

export function HandoffForm({ order, draft, partial, disabled, offline, sending, temporary, update, cancel, confirm, children }: {
  order: BoardOrder;
  draft: Draft;
  partial: boolean;
  disabled: boolean;
  offline: boolean;
  sending: boolean;
  temporary: boolean;
  update(draft: Draft): void;
  cancel(): void;
  confirm(): void;
  children?: ComponentChildren;
}) {
  const stale = draft.restored || draft.version !== order.version;
  return <Modal title="Передача владельцу" className="mb-confirm" dismiss={() => { if (!sending) cancel(); }}>
    <form class="vehicle-handoff mb-handoff-form" aria-labelledby="mb-handoff-heading"
      onSubmit={event => {
        event.preventDefault();
        if (!disabled && !stale) confirm();
      }}>
      <div class="mb-confirm-heading">
        <h2 id="mb-handoff-heading" data-panel-start tabIndex={-1}>Передача владельцу</h2>
        <IconButton icon={X} disabled={sending} label="Закрыть передачу" onClick={cancel} />
      </div>
      <div class="mb-confirm-body">
        <div class="mb-confirm-car"><strong>{order.vehicle}</strong>
          {order.order_number && <span class="mb-reference">{order.order_number}</span>}
        </div>
        <HandoffTasks order={order} partial={partial} />
        <p class="shift-hint">После передачи изменить отметки можно только при возврате машины.</p>
        <label>Комментарий владельцу <span class="shift-hint">(необязательно)</span>
          <textarea value={draft.note} maxLength={2000} disabled={sending} placeholder="Что важно проверить"
            onInput={event => update({ ...draft, note: event.currentTarget.value })} />
        </label>
        {temporary && draft.note.trim() && <p class="shift-hint mb-draft-hint">Черновик доступен до обновления страницы.</p>}
        {offline && <p class="mb-offline" role="status"><WifiOff size={17} aria-hidden="true" /> Нет сети. Оставьте вкладку открытой до восстановления связи.</p>}
        {stale && <div class="shift-alert" role="status">
          {draft.restored ? 'Черновик восстановлен. Проверьте текущий список работ и комментарий перед передачей.'
            : 'Список работ изменился. Проверьте обновлённый список и комментарий.'}
          <button type="button" class="button" disabled={disabled}
            onClick={() => update({ ...draft, version: order.version, restored: false, projected: undefined })}>
            Я проверил изменения
          </button>
        </div>}
        {children}
      </div>
      <div class="work-decisions">
        <button type="button" class="button" disabled={sending} onClick={cancel}>Отмена</button>
        <button type="submit" class="button button-primary" disabled={disabled || stale}>
          {handoffLabel(partial)}
        </button>
      </div>
    </form>
  </Modal>;
}