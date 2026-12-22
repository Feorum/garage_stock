import type { ComponentChildren } from 'preact';
import { IconButton, Modal } from './interface';
import { Check, ChevronDown, CircleAlert, LockKeyhole, Minus, NotebookText, WifiOff, X } from 'lucide-preact';
import { useState } from 'preact/hooks';
import { stageControl, type BoardOrder, type BoardTask } from './mechanic-board-model';
import {
  instantLabel, isTerminal, ownStage, participants, primaryTasks, stageLabel, taskName, wrappingStages,
  type Participant, type WrappingStage,
} from './shift-model';

export interface Draft {
  version: number;
  note: string;
  restored?: boolean;
  projected?: string;
}

function CheckBox({ checked }: { checked: boolean | 'mixed' }) {
  return <span class={'mb-box' + (checked ? ' is-checked' : '')} aria-hidden="true">
    {checked === 'mixed' ? <Minus size={17} strokeWidth={2.5} /> :
      checked && <Check size={17} strokeWidth={2.5} />}
  </span>;
}

export function VisitPeople({ people, ownId }: { people: Participant[]; ownId: string }) {
  const personal = people.filter(person => person.mechanic_id === ownId);
  const others = people.filter(person => person.mechanic_id !== ownId);
  const ordered = [...personal, ...others];
  return <>{ordered.map((person, index) => <span key={person.mechanic_id}>
    {index > 0 && (index === ordered.length - 1 ? ' и ' : ', ')}
    <span data-mechanic-id={person.mechanic_id}>{person.mechanic_id === ownId ? 'Вы' : person.name}</span>
  </span>)}</>;
}

function ParticipationTag({ label, people, ownId, ready }: {
  label: string; people: Participant[]; ownId: string; ready?: boolean;
}) {
  const tone = ready ? 'ready' : people.some(person => person.mechanic_id === ownId) ? 'own' : 'peer';
  return <span class={'mb-participation is-' + tone}>
    {label}{people.length > 0 && <> · <VisitPeople people={people} ownId={ownId} /></>}
  </span>;
}

export function StageControls({ tasks, ownId, disabled, busy, toggle }: {
  tasks: BoardTask[];
  ownId: string;
  disabled: boolean;
  busy: boolean;
  toggle(stage: WrappingStage, checked: boolean): void;
}) {
  return <div class="mb-stage-controls" role="group" aria-label="Общие этапы оклейки">
    {wrappingStages.map(stage => {
      const control = stageControl(tasks, stage, ownId);
      return <button key={stage} type="button" class="mb-stage-global" role="checkbox" aria-checked={control.checked}
        aria-busy={busy} disabled={disabled || !control.allowed} onClick={() => toggle(stage, control.intent)}>
        <CheckBox checked={control.checked} />
        {stageLabel[stage]}
      </button>;
    })}
  </div>;
}

function DetailStage({ label, names, ownId, checked, allowed, disabled, toggle }: {
  label: string;
  names: Participant[];
  ownId: string;
  checked: boolean;
  allowed: boolean;
  disabled: boolean;
  toggle(): void;
}) {
  const content = <><CheckBox checked={checked} /><span>{label}</span>
    {names.length > 0 && <small><VisitPeople people={names} ownId={ownId} /></small>}
    {checked && !allowed && <LockKeyhole size={13} aria-label="Ваша отметка закреплена" />}</>;
  return allowed
    ? <button class="mb-detail-stage" type="button" role="checkbox" aria-checked={checked} aria-label={label}
      disabled={disabled} onClick={toggle}>{content}</button>
    : <div class="mb-detail-stage">{content}</div>;
}

export function WorkRow({ task, ownId, disabled, pending, toggle, stageToggle }: {
  task: BoardTask;
  ownId: string;
  disabled: boolean;
  pending: boolean;
  toggle(checked: boolean): void;
  stageToggle(stage: WrappingStage, checked: boolean): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const checked = participants(task).filter(person => person.status === 'confirmed');
  const ownCheck = task.my_status === 'confirmed' || checked.some(person => person.mechanic_id === ownId);
  const cancelled = task.status === 'cancelled';
  const allowed = !cancelled && !!(ownCheck ? task.can_uncheck_work : task.can_check_work);
  const name = taskName(task);
  const status = cancelled ? 'Отменено' : task.status === 'blocked' ? 'Приостановлено'
    : task.status === 'in_progress' ? 'В работе' : '';
  const descriptionId = 'participation-' + task.id;
  const detailId = 'work-stages-' + task.id;
  const content = <>
    {!cancelled && <CheckBox checked={ownCheck} />}
    <span class="mb-work-text">
      <span class="mb-work-name">{name}</span>
      <span class="mb-work-state" id={descriptionId}>
        {pending ? 'Сохраняем отметку…' : status}
        {(!expanded || !task.stages) && <>
          {task.status === 'completed' && <ParticipationTag label="Готово" ready people={checked} ownId={ownId} />}
          {wrappingStages.map(stage => {
            const people = task.stages?.[stage].participants;
            return !!people?.length && <ParticipationTag key={stage} label={stageLabel[stage]} people={people} ownId={ownId} />;
          })}
        </>}
      </span>
      {!allowed && ownCheck && !cancelled && <span class="mb-fixed"><LockKeyhole size={12} /> Ваша отметка закреплена</span>}
    </span>
  </>;
  return (
    <li data-task-id={task.id} class={expanded && task.stages ? 'mb-work-expanded' : undefined}>
      <div class="mb-work-main">
        {allowed ? (
          <button type="button" class="mb-work mb-check" role="checkbox" aria-checked={ownCheck} aria-label={name}
            aria-describedby={descriptionId} aria-description="Моё участие"
            aria-busy={pending || disabled} disabled={disabled || pending} onClick={() => toggle(!ownCheck)}>
            {content}
          </button>
        ) : <div class="mb-work" role="group" aria-label={name} tabIndex={-1}>{content}</div>}
        {task.stages && <button class="mb-stage-expand" type="button" aria-expanded={expanded} aria-controls={detailId}
          aria-label={'Этапы · ' + name} onClick={() => setExpanded(value => !value)}>
          <ChevronDown size={20} aria-hidden="true" />
        </button>}
      </div>
      {task.stages && expanded && <div class="mb-detail-stages" id={detailId}>
        {wrappingStages.map(stage => {
          const state = task.stages![stage];
          const own = !!ownStage(task, stage, ownId);
          return <DetailStage key={stage} label={stageLabel[stage]} names={state.participants} ownId={ownId} checked={own}
            allowed={!cancelled && (own ? state.can_uncheck_work : state.can_check_work)} disabled={disabled || pending}
            toggle={() => stageToggle(stage, !own)} />;
        })}
        <DetailStage label="Оклейка" names={checked} ownId={ownId} checked={ownCheck}
          allowed={allowed} disabled={disabled || pending} toggle={() => toggle(!ownCheck)} />
      </div>}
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
  const written = primaryTasks(order.tasks).filter((task) => task.instructions || (task.can_see_notes && !!task.notes?.length));
  if (!general && !written.length) return null;
  return (
    <details class="mb-instructions">
      <summary><NotebookText size={17} aria-hidden="true" /> Указания<span class="sr-only"> и заметки</span></summary>
      {general && (
        <div>
          <h4>Указания к заказу</h4>
          <p>{general}</p>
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
  const tasks = primaryTasks(order.tasks);
  const remaining = tasks.filter(task => !isTerminal(task));
  const complete = tasks.filter(task => task.status === 'completed');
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
        <div class="mb-confirm-car"><strong>{order.vehicle}</strong></div>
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