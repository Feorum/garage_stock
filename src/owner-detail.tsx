import './owner-detail.css';
import './owner-visit-card.css';
import { qualifies, type GiftOffer } from './owner-gift';
import { useEffect, useLayoutEffect, useState, useRef } from 'preact/hooks';
import { ExecutorMarker } from './executor-marker';
import { dayLabel, instantLabel, isWrappingOperation, participants, primaryTasks, taskName, wasReturned } from './shift-model';
import type { Client } from './workspace-types';
import { TaskPricing } from './owner-pricing';
import { OrderPhotos } from './order-photos';
import { OrderFilm } from './order-film';
import { customerPrice, money } from './pay-model';
import { orderAuthor, ownerServiceTasks, statusText, errorText, intakeAlfortSource, type Money, type OwnerOrder, type OwnerIntake, type Staff, type Mutate } from './owner-model';
import { useOrderFinancials } from './owner-order-financials';
import { OwnerCommercial } from './owner-commercial';
import { Price, SourceReference } from './owner-summary';
import { isAlfortSource } from './alfort-source';
import { workshopOrderDay } from './order-calendar';
import { OwnerOrderHeading, StandardOrderStatus, ownerAmountDue, ownerCustomerTotal } from './owner-order-frame';
import { OrderManagerComment } from './order-manager-comment';
import { OrderPayroll } from './order-payroll';
import { Progress } from './interface';
import { Check, CircleAlert, Clock, Gift, Plus, Undo2, Wrench, X } from 'lucide-preact';
import { OwnerHandoff } from './owner-handoff';
import { useOwnerData, useResource } from './owner-data';
import { MechanicComments, ReviewActions, StageTeam } from './owner-review';
import { canVerify, missingReviewPrices } from './owner-review-model';
import { OwnerReviewPanel } from './owner-review-panel';
import { OrderTimeline } from './order-timeline';
import { OwnerAct } from './owner-act';
import { OrderDocuments } from './service-documents/order-documents';
import { standardOrder } from './service-documents/order';
import { mayLeaveOwnerOrderDraft } from './owner-order-draft-guard';
import { OrderSectionBar, PhotoShortcut, type OrderSection } from './order-section-bar';
import { OwnerOrderNote } from './owner-order-note';
import { confirmOrderDeletion, deleteOrder } from './order-delete';
import { readRpc } from './workspace-rpc';
import { OwnerVisitDistribution } from './owner-visit-distribution';
import { OwnerVisitCustomer } from './owner-visit-customer';

interface DetailProps {
  order: OwnerOrder;
  initialSection?: OrderSection;
  intake?: OwnerIntake;
  staff: Staff[];
  client: Client;
  mutate: Mutate;
  reload: () => Promise<void>;
  edit: (promptGift?: boolean) => void;
  offer: GiftOffer | null;
  omit: () => void;
  deleted: () => void;
  notify: (s: string) => void;
}

function JobPriceList({ order, prices, client, reload, offer }: {
  order: OwnerOrder; prices: Money | null; client: Client; reload(): Promise<Money>; offer: GiftOffer | null;
}) {
  const byJob = new Map((prices?.tasks ?? prices?.items ?? []).map(item => [item.task_id, item]));
  const services = order.tasks.filter(task => !isWrappingOperation(task.work_code));
  if (!services.length) return <p class="muted">Работы пока не добавлены.</p>;
  const rows = services.map(task => {
    const price = byJob.get(task.id);
    return {
      task, price, amount: price ? customerPrice(price) : null,
      catalogue: price?.catalogue_kopeks !== undefined ? price.catalogue_kopeks
        : price?.net_amount == null ? null : Math.round(price.net_amount * 100),
    };
  });
  const active = rows.filter(row => row.task.status !== 'cancelled');
  const total = (column: 'catalogue' | 'amount') => active.reduce<number | null>((sum, row) =>
    sum === null || row[column] === null ? null : sum + row[column], active.length ? 0 : null);
  const display = (amount: number | null) => amount == null ? '—' : money(amount);
  return <div class="order-table-frame">
    <table class="visit-work-prices" aria-label="Работы и цены">
      <thead><tr><th scope="col">Работа</th><th scope="col">Прайс</th><th scope="col">Для клиента</th></tr></thead>
      <tbody>{rows.map(({ task, price, catalogue, amount }) => {
        const cancelled = task.status === 'cancelled';
        return <tr class={cancelled ? 'is-cancelled' : undefined} key={task.id} data-task-id={task.id}>
          <th scope="row">{taskName(task)}
            {!cancelled && offer?.work_code === task.work_code && price?.override_kopeks === 0 &&
              <span class="visit-job-state is-completed"><Gift size={13} aria-hidden="true" />Подарок</span>}
          </th>
          <td>{display(cancelled ? null : catalogue)}</td>
          <td>{!cancelled && price?.private_version != null
            ? <TaskPricing inline editorIcon client={client} taskId={task.id} value={price}
                onSaved={() => window.dispatchEvent(new CustomEvent('garage-order-finance-updated', { detail: order.id }))}
                reload={async () => { await reload(); }} />
            : cancelled ? 'Отменено' : amount != null ? money(amount) : prices ? 'Цена не указана' : '—'}</td>
        </tr>;
      })}</tbody>
      <tfoot><tr><th scope="row">По работам</th><td>{display(total('catalogue'))}</td><td>{display(total('amount'))}</td></tr></tfoot>
    </table>
  </div>;
}

const workStates = {
  completed: { icon: Check, text: 'Готово' }, in_progress: { icon: Wrench, text: 'В работе' },
  blocked: { icon: CircleAlert, text: statusText.blocked }, cancelled: { icon: X, text: statusText.cancelled },
  pending: { icon: Clock, text: statusText.pending },
};

function VisitJobs({ order, done, count, omit }: { order: OwnerOrder; done: number; count: number; omit(): void }) {
  const tasks = ownerServiceTasks(order.tasks);
  return <section class="visit-jobs" aria-label="Состав заказа">
    <div class="order-scope-heading"><h3>Состав работ <span class="visit-count">{count}</span></h3>
      <Progress done={done} total={count} />
    </div>
    {tasks.length ? <ul class="visit-job-list" role="list">
      {tasks.map(task => {
        const { icon: Icon, text } = workStates[task.status as keyof typeof workStates] ?? workStates.pending;
        const people = participants(task).filter(person => task.status !== 'completed' || person.status === 'confirmed');
        const legacyWorker = task.working_name || task.assigned_name;
        return <li class="visit-job" key={task.id} data-task-id={task.id}>
          <span class={'visit-job-icon is-' + task.status}><Icon size={16} aria-hidden="true" /></span>
          <div class="visit-job-info"><strong>{taskName(task)}</strong><StageTeam task={task} showStatus />
            {task.blocker_reason && task.status === 'blocked' && <small>{task.blocker_reason}</small>}
          </div>
          <span class="order-work-people">{people.length > 0 ? people.map(person =>
            <ExecutorMarker key={person.mechanic_id} name={person.name} id={person.mechanic_id} color={person.color} />)
            : legacyWorker ? <span>{legacyWorker}</span> : <small>Пока никого</small>}</span>
          <span class={'visit-job-state is-' + task.status}><Icon size={14} aria-hidden="true" />{text}</span>
        </li>;
      })}
    </ul> : <p class="muted">Работы пока не добавлены.</p>}
    {order.status !== 'cancelled' && <button type="button" class="button button-small visit-text-action" onClick={omit}>
      <Plus size={16} aria-hidden="true" />Добавить пропущенную выполненную работу
    </button>}
  </section>;
}

export function OwnerDetail({
  order,
  initialSection,
  offer,
  intake,
  staff,
  client,
  mutate,
  reload: refreshOrder,
  edit,
  omit,
  deleted,
  notify,
}: DetailProps) {
  const { price, priceError, priceDenied, financials } = useOrderFinancials(client, order);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [cancelVersion, setCancel] = useState<number | null>(null),
    [reason, setReason] = useState('');
  const sending = useRef(false);
  const mounted = useRef(true);
  const deleteRequest = useRef<{ version: number; id: string } | null>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const published = order.status === 'published';
  const cancelling = published && cancelVersion !== null;
  const reload = () => refreshOrder().catch(() => {});
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (cancelling) reasonField.current?.focus();
  }, [cancelling]);
  async function cancel(version: number, note: string) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await mutate('garage_order_action', {
        p_order_id: order.id,
        p_action: 'cancel',
        p_expected_version: version,
        p_note: note,
      });
      setCancel(null);
      notify('Оставшиеся работы отменены.');
      await reload();
    } catch (err) {
      setError(errorText(err));
      await reload();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  async function remove() {
    if (sending.current || !confirmOrderDeletion(order.vehicle, !!alfort)) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      if (deleteRequest.current?.version !== order.version) {
        deleteRequest.current = { version: order.version, id: crypto.randomUUID() };
      }
      await deleteOrder(client, order.id, false, order.version, deleteRequest.current.id, !!alfort);
      window.dispatchEvent(new Event('garage-orders-changed'));
      if (mounted.current) deleted();
    } catch (failure) {
      if (mounted.current) {
        setError(errorText(failure));
        await reload();
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const canEdit = published || order.status === 'closed' || order.tasks.some(task => task.status === 'completed');
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const refresh = () => setOnline(navigator.onLine);
    window.addEventListener('offline', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.removeEventListener('offline', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);
  const currentTasks = primaryTasks(order.tasks).filter(task => task.status !== 'cancelled');
  const completed = currentTasks.filter(task => task.status === 'completed').length;
  const workflow = order.vehicle_workflow;
  const verifying = canVerify(order);
  const rates = useResource(useOwnerData().prices);
  const missingPrice = verifying && !!missingReviewPrices(order, rates.data?.get(order.id)?.tasks).length;
  const returned = wasReturned(order);
  const canReturn = workflow?.can_return;
  const handoffAuthor = staff.find(person => person.id === workflow?.handed_by)?.name || workflow?.holder_name;
  const handoffNote = workflow?.handoff_note?.trim();
  const handoffInComments = handoffNote && order.mechanic_comments?.some(comment => comment.note.trim() === handoffNote);
  const handoff = <OwnerHandoff order={order} />;
  const canOfferGift = published && offer && qualifies(
    offer,
    order.vehicle_group_code,
    order.tasks.filter((task) => task.status !== 'cancelled' && !isWrappingOperation(task.work_code)).map((task) => task.work_code || ''),
  ) && price && !price.tasks?.some((item) => item.work_code === offer.work_code && item.override_kopeks === 0);
  const payrollLink = location.hash === '#orders/' + encodeURIComponent(order.id) + '/payroll';
  const firstSection = initialSection ?? (payrollLink ? 'payroll' : 'overview');
  const [section, setSection] = useState<OrderSection>(firstSection);
  const [visited, setVisited] = useState<Set<OrderSection>>(() => new Set([firstSection]));
  const [photoCount, setPhotoCount] = useState<number>();
  const panel = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const documents = useRef<HTMLDivElement>(null);
  const visitReference = useRef<HTMLElement>(null);
  const creation = order.owner_creation;
  const [documentPending, setDocumentPending] = useState(false);
  const showDocuments = order.status !== 'cancelled' && creation?.documents_enabled !== false;
  const sections: OrderSection[] = ['overview', 'prices', 'payroll'];
  if (canEdit) sections.push('edit');
  sections.push('photos');
  if (showDocuments) sections.push('documents');

  async function toggleDocuments() {
    setDocumentPending(true);
    try {
      await readRpc(client, 'garage_set_owner_visit_documents', { p_order_id: order.id, p_enabled: !showDocuments });
      await refreshOrder();
    } catch (reason) {
      notify(errorText(reason));
    } finally {
      setDocumentPending(false);
    }
  }

  function choose(next: OrderSection) {
    if (section === 'documents' && next !== section && !mayLeaveOwnerOrderDraft()) return;
    if (next === 'edit') return edit();
    setSection(next);
    setVisited(prev => new Set([...prev, next]));
  }
  function showPhotos() {
    choose('photos');
    requestAnimationFrame(() => panel.current?.focus());
  }
  function closeAct(message?: string) {
    const wasVisible = documents.current?.hidden === false;
    setVisited(previous => {
      const next = new Set(previous);
      next.delete('documents');
      return next;
    });
    setSection(current => current === 'documents' ? 'overview' : current);
    if (message) notify(message);
    if (wasVisible) requestAnimationFrame(() => {
      sheet.current?.querySelector<HTMLButtonElement>('.order-section-bar button[aria-pressed="true"]')?.focus();
    });
  }
  const sourceChanged = order.source_changed || intake?.source_changed;
  const alfort = isAlfortSource(order.alfort_source) ? order.alfort_source : undefined;
  const alfortIntake = intakeAlfortSource(intake) ? intake : undefined;
  const place = !order.alfort_source_ambiguous && typeof alfort?.location === 'string' ? alfort.location.trim() : null;
  const sourceMissing = order.source_missing || intake?.source_missing;
  const sourceAmbiguous = order.alfort_source_ambiguous || (alfortIntake?.row_numbers?.length ?? 0) > 1;
  function compareSource() {
    const reference = visitReference.current?.querySelector('details');
    if (!reference) return;
    reference.open = true;
    reference.querySelector('summary')?.focus();
    reference.scrollIntoView({ block: 'nearest' });
  }
  return <article class="owner-order-detail order-sheet owner-visit-card" aria-label={'Заказ ' + order.vehicle} ref={sheet}>
      <OwnerOrderHeading vehicle={order.vehicle} status={<StandardOrderStatus order={order} missingPrice={missingPrice} />}
        vin={order.vin} colour={order.colour} place={place} date={order.planned_date || order.due_date || workshopOrderDay(order.closed_at)}
        done={completed} count={currentTasks.length} total={ownerAmountDue(order, price)} priceLoading={!price && !priceError} />
      <OrderSectionBar sections={sections} selected={section} change={choose} payrollLabel="Расчёт механиков" photoCount={photoCount} />
      <div class="order-section-body order-overview" hidden={section !== 'overview'}>
        {returned && <section class="order-return-note">
          <h3><Undo2 size={16} aria-hidden="true" />Возвращён владельцем</h3>
          <p>{workflow?.return_note || 'Причина возврата не указана.'}</p>
        </section>}
        {(sourceChanged || sourceMissing || sourceAmbiguous) && <div class="owner-visit-source-warning">
          <CircleAlert size={18} aria-hidden="true" />
          <div>
            {sourceMissing ? <p>Строки больше нет в подключённой таблице. Сохранённый заказ остаётся в приложении.</p>
              : sourceChanged && <p>{intake?.owner_managed || order.owner_managed
                ? 'Текст таблицы изменился после проверки владельцем. Выбранные работы сохранены.'
                : 'Текст таблицы менеджеров изменился. Проверьте актуальную заявку перед редактированием заказа.'}</p>}
            {sourceAmbiguous && <p>Для заказа найдено несколько строк GPT ALFORT. Механики видят последнюю подтверждённую строку.</p>}
          </div>
          {(alfort || alfortIntake) && <button class="visit-text-action" type="button" onClick={compareSource}>Сравнить</button>}
        </div>}
        {order.wrapping_needs_review && <p class="notice" role="alert">
          Требуется сверка прежних отметок подготовки и загрева. Проверьте состав работ и исполнителей до закрытия заказа.
        </p>}
        {verifying && <OwnerReviewPanel client={client} order={order} active={section === 'overview'} online={online}
          showPrices={() => choose('prices')} notify={notify} />}
        {!verifying && canReturn && <section class="owner-visit-handoff">
          {handoff}
          {workflow?.unfinished_count ? <div>
            <h3>Осталось работ · {workflow.unfinished_count}</h3>
            <ul>{currentTasks.filter(task => task.status !== 'completed').map(task =>
              <li key={task.id}>{taskName(task)} · {statusText[task.status] || task.status}</li>)}</ul>
          </div> : null}
          <ReviewActions client={client} order={order} current={online}
            refresh={message => { if (message) notify(message); void reload(); }} />
        </section>}
        <div class="owner-visit-split">
          <div class="owner-visit-main">
            <VisitJobs order={order} done={completed} count={currentTasks.length} omit={omit} />
            <footer class="order-sheet-footer">
              <OrderTimeline client={client} orderId={order.id} version={order.version}>
                {(verifying || !canReturn) && workflow &&
                  (workflow.handoff_tasks?.length || workflow.handoff_note || workflow.return_note) ? handoff : null}
              </OrderTimeline>
              {cancelling && <form onSubmit={e => { e.preventDefault(); if (reason.trim()) cancel(cancelVersion, reason.trim()); }}>
                <fieldset disabled={busy}>
                  <legend>Отмена заказа</legend>
                  <label>Причина<textarea ref={reasonField} required maxLength={2000} value={reason} onInput={e => setReason(e.currentTarget.value)} /></label>
                  <p>Оставшиеся работы будут отменены. Выполненные сохранятся в истории.</p>
                  {cancelVersion !== order.version && <button type="button" class="button" onClick={() => setCancel(order.version)}>Проверить актуальную версию</button>}
                  <div class="button-row">
                    <button class="button" disabled={cancelVersion !== order.version} type="submit">Подтвердить отмену</button>
                    <button type="button" class="button" onClick={() => {
                      setCancel(null);
                  requestAnimationFrame(() => {
                    const disclosure = cancelButton.current?.closest('details');
                    if (disclosure) disclosure.open = true;
                    cancelButton.current?.focus();
                  });
                    }}>Оставить без изменений</button>
                  </div>
                </fieldset>
              </form>}
              {error && <p role="alert">{error}</p>}
              <div class="order-footer-actions">
                <PhotoShortcut open={showPhotos} />
                <details class="visit-other-actions">
                  <summary>Другие действия</summary>
                  {published && <button ref={cancelButton} type="button" class="order-cancel-link" disabled={busy || cancelling}
                    onClick={() => { setCancel(order.version); setReason(''); }}>Отменить заказ</button>}
                  <button type="button" class="order-cancel-link" disabled={busy || cancelling}
                    onClick={() => void remove()}>Удалить заказ</button>
                </details>
              </div>
            </footer>
          </div>
          <aside class="owner-visit-aside" aria-label="Сводка визита">
            <section class="owner-visit-box" ref={visitReference}>
              <h3>Визит</h3>
              <dl class="visit-value-list">
                <div><dt>Источник</dt><dd>{alfort || alfortIntake ? 'GPT ALFORT' : creation?.intake_source === 'manager'
                  ? 'Менеджеры' : order.source_name || orderAuthor(order)}</dd></div>
                {(order.manager_label || order.source === 'manager') && <div><dt>Менеджер</dt><dd>{order.manager_label || 'Не указан'}</dd></div>}
                {order.vehicle_group_name && order.vehicle_group_code !== 'UNLISTED' && <div><dt>Группа</dt><dd>{order.vehicle_group_name}</dd></div>}
                <div><dt>План</dt><dd>{order.planned_date ? dayLabel(order.planned_date) : 'Не указан'}</dd></div>
                {order.due_date && <div><dt>Срок</dt><dd>{dayLabel(order.due_date)}</dd></div>}
                {creation && <>
                  <div><dt>Тип заказа</dt><dd>{creation.mode === 'standard' ? 'Стандарт' : creation.mode === 'grey' ? 'Серый' : 'Кастомный'}</dd></div>
                  <div><dt>Команда</dt><dd>{staff.filter(person => creation.crew.includes(person.id)).map(person => person.name).join(', ') || 'Не назначена'}</dd></div>
                  {!creation.released && <div><dt>Назначение</dt><dd>Черновик</dd></div>}
                </>}
                {order.priority === 'urgent' || order.priority === 'high'
                  ? <div><dt>Приоритет</dt><dd>{order.priority === 'urgent' ? 'Срочный' : 'Высокий'}</dd></div> : null}
              </dl>
              {(alfort || alfortIntake) && <SourceReference intake={alfortIntake} alfortSource={alfort} />}
              {creation?.mode === 'grey' && order.status !== 'cancelled' && <button class="button" type="button"
                disabled={documentPending} onClick={() => void toggleDocuments()}>
                {showDocuments ? 'Отключить документы' : 'Включить документы'}
              </button>}
            </section>
            {creation && <OwnerVisitCustomer key={creation.customer_id} client={client} id={creation.customer_id} />}
            <OrderManagerComment comment={order.manager_comment} owner />
            <MechanicComments order={order} />
            {handoffNote && !handoffInComments && <section class="owner-visit-box">
              <h3>Комментарий при передаче</h3>
              <p>{handoffAuthor && <strong>{handoffAuthor} </strong>}
                {workflow?.handed_at && <time dateTime={workflow.handed_at}>{instantLabel(workflow.handed_at)}</time>}
              </p>
              <p class="order-detail-instructions">{handoffNote}</p>
            </section>}
            {order.instructions && order.instructions !== order.manager_comment &&
              !(order.instructions_from_manager && order.manager_comment_updated_at) &&
              <section class="owner-visit-box"><h3>Указания для команды</h3><p class="order-detail-instructions">{order.instructions}</p></section>}
            <OwnerOrderNote client={client} orderId={order.id} />
          </aside>
        </div>
      </div>
      <div class="order-section-body" hidden={section !== 'prices'}>
        <div class="owner-visit-split">
          <div class="owner-visit-main">
            <section class="owner-price-section" aria-label="Прайс">
              <h3>Стоимость работ</h3>
              <JobPriceList order={order} prices={price} client={client} reload={financials} offer={offer} />
              {priceError ? <p role="alert">Не удалось загрузить стоимость работ.{' '}
                <button type="button" class="button" onClick={() => void financials().catch(() => {})}>Повторить расчёт</button>
              </p> : !price && <p role="status">Загружаем стоимость работ…</p>}
              {canOfferGift && <div class="button-row owner-price-actions">
                <button type="button" class="button visit-text-action" onClick={() => edit(true)}><Gift size={16} aria-hidden="true" />
                  Выбрать подарок для клиента
                </button>
              </div>}
            </section>
            {visited.has('prices') && <OrderFilm key={'film-' + order.id} client={client} orderId={order.id} orderVersion={order.version} mutate={mutate} notify={notify} />}
          </div>
          <aside class="owner-visit-aside" aria-label="Сводка стоимости">
            {creation && price && <section class="owner-visit-box">
              <h3>Сумма для клиента</h3>
              <dl class="visit-value-list">
                <div><dt>Базовая сумма</dt><dd>{ownerCustomerTotal(price) == null ? 'Не определена' : money(ownerCustomerTotal(price)!)}</dd></div>
                <div><dt>Надбавка 20%</dt><dd>{creation.mode === 'grey' ? 'Не начисляется'
                  : price.effective_tax_kopeks == null ? 'Не определена' : money(price.effective_tax_kopeks)}</dd></div>
                <div><dt>К оплате</dt><dd>{price.effective_gross_kopeks == null ? 'Не определена' : money(price.effective_gross_kopeks)}</dd></div>
              </dl>
            </section>}
            {price && (price.commercial && order.status !== 'cancelled'
              ? <OwnerCommercial client={client} orderId={order.id} terms={price.commercial} summary={creation ? undefined : price}
                  refresh={async () => { await refreshOrder(); await financials(); }} />
              : !creation && <div class="owner-visit-box"><Price value={price} /></div>)}
          </aside>
        </div>
      </div>
      {visited.has('payroll') && <div hidden={section !== 'payroll'} class="order-section-body">
        {creation && <OwnerVisitDistribution client={client} order={order} base={ownerCustomerTotal(price)} refresh={refreshOrder} />}
        <OrderPayroll key={creation ? order.version : order.id} order={order} staff={staff} client={client} mutate={mutate} />
      </div>}
      {visited.has('photos') && <div hidden={section !== 'photos'} class="order-section-body" ref={panel} tabIndex={-1}>
        <OrderPhotos key={order.id} client={client} orderId={order.id} upload={published} initialLoad gallery onCount={setPhotoCount} />
      </div>}
      {showDocuments && visited.has('documents') && <div hidden={section !== 'documents'} class="order-section-body" ref={documents}>
        {priceDenied ? <p role="alert">Нет доступа к документам. Войдите как владелец.</p>
          : <OrderDocuments key={order.id} active={section === 'documents'} client={client}
          order={standardOrder(order, price)} loading={!price} priceError={priceError} retryPrices={() => void financials().catch(() => {})}>
          {order.status === 'closed' && !creation &&
            <OwnerAct order={order} client={client} price={price} refreshOrder={refreshOrder} refreshPrice={financials} close={closeAct} />}
        </OrderDocuments>}
      </div>}
    </article>;
}
