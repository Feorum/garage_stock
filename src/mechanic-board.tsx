import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { AlfortConditions, AlfortDetails, AlfortPreview } from './alfort-source-view';
import { isAlfortSource } from './alfort-source';
import { OrderPhotos } from './order-photos';
import { OrderTimeline } from './order-timeline';
import { WorkRow, Instructions, HandoffForm, type Draft } from './mechanic-vehicle';
import { handoffChecklist, projectPendingWork, useBoardChanges, useBoardOrders, type BoardOrder, type ChangeState } from './mechanic-board-data';
import { finishedAt, hasMechanicHistory, historyOrderDate, instantLabel, isTerminal, matchesVisit, mine, participants, sortHistoryVisits, sortVisits, taskName, type ShiftProps } from './shift-model';
import { formatOrderDay, newestFirst, orderDay, weekdayClass } from './order-calendar';
import type { Client } from './workspace-types';
import './mechanic-board.css';

interface BoardFilters {
  day: string;
  query: string;
}
const allDates: BoardFilters = { day: '', query: '' };
const workPlural = new Intl.PluralRules('ru-RU');

function previewTasks(tasks: BoardOrder['tasks'], query: string) {
  if (tasks.length <= 3) return tasks;
  const first = tasks.slice(0, 2);
  if (!query) return first;
  const matching = tasks.filter(task => taskName(task).toLocaleLowerCase('ru-RU').includes(query)).slice(0, 2);
  return [...matching, ...first.filter(task => !matching.includes(task))].slice(0, 2);
}

function moreWorkLabel(count: number) {
  const plural = workPlural.select(count);
  const noun = plural === 'one' ? 'работа' : plural === 'few' ? 'работы' : 'работ';
  return `Ещё ${count} ${noun}`;
}

type BoardProps = Omit<ShiftProps, 'client'> & { client: Client };
function dateLabel(order: BoardOrder, day: string, actual?: string) {
  const label = actual ? 'Выполнение' : day === order.planned_date ? 'План' : 'Срок';
  return label + ' · ' + formatOrderDay(day);
}

function editable(order: BoardOrder) {
  const state = order.vehicle_workflow?.state;
  return order.status === 'published' && (!state || state === 'available' || state === 'active');
}

function canOpenHistory(order: BoardOrder, mechanic: string) {
  return hasMechanicHistory(order, mechanic) || order.vehicle_workflow?.state === 'review' ||
    order.status === 'closed' || order.status === 'cancelled';
}

function isReturned(order: BoardOrder) {
  if (!editable(order)) return false;
  const flow = order.vehicle_workflow;
  return flow?.returned_at ? newestFirst(flow.returned_at, flow.handed_at) < 0 : Boolean(flow?.return_note);
}

function workPriority(order: BoardOrder, profileId: string) {
  if (isReturned(order)) return 0;
  if (order.vehicle_workflow?.holder_id === profileId || order.tasks.some(task => mine(task, profileId))) return 1;
  return 2;
}

function listOrders(orders: BoardOrder[], profileId: string, history: boolean) {
  if (history) return sortHistoryVisits(orders, profileId, canOpenHistory);
  return sortVisits(orders.filter(editable)).sort((first, second) => workPriority(first, profileId) - workPriority(second, profileId));
}

function cardStatus(order: BoardOrder, returned: boolean) {
  if (order.alfort_sheet_history) return 'Завершён по таблице';
  if (order.status === 'closed') return 'Закрыт';
  if (order.status === 'cancelled') return 'Отменён';
  if (returned) return 'Возвращён владельцем';
  return order.vehicle_workflow?.state === 'review' ? 'На проверке у владельца' : '';
}

export function MechanicBoard({ client, profile, section, recordId, navigate }: BoardProps) {
  const board = useBoardOrders(client, profile.id);
  const actions = useBoardChanges(client, board.refresh);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [waitingForWork, setWaitingForWork] = useState(new Set<string>());
  const handoffLock = useRef(new Set<string>());
  const [handoffError, setHandoffError] = useState('');
  const [notice, setNotice] = useState('');
  const region = useRef<HTMLDivElement>(null);
  const history = section === 'history';
  const title = history ? 'История' : 'Мои работы';
  const rows = useMemo(
    () => listOrders(board.orders || [], profile.id, history),
    [board.orders, profile.id, history],
  );
  const [filterState, setFilterState] = useState<Partial<Record<ShiftProps['section'], BoardFilters>>>({});
  const filters = filterState[section] || allDates;
  const selected = recordId
    ? board.orders?.find(order => order.id === recordId || order.tasks.some(task => task.id === recordId))
    : undefined;
  const search = filters.query.trim().toLocaleLowerCase('ru-RU');
  const dateById = new Map(rows.map(order => [order.id,
    (history ? historyOrderDate(order, profile.id)?.day : null) ?? orderDay(order) ?? '']));
  const days = [...new Set([...dateById.values()].filter(Boolean))].sort();
  if (history) days.reverse();
  const hasUndated = [...dateById.values()].includes('');
  const visibleRows = rows.filter(order => {
    const matchesDay = !filters.day || (dateById.get(order.id) || 'undated') === filters.day;
    return order === selected || (matchesDay && matchesVisit(order, filters.query));
  });
  const filtered = Boolean(filters.day || search);

  function changeFilters(next: BoardFilters) {
    setFilterState(previous => ({ ...previous, [section]: next }));
    if (recordId) navigate(section);
  }
  const currentRoute = useRef({ section, recordId, revision: 0 });
  if (currentRoute.current.section !== section || currentRoute.current.recordId !== recordId) {
    currentRoute.current = { section, recordId, revision: currentRoute.current.revision + 1 };
  }
  const expandedRoute = useRef('');
  useLayoutEffect(() => {
    if (!recordId || !board.orders) {
      expandedRoute.current = '';
      return;
    }
    const key = section + '/' + recordId;
    if (selected && rows.includes(selected)) {
      expandedRoute.current = key;
      return;
    }
    if (key === expandedRoute.current) {
      expandedRoute.current = '';
      navigate(section);
      return;
    }
    if (!selected || (!editable(selected) && !canOpenHistory(selected, profile.id))) {
      navigate(section, undefined, true);
      return;
    }
    const destination = editable(selected) ? 'my-work' : 'history';
    navigate(destination, recordId, true);
  }, [selected, section, recordId, rows, board.orders, profile.id]);
  const locked = !board.online || !!board.error;
  function editDraft(id: string, draft?: Draft) {
    setDrafts((previous) => {
      const next = { ...previous };
      if (draft) next[id] = draft;
      else delete next[id];
      return next;
    });
  }
  function completedSubmission(id: string) {
    editDraft(id);
    setNotice(id);
    const route = currentRoute.current;
    if (route.section === 'my-work' && (route.recordId === id || (route.recordId === recordId && selected?.id === id)))
      navigate(route.section);
  }
  async function sendDraft(order: BoardOrder, draft: Draft, checklist: string, partial: boolean) {
    if (handoffLock.current.has(order.id) || locked) return;
    handoffLock.current.add(order.id);
    setHandoffError('');
    try {
      let version = draft.version;
      if (draft.projected || actions.hasPendingWork(order.id)) {
        const revision = currentRoute.current.revision;
        setWaitingForWork(previous => new Set(previous).add(order.id));
        const saved = await actions.settleWork(order.id);
        const current = board.latest.current?.find(item => item.id === order.id);
        const route = currentRoute.current;
        if (!region.current || route.revision !== revision || route.section !== 'my-work'
          || (route.recordId !== order.id && !order.tasks.some(task => task.id === route.recordId))) return;
        const actualPartial = current?.tasks.some(task => !isTerminal(task))
          || current?.vehicle_workflow?.has_unfinished_work === true;
        if (!saved || !navigator.onLine || !current || !editable(current) || !current.vehicle_workflow?.can_submit
          || handoffChecklist(current.tasks) !== checklist || actualPartial !== partial) {
          setHandoffError('Работы не удалось подтвердить или список изменился. Проверьте отметки и повторите передачу.');
          return;
        }
        version = current.version;
      }
      if (await actions.submit(order.id, version, draft.note)) completedSubmission(order.id);
    } finally {
      handoffLock.current.delete(order.id);
      setWaitingForWork(previous => {
        if (!previous.has(order.id)) return previous;
        const remaining = new Set(previous);
        remaining.delete(order.id);
        return remaining;
      });
    }
  }
  async function repeat(state: ChangeState) {
    const accepted = await actions.retry(state);
    if (accepted && !state.change.taskId) completedSubmission(state.change.orderId);
    if (accepted && state.change.taskId) focusWork(state.change.taskId);
  }
  function feedback(inPanel: boolean) {
    return Object.entries(actions.changes).map(([id, state]) => {
      const onSelectedOrder = !!selected && visibleRows.includes(selected) && selected.id === state.change.orderId;
      if (state.status === 'pending' || inPanel !== onSelectedOrder) return null;
      const order = board.orders?.find((item) => item.id === state.change.orderId);
      const task = order?.tasks.find((item) => item.id === state.change.taskId);
      return (
        <div key={id} class="mb-feedback" role="status">
          {task ? taskName(task) + ' · ' : order ? order.vehicle + ' · ' : ''}
          {state.message}{' '}
          {state.status === 'unknown' ? (
            <button type="button" class="button" disabled={!board.online} onClick={() => void repeat(state)}>
              Проверить отправку
            </button>
          ) : (
            <button type="button" class="button" onClick={() => actions.dismiss(id)}>
              Закрыть
            </button>
          )}
        </div>
      );
    });
  }
  function restoreFocus(selector: string, scroll = false) {
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement === region.current)
        region.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: !scroll });
    });
  }
  function focusWork(id: string) {
    restoreFocus(`[data-task-id="${CSS.escape(id)}"] .mb-work`);
  }

  return (
    <div ref={region} class="mechanic-board">
      <h1 tabIndex={-1} data-route-heading>
        {title}
      </h1>
      {board.error && (
        <p class="mb-feedback" role="alert">
          {board.error}{' '}
          <button type="button" class="button" disabled={!board.online} onClick={() => void board.refresh()}>
            Обновить
          </button>
        </p>
      )}
      {feedback(false)}
      {handoffError && <p class="mb-feedback" role="status">{handoffError}{' '}
        <button type="button" class="button" onClick={() => setHandoffError('')}>Закрыть</button></p>}
      {notice && (
        <p role="status" class="mb-notice">
          Автомобиль передан владельцу.{!history && <> <a href={'#history/' + encodeURIComponent(notice)}>Открыть в истории</a></>}
        </p>
      )}
      {!board.orders ? (
        !board.error && (
          <p class="shift-hint" role="status">
            {board.online ? 'Загружаем заказы…' : 'Для загрузки заказов требуется подключение.'}
          </p>
        )
      ) : (
        <section class="mb-order-list" aria-label={history ? 'Журнал заказов' : 'Очередь заказов'}>
          <div class="mb-list-header">
            <h2>{history ? 'Журнал заказов' : 'Очередь заказов'} <span class="mb-list-count">{visibleRows.length}</span></h2>
            <div class="mb-filters">
              <label class="mb-search">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" />
                </svg>
                <input type="search" value={filters.query} placeholder="Поиск заказов" aria-label="Поиск по автомобилю, номеру заказа или работе"
                  onInput={event => changeFilters({ ...filters, query: event.currentTarget.value })} />
              </label>
              <select aria-label="Дата заказа" value={filters.day} onChange={event => changeFilters({ ...filters, day: event.currentTarget.value })}>
                <option value="">Все дни</option>
                {days.map(day => <option value={day} key={day}>{formatOrderDay(day)}</option>)}
                {(hasUndated || filters.day === 'undated') && <option value="undated">Без даты</option>}
                {filters.day && filters.day !== 'undated' && !days.includes(filters.day) &&
                  <option value={filters.day}>{formatOrderDay(filters.day)}</option>}
              </select>
              {filtered && <button type="button" class="mb-clear" onClick={() => changeFilters(allDates)}>Сбросить</button>}
            </div>
          </div>
          {!visibleRows.length && <p class="shift-hint mb-empty">{filtered ? 'Подходящих заказов нет.' : history ? 'История пока пуста.' : 'Заказов пока нет.'}</p>}
          {visibleRows.map((order) => {
          const expanded = !!selected && selected.id === order.id;
          const historyDate = history ? historyOrderDate(order, profile.id) : null;
          const day = historyDate?.day ?? orderDay(order);
          const ownChanges = Object.values(actions.changes).filter(item => item.change.orderId === order.id && !!item.change.taskId);
          const taskPending = ownChanges.some(item => item.status === 'pending');
          const taskUnknown = ownChanges.some(item => item.status === 'unknown');
          const tasks = history ? [...order.tasks].sort((a, b) => newestFirst(
            a.completed_at || finishedAt(a, profile.id), b.completed_at || finishedAt(b, profile.id),
          )) : taskPending && editable(order)
            ? order.tasks.map(task => projectPendingWork(task, actions.changes[task.id], profile))
            : order.tasks;
          const flow = order.vehicle_workflow;
          const completed = tasks.filter(task => task.status === 'completed').length;
          const unfinished = tasks.filter(task => !isTerminal(task)).length;
          const total = completed + unfinished;
          const partial = unfinished > 0 || (flow?.has_unfinished_work === true && (!taskPending || order.source === 'owner'));
          const returned = isReturned(order);
          const status = cardStatus(order, returned);
          const orderChange = actions.changes[order.id];
          const waiting = waitingForWork.has(order.id);
          const sending = waiting || (!!orderChange && orderChange.status !== 'rejected');
          const ownConfirmation = tasks.some(task => task.status !== 'cancelled'
            && participants(task).some(person => person.status === 'confirmed' && person.mechanic_id === profile.id));
          const canSubmit = !history && editable(order) && (taskPending ? ownConfirmation : !!flow?.can_submit);
          const draft = canSubmit && drafts[order.id];
          const checklist = draft || taskPending ? handoffChecklist(tasks) : '';
          const currentDraft = draft && draft.projected && checklist === draft.projected.checklist && partial === draft.projected.partial
            ? { ...draft, version: order.version } : draft;
          const preview = expanded ? [] : previewTasks(tasks, search);
          const omitted = tasks.length - preview.length;
          const panelId = 'mb-works-' + order.id;
          const headingId = 'mb-heading-' + order.id;
          const summaryId = 'mb-summary-' + order.id;
          const sourcePreviewId = 'mb-alfort-' + order.id;
          const alfort = isAlfortSource(order.alfort_source) ? order.alfort_source : undefined;
          const descriptions = [alfort && sourcePreviewId, preview.length && summaryId].filter(Boolean).join(' ');
          return (
            <article class={`mb-card ${weekdayClass(day)}${expanded ? ' mb-open' : ''}`} key={order.id} data-vehicle-id={order.id}>
              <button
                type="button"
                class="mb-order"
                data-shift-target={order.id}
                aria-expanded={expanded}
                aria-controls={panelId}
                aria-labelledby={headingId}
                aria-describedby={descriptions || undefined}
                onClick={() => {
                  setNotice('');
                  navigate(section, expanded ? undefined : order.id);
                }}
              >
                <span class="mb-order-heading" id={headingId}>
                  <strong>{order.vehicle}</strong>
                  {order.alfort_sheet_history && order.vin && <span class="mb-reference">{order.vin}</span>}
                  {order.order_number && <span class="mb-reference">{order.order_number}</span>}
                  <span class="mb-order-meta">
                    {day ? <time dateTime={day}>{dateLabel(order, day, historyDate?.timestamp)}</time>
                      : <span>Дата не указана</span>}
                    {!history && total > 0 && <span>Доступные работы · {completed}/{total}</span>}
                  </span>
                  {status && <small class={`mb-order-status${returned ? ' mb-returned' : ''}`}>{status}</small>}
                  <span aria-hidden="true" class="mb-chevron" />
                </span>
                {alfort && <AlfortPreview source={alfort} id={sourcePreviewId} />}
                {preview.length > 0 && (
                  <span class="mb-summary" id={summaryId}>
                    <span class="mb-summary-tasks">
                      {preview.map(task => <span class="mb-summary-task" key={task.id}>{taskName(task)}</span>)}
                    </span>
                    {omitted > 0 && (
                      <span class="mb-summary-more">
                        <span aria-hidden="true">+{omitted}</span>
                        <span class="sr-only">{moreWorkLabel(omitted)}</span>
                      </span>
                    )}
                  </span>
                )}
              </button>
              <div id={panelId} hidden={!expanded}>
                {expanded && (order.alfort_sheet_history
                  ? <div class="mb-panel"><p class="mb-history-note">Готовность отмечена в GPT ALFORT.</p></div>
                  : <div class="mb-panel">
                    {feedback(true)}
                    {order.alfort_source_ambiguous && <p class="mb-history-note">
                      Показана последняя подтверждённая строка GPT ALFORT. Владельцу доступны совпадающие строки.
                    </p>}
                    {alfort && order.source_missing && <p class="mb-history-note">
                      Показана последняя сохранённая строка GPT ALFORT.
                    </p>}
                    {flow?.return_note && <section class="mb-return-note" aria-labelledby={'mb-return-' + order.id}>
                      <h3 id={'mb-return-' + order.id}>{returned ? 'Комментарий владельца' : 'Комментарий при возврате'}</h3>
                      <p>{flow.return_note}</p>
                    </section>}
                    {!draft && (
                      <>
                        {alfort && <AlfortConditions source={alfort} />}
                        <ul class="mb-work-list">
                          {tasks.map((task) => {
                            const change = actions.changes[task.id];
                            return (
                              <WorkRow
                                key={task.id}
                                task={task}
                                ownId={profile.id}
                                readOnly={history || !editable(order)}
                                disabled={locked || sending || change?.status === 'unknown'}
                                pending={change?.status === 'pending'}
                                toggle={async (checked) => {
                                  if (handoffLock.current.has(order.id)) return;
                                  setNotice('');
                                  setHandoffError('');
                                  const saved = checked ? await actions.check(order.id, task.id) :
                                    await actions.uncheck(order.id, task.id, task.version);
                                  if (saved) focusWork(task.id);
                                }}
                              />
                            );
                          })}
                        </ul>
                        {!order.tasks.length && <p class="shift-hint">Нет доступных работ.</p>}
                        <Instructions order={order} />
                        {alfort && <AlfortDetails source={alfort} />}
                      </>
                    )}
                    <OrderPhotos key={order.id} client={client} orderId={order.id} upload={order.status === 'published'} offline={locked} />
                    {history && flow?.handed_at && (
                      <p class="mb-history-note">Передан владельцу · {instantLabel(flow.handed_at)}</p>
                    )}
                    {history && flow?.handoff_note && <p class="mb-history-note">{flow.handoff_note}</p>}
                    {canSubmit &&
                      (currentDraft ? (
                        <HandoffForm
                          order={taskPending ? { ...order, tasks } : order}
                          draft={currentDraft}
                          partial={partial}
                          disabled={locked || sending || taskUnknown}
                          sending={sending}
                          update={(next) => editDraft(order.id, next)}
                          cancel={() => {
                            editDraft(order.id);
                            restoreFocus('[data-submit-vehicle="' + CSS.escape(order.id) + '"]', true);
                          }}
                          confirm={() => void sendDraft(order, currentDraft, checklist, partial)}
                        />
                      ) : (
                        <button
                          type="button"
                          class={'button mb-handoff' + (partial ? '' : ' button-primary')}
                          data-submit-vehicle={order.id}
                          disabled={locked || sending || taskUnknown}
                          onClick={() => {
                            setHandoffError('');
                            editDraft(order.id, { version: order.version, note: '',
                              ...(taskPending && { projected: { checklist, partial } }) });
                          }}
                        >
                          {partial ? 'Передать с остатком' : 'Передать владельцу'}
                        </button>
                      ))}
                    {waiting && <p class="shift-hint" role="status">Сохраняем отметки. Заказ будет передан после проверки.</p>}
                    {!draft && <OrderTimeline client={client} orderId={order.id} version={order.version} />}
                  </div>
                )}
              </div>
            </article>
          );
        })}
        </section>
      )}
    </div>
  );
}
