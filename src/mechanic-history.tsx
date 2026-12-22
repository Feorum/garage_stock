import { Camera, ChevronDown, Clock3 } from 'lucide-preact';
import { AlfortDetails } from './alfort-source-view';
import { isAlfortSource } from './alfort-source';
import { SavedComments } from './mechanic-comment';
import type { BoardOrder } from './mechanic-board-model';
import { Instructions, VisitPeople } from './mechanic-vehicle';
import type { StatementVisit } from './my-earnings-model';
import { formatOrderDay, newestFirst } from './order-calendar';
import { OrderManagerComment } from './order-manager-comment';
import { OrderPhotos } from './order-photos';
import { OrderTimeline, type TimelineEntry } from './order-timeline';
import { money } from './pay-model';
import {
  dayLabel, historyOrderDate, instantLabel, legacyStageParticipants, matchingWork, participants, primaryTasks, stageLabel,
  taskName, taskParticipationAt, wasReturned, wrappingStages, type Participant, type Task,
} from './shift-model';
import type { Client } from './workspace-types';

const carColours: Record<string, string> = {
  белый: '#fff', черный: '#1e2329', серый: '#78818d', серебристый: '#bac3cb',
  синий: '#305f9e', голубой: '#62a1cc', красный: '#bd3b3e', зеленый: '#416c48',
  коричневый: '#856454', бежевый: '#c4ae88', золотой: '#aa823c', оранжевый: '#d9703c',
};

export function VehicleColour({ colour }: { colour: string }) {
  const tone = carColours[colour.trim().toLocaleLowerCase('ru-RU').replaceAll('ё', 'е')] || '#a2aab5';
  return <span class="mb-car-colour"><i aria-hidden="true" style={{ backgroundColor: tone }} />{colour}</span>;
}

function historyStatus(order: BoardOrder) {
  if (order.alfort_sheet_history) return { text: 'Завершён по таблице', tone: 'ready' };
  if (order.status === 'closed') return { text: 'Закрыт', tone: 'ready' };
  if (order.status === 'cancelled') return { text: 'Отменён', tone: 'neutral' };
  if (wasReturned(order)) return { text: 'Возвращён', tone: 'returned' };
  if (order.vehicle_workflow?.state === 'review') return { text: 'На проверке', tone: 'review' };
  return { text: 'В работе', tone: 'work' };
}

interface Operation { label: string; people: Participant[] }
function historyOperations(task: Task): Operation[] {
  const confirmed = participants(task).filter(person => person.status === 'confirmed');
  const main = { label: task.stages ? 'Оклейка' : '', people: confirmed };
  const stages = wrappingStages.flatMap(stage => {
    const people = task.stages?.[stage].participants;
    return people?.length ? [{ label: stageLabel[stage], people }] : [];
  });
  return [...stages, main];
}

function personalWork(order: BoardOrder, ownId: string) {
  const mine = (operation: Operation) => operation.people.some(person => person.mechanic_id === ownId);
  const own: { task: Task; operations: Operation[] }[] = [];
  const other: typeof own = [];
  const sorted = primaryTasks(order.tasks).sort((a, b) => newestFirst(taskParticipationAt(a, ownId), taskParticipationAt(b, ownId)));
  for (const task of sorted) {
    const operations = historyOperations(task);
    const personal = operations.filter(mine);
    if (personal.length) own.push({ task, operations: personal });
    const remaining = operations.filter(operation => !mine(operation));
    if (remaining.length) other.push({ task, operations: remaining });
  }
  return { own, other };
}

function WorkDetails({ rows, ownId, concise }: { rows: ReturnType<typeof personalWork>['own']; ownId: string; concise?: boolean }) {
  return <span class={concise ? 'mb-history-preview' : 'mb-history-work'}>
    {rows.flatMap(({ task, operations }) => operations.map(({ label, people }) =>
      <span class={concise ? 'mb-summary-task' : 'mb-history-operation'} key={task.id + '/' + label}>
        <span class="mb-work-name">{taskName(task)}{label && ' · ' + label}</span>
        {people.length > 0 && <span class={'mb-participation is-' + (people.some(person => person.mechanic_id === ownId) ? 'own' : 'peer')}>
          <VisitPeople people={people} ownId={ownId} />
        </span>}
      </span>))}
  </span>;
}

function PersonalFigures({ visit, expanded, failed, loading }: { visit?: StatementVisit; expanded?: boolean; failed: boolean; loading: boolean }) {
  const accrued = visit?.accruedKopeks ?? null;
  const paid = visit?.paidKopeks ?? null;
  const balance = visit?.balanceKopeks ?? null;
  const last = visit?.payouts[0]?.paid_on;
  const payment = loading ? 'Загружаем…' : paid !== null ? money(paid) : failed ? 'Сумма уточняется' : visit?.markedOn ? 'Выплата ожидается' : 'Нет отметки';
  return <span class={'mb-personal-figures' + (expanded ? ' is-expanded' : '')}>
    <span><span>{expanded ? 'Вам за автомобиль' : 'Начислено вам'}</span><b>{loading ? 'Загружаем…' : accrued === null ? 'Сумма уточняется' : money(accrued)}</b></span>
    <span><span>Выплачено</span><b class={paid !== null ? 'is-confirmed' : undefined}>{payment}</b></span>
    {expanded && balance !== null && <span><span>{balance < 0 ? 'Выдано сверх начисления' : 'Остаток'}</span><b>{money(Math.abs(balance))}</b></span>}
    {expanded && last && <span class="mb-last-payout">Последняя выплата · <time dateTime={last}>{dayLabel(last)}</time></span>}
  </span>;
}

export function personalEvents(order: BoardOrder, ownId: string): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const task of primaryTasks(order.tasks)) {
    const personal = participants(task).find(person => person.mechanic_id === ownId && person.status === 'confirmed');
    if (personal?.confirmed_at) entries.push({ label: 'Ваша отметка · ' + taskName(task), time: personal.confirmed_at, participation: true });
    for (const stage of wrappingStages) {
      const time = task.stages?.[stage].participants.find(person => person.mechanic_id === ownId)?.confirmed_at;
      if (time) entries.push({ label: stageLabel[stage] + ' · ' + taskName(task), time, participation: true });
    }
  }
  for (const stage of wrappingStages) {
    for (const person of legacyStageParticipants(order, stage)) {
      if (person.mechanic_id === ownId && person.confirmed_at) {
        entries.push({ label: stageLabel[stage], time: person.confirmed_at });
      }
    }
  }
  for (const comment of order.mechanic_comments ?? []) {
    entries.push({ label: 'Отправлен комментарий', time: comment.created_at });
  }
  const flow = order.vehicle_workflow;
  if (flow?.handed_at) entries.push({ label: 'Передан владельцу', time: flow.handed_at });
  if (flow?.returned_at) entries.push({ label: 'Возвращён в работу', time: flow.returned_at });
  return entries;
}

export function MechanicHistoryCard({ order, client, ownId, visit, statementFailed, statementLoading, expanded, locked, query, related, open }: {
  order: BoardOrder;
  client: Client;
  ownId: string;
  visit?: StatementVisit;
  statementFailed: boolean;
  statementLoading: boolean;
  expanded: boolean;
  locked: boolean;
  query: string;
  related: BoardOrder[];
  open(id?: string): void;
}) {
  const { own, other } = personalWork(order, ownId);
  const legacy = wrappingStages.map(stage => ({ label: stageLabel[stage], people: legacyStageParticipants(order, stage) }))
    .filter(item => item.people.length);
  const ownLegacy = legacy.filter(item => item.people.some(person => person.mechanic_id === ownId));
  const otherLegacy = legacy.filter(item => !ownLegacy.includes(item));
  const legacyMarks = (marks: Operation[], personal: boolean) => marks.map(({ label, people }) =>
    <span class="mb-history-operation" key={label}>
      <span>{label}</span>
      <span class={'mb-participation is-' + (personal ? 'own' : 'peer')}><VisitPeople people={people} ownId={ownId} /></span>
    </span>);
  const { day, timestamp, handed } = historyOrderDate(order, ownId);
  const status = historyStatus(order);
  const alfort = isAlfortSource(order.alfort_source) ? order.alfort_source : undefined;
  const matched = matchingWork(order, query);
  const flow = order.vehicle_workflow;
  const events = personalEvents(order, ownId);
  const panelId = 'mb-works-' + order.id;
  return <article class={'mb-card mb-history-card' + (expanded ? ' mb-open' : '')} data-vehicle-id={order.id}>
    <button class="mb-order mb-history-order" type="button" aria-expanded={expanded} aria-controls={panelId}
      data-shift-target={order.id} onClick={() => open(expanded ? undefined : order.id)}>
      <span class="mb-history-title"><strong>{order.vehicle}</strong>
        <span class={'mb-history-status is-' + status.tone}>{status.text}</span>
        <ChevronDown size={18} class="mb-chevron" aria-hidden="true" />
      </span>
      <span class="mb-history-meta">
        {order.colour && <VehicleColour colour={order.colour} />}
        {order.vin && <span class="mb-vin">VIN …{order.vin.slice(-4)}</span>}
      </span>
      {!expanded && <><WorkDetails rows={own} ownId={ownId} concise />{legacyMarks(ownLegacy, true)}</>}
      {!expanded && matched.length > 0 && <span class="mb-history-match">Совпавшая работа · {matched.join(', ')}</span>}
      <span class="mb-history-meta">
        {timestamp && <Clock3 size={15} aria-hidden="true" />}
        {day && <time class={expanded ? undefined : 'sr-only'} dateTime={day}>{formatOrderDay(day)}</time>}
        {timestamp
          ? <span>{handed ? 'Передан Виталию' : 'Ваша отметка'} в <time dateTime={timestamp}>{instantLabel(timestamp).slice(-5)}</time></span>
          : !day && <span>Дата не указана</span>}
      </span>
      {!expanded && <PersonalFigures visit={visit} failed={statementFailed} loading={statementLoading} />}
    </button>
    <div id={panelId} hidden={!expanded}>
      {expanded && <div class="mb-panel mb-history-panel">
        <PersonalFigures visit={visit} failed={statementFailed} loading={statementLoading} expanded />
        <section>
          <h2>Моё участие</h2>
          <WorkDetails rows={own} ownId={ownId} />
          {legacyMarks(ownLegacy, true)}
          {!own.length && !ownLegacy.length && <p class="mb-history-note">Нет личных отметок.</p>}
        </section>
        <details>
          <summary>Остальные работы</summary>
          <WorkDetails rows={other} ownId={ownId} />
          {legacyMarks(otherLegacy, false)}
          {!other.length && !otherLegacy.length && <p class="mb-history-note">
            {order.alfort_sheet_history ? 'Работы сохранены в данных GPT ALFORT.' : 'Нет других работ.'}
          </p>}
        </details>
        <OrderManagerComment comment={order.manager_comment} />
        {flow?.handoff_note && <details>
          <summary>Комментарий при передаче</summary>
          <p class="mb-history-note">{flow.handoff_note}</p>
        </details>}
        {flow?.return_note && <details>
          <summary>Комментарий при возврате</summary>
          <p class="mb-history-note">{flow.return_note}</p>
        </details>}
        {!!order.mechanic_comments?.length && <details>
          <summary>Мои комментарии</summary>
          <SavedComments comments={order.mechanic_comments} />
        </details>}
        <Instructions order={order} />
        {order.alfort_sheet_history ? <p class="mb-history-note">Готовность отмечена в GPT ALFORT.</p>
          : <>
            <OrderTimeline client={client} orderId={order.id} version={order.version} title="События заказа" localEntries={events} />
            <details class="mb-photos">
              <summary><Camera size={17} aria-hidden="true" />Фото</summary>
              <OrderPhotos key={order.id} client={client} orderId={order.id} upload={order.status === 'published'} offline={locked} />
            </details>
          </>}
        {alfort && <AlfortDetails source={alfort} />}
        {related.length > 0 && <nav class="mb-related" aria-label="Другие визиты автомобиля">
          {related.map(other => {
            const otherDay = historyOrderDate(other, ownId).day;
            return <a key={other.id} href={'#history/' + encodeURIComponent(other.id)}
              onClick={event => {
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                open(other.id);
              }}>Другой визит · {otherDay ? dayLabel(otherDay) : 'Дата не указана'} <ChevronDown size={16} aria-hidden="true" /></a>;
          })}
        </nav>}
      </div>}
    </div>
  </article>;
}
