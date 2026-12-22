import { maskedVin } from './dashboard-order-table';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ExecutorMarker } from './executor-marker';
import { formatOrderDay, orderDay, weekdayClass } from './order-calendar';
import { errorText, isConflict, ownerServiceTasks, type OwnerOrder } from './owner-model';
import { canVerify, hasOpenMechanicComments, missingReviewPrices, type ReviewRate } from './owner-review-model';
import { money } from './pay-model';
import { isTerminal, instantLabel, isWrappingOperation, participants, stageLabel, taskName, wrappingStages, type Task } from './shift-model';
import type { Client } from './workspace-types';
import { uncertainWrite } from './workspace-rpc';
import './owner-review.css';

interface Decision {
  closure?: { token: string; acknowledged: boolean };
  version: number;
  note: string;
  requestId: string;
}

interface Props {
  order: OwnerOrder;
  rates?: ReviewRate[];
  loadingPrices: boolean;
  current: boolean;
  client: Client;
  refresh(message?: string): void;
}

function displayPrice(value: number | null | undefined, loading: boolean) {
  if (loading) return 'Загрузка…';
  if (value === null) return 'Цена не указана';
  return value !== undefined && Number.isSafeInteger(value) ? money(value) : 'Цена недоступна';
}

interface ActionProps extends Pick<Props, 'order' | 'current' | 'client' | 'refresh'> {
  showReviewLink?: boolean;
  verification?: {
    closure: Decision['closure'];
    invalidate(conflict: boolean): void;
  };
}

export function ReviewActions({ order, current, client, refresh, verification, showReviewLink = true }: ActionProps) {
  const canReturn = order.vehicle_workflow?.can_return;
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [closeNote, setCloseNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<Decision | null>(null);
  const [acceptedVersion, setAcceptedVersion] = useState<number | null>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const noteField = useRef<HTMLTextAreaElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const returning = draftVersion !== null;
  const stale = (returning && draftVersion !== order.version) || conflict !== null;
  const locked = busy || !current || acceptedVersion === order.version;
  const complete = canVerify(order);

  useLayoutEffect(() => {
    if (returning) noteField.current?.focus();
    else if (restoreFocus.current) returnButton.current?.focus();
    restoreFocus.current = false;
  }, [returning]);

  async function send(decision: Decision) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await client.rpc(decision.closure ? 'garage_close_review' : 'garage_vehicle_action', {
        p_order_id: order.id, p_expected_version: decision.version,
        p_note: decision.note, p_request_id: decision.requestId,
        ...(decision.closure
          ? { p_expected_token: decision.closure.token, p_acknowledge_missing: decision.closure.acknowledged }
          : { p_action: 'return' }),
      });
      if (result.error) throw { ...result.error, status: result.status };
      if (result.data?.order_id !== order.id || (decision.closure ? result.data.state !== 'closed'
        : !['available', 'active'].includes(result.data.state))) throw new Error('Unconfirmed review decision');
      setAcceptedVersion(decision.version);
      setUncertain(null);
      setDraftVersion(null);
      setNote('');
      refresh(decision.closure ? 'Заказ закрыт.' : 'Заказ возвращён в работу.');
    } catch (failure) {
      const issue = failure as { code?: string; status?: number; message?: string };
      if (uncertainWrite(issue)) {
        setUncertain(decision);
        setError('Ответ не получен. Проверьте отправку.');
      } else {
        setUncertain(null);
        if (/without financial information/i.test(issue.message || ''))
          setError('Укажите в комментарии только сведения о работе.');
        else if (decision.closure) verification?.invalidate(isConflict(issue));
        else if (isConflict(issue)) setConflict(decision.version);
        else setError(errorText(issue));
      }
      refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function decide(action: 'close' | 'return') {
    if (locked || stale || uncertain) return;
    const closure = action === 'close' ? verification?.closure : undefined;
    if (action === 'close' ? !complete || !closure : !canReturn) return;
    void send({ closure, version: order.version, note: (closure ? closeNote : note).trim(), requestId: crypto.randomUUID() });
  }

  return <fieldset class="owner-review-controls" disabled={locked} aria-busy={busy}>
      <legend class="sr-only">Решение по заказу {order.vehicle}</legend>
      {verification && !returning && !uncertain && <details class="order-handoff-history">
        <summary>Комментарий к закрытию</summary>
        <textarea aria-label="Комментарий к закрытию" maxLength={1000} value={closeNote}
          onInput={event => setCloseNote(event.currentTarget.value)} />
      </details>}
      {uncertain ? <button type="button" class="button" onClick={() => void send(uncertain)}>Проверить отправку</button> :
        returning ? <form onSubmit={event => { event.preventDefault(); decide('return'); }}>
          <label>Комментарий механику (необязательно)
            <textarea ref={noteField} maxLength={1000} value={note} onInput={event => setNote(event.currentTarget.value)} />
          </label>
          <div class="work-decisions">
            <button class="button" type="button" onClick={() => {
              restoreFocus.current = true;
              setDraftVersion(null); setNote(''); setError('');
            }}>Отмена</button>
            <button class="button button-primary" type="submit" disabled={stale || !canReturn}>Вернуть в работу</button>
          </div>
        </form> : <div class="work-decisions">
          {canReturn && <button ref={returnButton} type="button" class="button" disabled={stale}
            onClick={() => { setError(''); setDraftVersion(order.version); }}>Вернуть</button>}
          {complete && (verification || showReviewLink) && (verification
            ? <button type="button" class="button button-primary" disabled={stale || !verification.closure}
                onClick={() => decide('close')}>Закрыть заказ</button>
            : <a class="button button-primary" href={'#orders/' + encodeURIComponent(order.id)}>Сверить</a>)}
        </div>}
      {stale && !uncertain && <div class="owner-review-warning" role="alert">
        <p>Заказ изменился. Проверьте обновлённые работы.</p>
        <button class="button" type="button" onClick={() => {
          if (conflict === order.version) { refresh(); return; }
          setConflict(null);
          if (returning) setDraftVersion(order.version);
        }}>{conflict === order.version ? 'Обновить заказ' : 'Использовать актуальную версию'}</button>
      </div>}
      {busy && <p role="status">Сохраняем решение…</p>}
      {error && <p class="owner-review-warning" role="alert">{error}</p>}
    </fieldset>;
}

export function StageTeam({ task, showStatus = false }: { task: Task; showStatus?: boolean }) {
  return <>{wrappingStages.map(stage => {
    const people = task.stages?.[stage]?.participants;
    if (!people || (!showStatus && !people.length)) return null;
    const status = people.some(person => person.status === 'confirmed') ? 'Отмечено'
      : people.some(person => person.status === 'working') ? 'В работе'
      : people.some(person => person.status === 'blocked') ? 'Приостановлено'
      : people.length ? 'Назначено' : 'Нет отметки';
    return <small key={stage} class="owner-stage-team">
      {stageLabel[stage]}{showStatus && ' · ' + status}
      {people.length > 0 && ' · ' + people.map(person => person.name).join(', ')}
    </small>;
  })}</>;
}

export function ReviewJobs({ order, rates, loadingPrices }: {
  order: OwnerOrder; rates?: { task_id?: string; effective_kopeks?: number | null }[]; loadingPrices: boolean;
}) {
  const jobs = ownerServiceTasks(order.tasks).filter(task => task.status === 'completed');
  const amounts = new Map(rates?.map(rate => [rate.task_id, rate.effective_kopeks]));
  const handoffNote = order.vehicle_workflow?.handoff_note?.trim();
  return <>
    {jobs.length ? <ul class="owner-review-jobs" aria-label="Выполненные работы и цены">
      {jobs.map(task => {
        const team = participants(task).filter(person => person.status === 'confirmed');
        return <li key={task.id}>
          <div class="owner-review-service">
            <span>{taskName(task)}</span>
            <div class="owner-review-executors">
              {team.length ? team.map(person => <ExecutorMarker key={person.mechanic_id} id={person.mechanic_id}
                name={person.name} color={person.color} />)
                : <small>{task.working_name || 'Исполнитель не указан'}</small>}
            </div>
            <StageTeam task={task} />
          </div>
          {!isWrappingOperation(task.work_code) && <span class="owner-review-amount">{displayPrice(amounts.get(task.id), loadingPrices)}</span>}
        </li>;
      })}
    </ul> : <p class="owner-review-no-jobs">Выполненных работ пока нет.</p>}
    {handoffNote && <section class="owner-review-note">
      <h3>Комментарий механика</h3>
      <p>{handoffNote}</p>
    </section>}
  </>;
}

export function MechanicComments({ order }: { order: OwnerOrder }) {
  if (!order.mechanic_comments?.length) return null;
  return <section class="owner-review-note owner-mechanic-comments" aria-label="Комментарии механиков">
    <h3>Комментарии механиков</h3>
    <ul>{order.mechanic_comments.map(comment => <li key={comment.id}>
      <strong>{comment.author}</strong>{' · '}
      <time dateTime={comment.created_at}>{instantLabel(comment.created_at)}</time>
      <p>{comment.note}</p>
    </li>)}</ul>
  </section>;
}

export function ReviewCard(props: Props) {
  const { order } = props;
  const day = orderDay(order);
  const commentOnly = hasOpenMechanicComments(order);
  const remaining = order.vehicle_workflow?.unfinished_count ?? 0;
  const unfinished = order.tasks.filter(task => !isWrappingOperation(task.work_code) && !isTerminal(task)).map(taskName);
  const missing = missingReviewPrices(order, props.rates);
  return <article class={'owner-board-card owner-review-card ' + weekdayClass(day)} data-order-id={order.id}>
    <a class="owner-review-title" href={'#orders/' + encodeURIComponent(order.id)}>
      <h2>{order.vehicle}</h2>
      <p class="owner-review-meta">
        {order.vin && <span>{maskedVin(order.vin)}</span>}
        {order.colour && <span>{order.colour}</span>}
        {day ? <span>{day === order.planned_date ? 'Запись' : 'Срок'} · <time dateTime={day}>{formatOrderDay(day)}</time></span>
          : <span>Дата записи не указана</span>}
      </p>
      {!commentOnly && remaining > 0 && <p class="owner-review-incomplete">Осталось работ · {remaining}
        {unfinished.length > 0 && <strong>{unfinished.join(', ')}</strong>}</p>}
      {!commentOnly && !!missing.length && <p class="owner-review-incomplete"><strong>Уточнить цену</strong>{missing.map(taskName).join(', ')}</p>}
    </a>
    <MechanicComments order={order} />
    {!commentOnly && <><ReviewJobs {...props} /><ReviewActions {...props} /></>}
  </article>;
}
