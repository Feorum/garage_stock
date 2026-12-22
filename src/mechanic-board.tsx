import { ArrowRight, CalendarDays, Camera, ChevronRight, Undo2, UserRoundCheck, WifiOff, Wrench } from 'lucide-preact';
import { Progress } from './interface';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { AlfortDetails, AlfortPreview } from './alfort-source-view';
import { isAlfortSource } from './alfort-source';
import { readHandoffDrafts, storeHandoffDrafts } from './handoff-draft';
import { CommentForm } from './mechanic-comment';
import { MechanicHistoryCard, VehicleColour, personalEvents } from './mechanic-history';
import { OrderManagerComment } from './order-manager-comment';
import { usePersonalStatement } from './personal-statement';
import { OrderPhotos } from './order-photos';
import { OrderTimeline } from './order-timeline';
import { WorkRow, StageControls, Instructions, HandoffForm, handoffLabel, type Draft } from './mechanic-vehicle';
import { useBoardOrders, type BoardChanges } from './mechanic-board-data';
import { activeVisits, boardWork, handoffChecklist, isWorkOpen, matchesSavedHandoff, type BoardOrder, type ChangeState } from './mechanic-board-model';
import { hasMechanicHistory, historyOrderDate, matchesVisit, mine, participants, sortHistoryVisits, sortVisits, taskName, wasReturned, wrappingStages } from './shift-model';
import { formatOrderDay, orderDay } from './order-calendar';
import type { StatementVisit } from './my-earnings-model';
import type { Client, Navigate, Profile } from './workspace-types';
import './mechanic-board.css';

interface BoardFilters {
  day: string;
  query: string;
}
const allDates: BoardFilters = { day: '', query: '' };
const workPlural = new Intl.PluralRules('ru-RU');

function previewTasks(tasks: BoardOrder['tasks']) {
  return tasks.length <= 3 ? tasks : tasks.slice(0, 2);
}

function moreWorkLabel(count: number) {
  const plural = workPlural.select(count);
  const noun = plural === 'one' ? 'работа' : plural === 'few' ? 'работы' : 'работ';
  return `Ещё ${count} ${noun}`;
}

export type BoardSection = 'my-work' | 'history';
interface BoardProps {
  client: Client;
  profile: Profile;
  section: BoardSection;
  recordId?: string;
  navigate: Navigate;
  actions: BoardChanges;
  calendar?: { start: string; returnToWeek(submittedId?: string): void };
}

const shortDate = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
function dateLabel(order: BoardOrder, day: string, expanded: boolean) {
  const date = expanded ? formatOrderDay(day) : shortDate.format(new Date(day + 'T12:00:00Z'));
  return day === order.planned_date ? date : 'Срок ' + date;
}

function canOpenHistory(order: BoardOrder, mechanic: string) {
  return hasMechanicHistory(order, mechanic) || order.vehicle_workflow?.state === 'review' ||
    order.status === 'closed' || order.status === 'cancelled';
}

function workPriority(order: BoardOrder, profileId: string) {
  if (wasReturned(order)) return 0;
  if (order.vehicle_workflow?.holder_id === profileId || order.tasks.some(task => mine(task, profileId))) return 1;
  return 2;
}

function workQueue(orders: BoardOrder[], profileId: string) {
  return sortVisits(orders.filter(isWorkOpen)).sort((first, second) => workPriority(first, profileId) - workPriority(second, profileId));
}

export function MechanicBoard({ client, profile, section, recordId, navigate, calendar, actions }: BoardProps) {
  const board = useBoardOrders(client, profile.id, calendar?.start, calendar ? recordId : undefined);
  useLayoutEffect(() => actions.bindRefresh(board.refresh), [actions.bindRefresh, board.refresh]);
  // Both sections share the mounted board. Catch up with a handoff, peer
  // check or closure even if its realtime signal has not reached this tab.
  useEffect(() => {
    if (board.latest.current) void board.refresh();
  }, [section, board.refresh]);
  const [drafts, setDrafts] = useState(() => readHandoffDrafts(profile.id));
  const [temporary, setTemporary] = useState(false);
  useLayoutEffect(() => {
    setTemporary(!storeHandoffDrafts(profile.id, drafts));
  }, [profile.id, drafts]);
  useEffect(() => {
    // A calendar read only returns this visit and cannot invalidate drafts of other visits.
    if (calendar || !board.orders || board.error) return;
    const available = new Set(board.orders.filter(isWorkOpen).map(order => order.id));
    setDrafts(previous => Object.keys(previous).every(id => available.has(id)) ? previous :
      Object.fromEntries(Object.entries(previous).filter(([id]) => available.has(id))));
  }, [board.orders, board.error, calendar]);
  const hasDraftNote = Object.values(drafts).some(draft => !!draft.note.trim());
  useEffect(() => {
    if (!temporary || !hasDraftNote) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [temporary, hasDraftNote]);
  const [waitingForWork, setWaitingForWork] = useState(new Set<string>());
  const handoffLock = useRef(new Set<string>());
  const [handoffError, setHandoffError] = useState('');
  const [notice, setNotice] = useState('');
  const region = useRef<HTMLDivElement>(null);
  const history = section === 'history';
  const title = history ? 'История' : 'Мои работы';
  const selected = recordId
    ? board.orders?.find(order => calendar ? order.id === recordId && !order.alfort_sheet_history
      : order.id === recordId || order.tasks.some(task => task.id === recordId))
    : undefined;
  const rows = useMemo(() => {
    const orders = board.orders || [];
    if (calendar) return selected && isWorkOpen(selected) ? [selected] : [];
    if (!history) return workQueue(orders, profile.id);
    const related = selected && orders.some(order => order.related_visit_ids?.includes(selected.id));
    return sortHistoryVisits(orders, profile.id, order => canOpenHistory(order, profile.id) || (!!related && order === selected));
  }, [board.orders, profile.id, history, selected, calendar]);
  const [filters, setFilters] = useState(allDates);
  const statement = usePersonalStatement(client, profile.id, history);
  const statements = new Map<string, StatementVisit>();
  for (const visit of statement.visits ?? []) {
    if (!visit.custom) statements.set(visit.orderId, visit);
  }
  const inWork = useMemo(() => activeVisits(board.orders || [], profile.id), [board.orders, profile.id]);
  const personalIds = new Set(inWork.map(order => order.id));
  const dateById = new Map(history ? rows.map(order => [order.id, historyOrderDate(order, profile.id).day]) : []);
  const days = [...new Set([...dateById.values()].filter(Boolean))];
  const hasUndated = [...dateById.values()].includes('');
  const visibleRows = history ? rows.filter(order => {
    const matchesDay = !filters.day || (dateById.get(order.id) || 'undated') === filters.day;
    return order === selected || (matchesDay && matchesVisit(order, filters.query));
  }) : rows;
  const groups = new Map<string, BoardOrder[]>();
  if (history) {
    for (const order of visibleRows) {
      const day = dateById.get(order.id) || '';
      const group = groups.get(day);
      if (group) group.push(order);
      else groups.set(day, [order]);
    }
  }
  const filtered = history && Boolean(filters.day || filters.query.trim());

  function changeFilters(next: BoardFilters) {
    setFilters(next);
    if (recordId) navigate(section);
  }
  const currentRoute = useRef({ section, recordId, revision: 0 });
  if (currentRoute.current.section !== section || currentRoute.current.recordId !== recordId) {
    currentRoute.current = { section, recordId, revision: currentRoute.current.revision + 1 };
  }
  const expandedRoute = useRef('');
  const listPosition = useRef<{ section: BoardSection; y: number; id: string; stripLeft?: number }>();
  const expandedId = selected && rows.includes(selected) ? selected.id : '';
  useLayoutEffect(() => {
    if (expandedId) {
      if (calendar || history || matchMedia('(max-width: 760px)').matches) window.scrollTo(0, 0);
      if (calendar) region.current?.querySelector<HTMLElement>('.mb-order')?.focus({ preventScroll: true });
      return;
    }
    const position = listPosition.current;
    listPosition.current = undefined;
    if (position?.section === section) {
      // The active strip is remounted after closing an order, and tapping a
      // button in Safari does not necessarily make it the active element.
      const id = CSS.escape(position.id);
      const strip = region.current?.querySelector<HTMLElement>('.mb-active-strip');
      const shortcut = position.stripLeft !== undefined && strip?.querySelector<HTMLElement>(`[data-active-visit="${id}"]`);
      if (strip && position.stripLeft !== undefined) strip.scrollLeft = position.stripLeft;
      window.scrollTo(0, position.y);
      const target = shortcut || region.current?.querySelector<HTMLElement>(`[data-shift-target="${id}"]`);
      target?.focus({ preventScroll: true });
    }
  }, [expandedId, section]);
  useLayoutEffect(() => {
    if (calendar) return;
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
    if (!selected || (!isWorkOpen(selected) && !canOpenHistory(selected, profile.id))) {
      navigate(section, undefined, true);
      return;
    }
    const destination = isWorkOpen(selected) ? 'my-work' : 'history';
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
    if (calendar) {
      if (region.current) calendar.returnToWeek(id);
      return;
    }
    setNotice(id);
    const route = currentRoute.current;
    if (route.section === 'my-work' && (route.recordId === id || (route.recordId === recordId && selected?.id === id)))
      navigate(route.section);
  }
  async function sendDraft(order: BoardOrder, draft: Draft, checklist: string) {
    if (handoffLock.current.has(order.id) || locked || draft.restored) return;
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
        if (!saved || !navigator.onLine || !current || !matchesSavedHandoff(current, checklist)) {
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
    if (accepted && state.change.action === 'submit') completedSubmission(state.change.orderId);
    if (accepted && state.change.taskId && state.change.action !== 'stage') focusWork(state.change.taskId);
  }
  function open(id?: string, fromStrip = false) {
    if (calendar) return calendar.returnToWeek();
    if (id && !expandedId) {
      const stripLeft = fromStrip ? region.current?.querySelector('.mb-active-strip')?.scrollLeft : undefined;
      listPosition.current = { section, y: window.scrollY, id, stripLeft };
    }
    setNotice('');
    navigate(section, id);
  }
  function feedback(inPanel: boolean) {
    return Object.entries(actions.changes).map(([id, state]) => {
      if (calendar && state.change.orderId !== recordId) return null;
      const onSelectedOrder = !!selected && visibleRows.includes(selected) && selected.id === state.change.orderId;
      if (state.status === 'pending' || inPanel !== onSelectedOrder ||
          (state.change.action === 'comment' && onSelectedOrder && !history)) return null;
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

  const handoffWarning = handoffError && <p class="mb-feedback" role="status">{handoffError}{' '}
    <button type="button" class="button" onClick={() => setHandoffError('')}>Закрыть</button></p>;

  if (calendar && !expandedId) {
    const loading = board.online ? 'Загружаем заказ…' : 'Для загрузки заказа требуется подключение.';
    return <div ref={region}>
      {board.error
        ? <p role="alert">{board.error} <button class="button" disabled={!board.online} onClick={() => void board.refresh()}>Обновить</button></p>
        : <p role="status">{board.orders ? 'Заказ недоступен для работы.' : loading}</p>}
      {board.orders && feedback(false)}
    </div>;
  }

  return (
    <div ref={region} class={'mechanic-board' + (history ? ' mb-history' : ' mb-queue') + (expandedId ? ' has-visit' : '') + (calendar ? ' mb-from-calendar' : '')}>
      <div class="mb-board-heading">
        <h1 tabIndex={-1} data-route-heading>
          {title}{history && !expandedId && <span class="mb-list-count" aria-hidden="true">{visibleRows.length}</span>}
          {expandedId && <span class="sr-only"> · {selected?.vehicle}</span>}
        </h1>
        {!history && !expandedId && inWork.length > 0 && <span class="mb-now"><Wrench size={15} aria-hidden="true" />
          В работе <b>{inWork.length}</b></span>}
      </div>
      {board.error && (
        <p class="mb-feedback" role="alert">
          {board.error}{' '}
          <button type="button" class="button" disabled={!board.online} onClick={() => void board.refresh()}>
            Обновить
          </button>
        </p>
      )}
      {feedback(false)}
      {!expandedId && handoffWarning}
      {notice && (
        <p role="status" class="mb-notice">
          Автомобиль передан владельцу.{!history && <> <a href={'#history/' + encodeURIComponent(notice)}>Открыть в истории</a></>}
        </p>
      )}
      {!history && !expandedId && inWork.length > 0 && <section class="mb-active" aria-label="В работе">
        <div class={'mb-active-strip' + (inWork.length > 2 ? ' has-more' : '')}>
          {inWork.map((order, index) => {
            const work = boardWork(order, profile, actions.changes, false);
            return <button key={order.id} type="button" class={'mb-active-card' + (index === 0 ? ' is-recent' : '')}
              data-active-visit={order.id} onClick={() => open(order.id, true)}>
              <span class="mb-active-title"><UserRoundCheck size={16} aria-hidden="true" />
                <strong>{order.vehicle}</strong><ChevronRight size={17} aria-hidden="true" /></span>
              <span class="mb-active-meta">
                {order.colour && <VehicleColour colour={order.colour} />}
                {order.vin && <b><span class="sr-only">VIN </span>…{order.vin.slice(-4)}</b>}
              </span>
              {work.total > 0 ? <Progress done={work.completed} total={work.total} /> : <span>0/0</span>}
            </button>;
          })}
        </div>
      </section>}
      {!board.orders ? (
        !board.error && (
          <p class="shift-hint" role="status">
            {board.online ? 'Загружаем заказы…' : 'Для загрузки заказов требуется подключение.'}
          </p>
        )
      ) : (
        <section class="mb-order-list" aria-label={history ? 'Журнал заказов' : 'Очередь заказов'}>
          <div class="mb-list-header">
            {!history && <h2>Очередь заказов <span class="mb-list-count">{visibleRows.length}</span></h2>}
            {history && <div class="mb-filters">
              <label class="mb-search">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" />
                </svg>
                <input type="search" value={filters.query} placeholder="Авто, VIN или работа" aria-label="Поиск по автомобилю, VIN или работе"
                  onInput={event => changeFilters({ ...filters, query: event.currentTarget.value })} />
              </label>
              <select aria-label="Дата заказа" value={filters.day} onChange={event => changeFilters({ ...filters, day: event.currentTarget.value })}>
                <option value="">Все дни</option>
                {days.map(day => <option value={day} key={day}>{formatOrderDay(day)}</option>)}
                {(hasUndated || filters.day === 'undated') && <option value="undated">Дата не указана</option>}
                {filters.day && filters.day !== 'undated' && !days.includes(filters.day) &&
                  <option value={filters.day}>{formatOrderDay(filters.day)}</option>}
              </select>
              {filtered && <button type="button" class="mb-clear" onClick={() => changeFilters(allDates)}>Сбросить</button>}
            </div>}
          </div>
          {!visibleRows.length && <p class="shift-hint mb-empty">{filtered ? 'Подходящих заказов нет.' : history ? 'История пока пуста.' : 'Заказов пока нет.'}</p>}
          {history && statement.failed && <p class="mb-feedback" role="status">
            Не удалось загрузить личные выплаты. <button class="button" type="button" onClick={statement.refresh}>Повторить</button>
          </p>}
          {history ? [...groups].map(([day, orders]) => <section key={day} class="mb-history-group">
            <h2 class="mb-history-day">{day ? formatOrderDay(day) : 'Дата не указана'} <span>{orders.length}</span></h2>
            {orders.map(order => <MechanicHistoryCard key={order.id} order={order} client={client} ownId={profile.id}
              visit={statements.get(order.id)} statementFailed={statement.failed} statementLoading={!statement.visits && !statement.failed} expanded={expandedId === order.id}
              locked={locked} query={filters.query} open={open}
              related={expandedId === order.id ? (board.orders || []).filter(other => other.id !== order.id && order.related_visit_ids?.includes(other.id)) : []} />)}
          </section>) : visibleRows.map((order) => {
          const expanded = expandedId === order.id;
          const day = orderDay(order);
          const { tasks, taskPending, taskUnknown, completed, total, partial, ownConfirmation, canSubmit } =
            boardWork(order, profile, actions.changes, false);
          const flow = order.vehicle_workflow;
          const returned = wasReturned(order);
          const personal = personalIds.has(order.id);
          const active = personal || flow?.state === 'active' || tasks.some(task => task.status !== 'cancelled' && (
            task.status !== 'pending' || participants(task).some(person => person.status !== 'assigned') ||
            wrappingStages.some(stage => task.stages?.[stage].participants.some(member => member.confirmed_at))));
          const assigned = tasks.some(task => task.status !== 'cancelled' && mine(task, profile.id) === 'assigned');
          const status = returned ? 'Возвращён владельцем' : assigned && !personal ? 'Назначено вам'
            : active ? 'В работе' : tasks.some(task => task.can_check_work) ? 'Доступно' : '';
          const orderChange = actions.changes[order.id];
          const stageChange = actions.changes['stage/' + order.id];
          const stageBusy = stageChange?.status === 'pending';
          const stageLocked = stageBusy || stageChange?.status === 'unknown';
          const waiting = waitingForWork.has(order.id);
          const sending = waiting || (!!orderChange && orderChange.status !== 'rejected');
          const draft = canSubmit && drafts[order.id];
          const checklist = draft || taskPending ? handoffChecklist(tasks, partial) : '';
          const currentDraft = draft && draft.projected === checklist
            ? { ...draft, version: order.version } : draft;
          const preview = expanded ? [] : previewTasks(tasks);
          const omitted = tasks.length - preview.length;
          const panelId = 'mb-works-' + order.id;
          const summaryId = 'mb-summary-' + order.id;
          const sourcePreviewId = 'mb-alfort-' + order.id;
          const alfort = isAlfortSource(order.alfort_source) ? order.alfort_source : undefined;
          const descriptions = [alfort && sourcePreviewId, preview.length > 0 && omitted > 0 && summaryId].filter(Boolean).join(' ');
          return (
            <article class={'mb-card' + (expanded ? ' mb-open' : '') + (personal ? ' is-personal' : '')} key={order.id} data-vehicle-id={order.id}>
              <button
                type="button"
                class="mb-order"
                data-shift-target={order.id}
                aria-expanded={expanded}
                aria-controls={panelId}
                aria-describedby={descriptions || undefined}
                onClick={() => open(expanded ? undefined : order.id)}
              >
                <span class="mb-order-heading">
                  <strong>{personal && <><UserRoundCheck size={20} aria-hidden="true" /><span class="sr-only">Вы участвуете. </span></>}
                    <span>{order.vehicle}</span></strong>
                  {status && <small class={'mb-order-status' + (returned ? ' mb-returned' : active ? ' is-working' : '')}>
                    {active && !returned && <Wrench size={15} aria-hidden="true" />}{status}
                  </small>}
                  {!expanded && <ChevronRight aria-hidden="true" size={18} class="mb-chevron" />}
                  <span class="mb-order-meta">
                    {day ? <span class="mb-date"><CalendarDays size={15} aria-hidden="true" />
                      <time dateTime={day}>{dateLabel(order, day, expanded)}</time></span>
                      : <span>Дата не указана</span>}
                    {order.colour && <VehicleColour colour={order.colour} />}
                    {order.vin && <span class="mb-vin">VIN <b>…{order.vin.slice(-4)}</b></span>}
                    {!expanded && total > 0 && <Progress done={completed} total={total} />}
                  </span>
                </span>
                {!expanded && returned && flow?.return_note && <span class="mb-return-preview">{flow.return_note}</span>}
                {alfort && <AlfortPreview source={alfort} id={sourcePreviewId} />}
                {preview.length > 0 && (
                  <span class="mb-summary">
                    <span class="mb-summary-tasks">
                      {preview.map(task => <span class="mb-summary-task" key={task.id}>{taskName(task)}</span>)}
                    </span>
                    {omitted > 0 && (
                      <span class="mb-summary-more">
                        <span aria-hidden="true">+{omitted}</span>
                        <span class="sr-only" id={summaryId}>{moreWorkLabel(omitted)}</span>
                      </span>
                    )}
                  </span>
                )}
              </button>
              <div id={panelId} hidden={!expanded}>
                {expanded && <div class="mb-panel">
                    {!draft && <>{handoffWarning}{feedback(true)}</>}
                    {order.alfort_source_ambiguous && <p class="mb-history-note">
                      Показана последняя подтверждённая строка GPT ALFORT. Владельцу доступны совпадающие строки.
                    </p>}
                    {alfort && order.source_missing && <p class="mb-history-note">
                      Показана последняя сохранённая строка GPT ALFORT.
                    </p>}
                    {flow?.return_note && <section class="mb-return-note" aria-labelledby={'mb-return-' + order.id}>
                      <h2 id={'mb-return-' + order.id}><Undo2 size={16} aria-hidden="true" />{returned ? 'Комментарий владельца' : 'Комментарий при возврате'}</h2>
                      <p>{flow.return_note}</p>
                    </section>}
                    {!draft && (
                      <>
                        <OrderManagerComment comment={order.manager_comment} />
                        <div class="mb-jobs-heading"><h2>Работы</h2>
                          {total > 0 ? <Progress done={completed} total={total} /> : <span>0/0</span>}
                        </div>
                        <StageControls tasks={tasks} ownId={profile.id} disabled={locked || sending || stageLocked} busy={stageBusy}
                          toggle={(stage, checked) => {
                            if (!handoffLock.current.has(order.id)) void actions.stage(order.id, stage, checked);
                          }} />
                        <ul class="mb-work-list">
                          {tasks.map((task) => {
                            const change = actions.changes[task.id];
                            return (
                              <WorkRow
                                key={task.id}
                                task={task}
                                ownId={profile.id}
                                disabled={locked || sending || stageLocked || change?.status === 'unknown'}
                                stageToggle={(stage, checked) => {
                                  if (!handoffLock.current.has(order.id)) void actions.stage(order.id, stage, checked, task.id);
                                }}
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
                        {!tasks.length && <p class="shift-hint">Нет доступных работ.</p>}
                        <div class="mb-utilities">
                          <details class="mb-photos">
                            <summary><Camera size={17} aria-hidden="true" />Фото</summary>
                            <OrderPhotos key={order.id} client={client} orderId={order.id} upload={order.status === 'published'} offline={locked} />
                          </details>
                          <CommentForm key={order.id} orderId={order.id} comments={order.mechanic_comments}
                            state={actions.changes['comment/' + order.id]} locked={locked}
                            send={note => actions.comment(order.id, note)} retry={actions.retry} />
                          <OrderTimeline compact client={client} orderId={order.id} version={order.version}
                            localEntries={personalEvents(order, profile.id)} />
                        </div>
                        <Instructions order={order} />
                        {alfort && <AlfortDetails source={alfort} />}
                      </>
                    )}
                    {canSubmit &&
                      (currentDraft ? (
                        <HandoffForm
                          order={taskPending ? { ...order, tasks } : order}
                          draft={currentDraft}
                          temporary={temporary}
                          partial={partial}
                          disabled={locked || sending || stageLocked || taskUnknown}
                          offline={!board.online}
                          sending={sending}
                          update={(next) => editDraft(order.id, next)}
                          cancel={() => {
                            editDraft(order.id);
                            setHandoffError('');
                            restoreFocus('[data-submit-vehicle="' + CSS.escape(order.id) + '"]', true);
                          }}
                          confirm={() => void sendDraft(order, currentDraft, checklist)}
                        >
                          {feedback(true)}
                          {board.error && <p role="alert" class="mb-feedback">{board.error}{' '}
                            <button type="button" class="button" disabled={!board.online} onClick={() => void board.refresh()}>Обновить</button>
                          </p>}
                          {waiting && <p class="shift-hint" role="status">Сохраняем отметки. Заказ будет передан после проверки.</p>}
                          {handoffWarning}
                        </HandoffForm>
                      ) : (
                        <div class="mb-command">
                        {!board.online && <p class="mb-offline" role="status"><WifiOff size={16} aria-hidden="true" /> Нет сети. Передача приостановлена.</p>}
                        <button
                          type="button"
                          class="button mb-handoff button-primary"
                          data-submit-vehicle={order.id}
                          disabled={locked || sending || stageLocked || taskUnknown}
                          onClick={() => {
                            setHandoffError('');
                            editDraft(order.id, { version: order.version, note: '',
                              ...(taskPending && { projected: checklist }) });
                          }}
                        >
                          {handoffLabel(partial)}<ArrowRight size={18} aria-hidden="true" />
                        </button>
                        </div>
                      ))}
                    {!canSubmit && !locked && !ownConfirmation && order.tasks.some(task => task.can_check_work) &&
                      <p class="mb-check-hint mb-eligibility">Чтобы передать автомобиль, отметьте своё участие.</p>}
                  </div>}
              </div>
            </article>
          );
        })}
        </section>
      )}
    </div>
  );
}
