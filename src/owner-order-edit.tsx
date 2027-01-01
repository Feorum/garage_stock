import type { ComponentProps } from 'preact';
import { isAlfortSource } from './alfort-source';
import { workshopOrderDay } from './order-calendar';
import { OrderEditor } from './owner-editor';
import { OrderJobPrices } from './owner-job-prices';
import type { OwnerIntake, OwnerOrder } from './owner-model';
import { OwnerCommercial } from './owner-commercial';
import { useOrderFinancials } from './owner-order-financials';
import { mayLeaveOwnerOrderDraft } from './owner-order-draft-guard';
import { OwnerOrderHeading, StandardOrderStatus, ownerAmountDue } from './owner-order-frame';
import { OrderSectionBar, type OrderSection } from './order-section-bar';
import { primaryTasks } from './shift-model';
import './owner-order-edit.css';

type Props = Omit<ComponentProps<typeof OrderEditor>, 'seed' | 'quoteRevision'> & {
  order: OwnerOrder;
  intake?: OwnerIntake;
  promptGift: boolean;
  refreshOrder(): Promise<void>;
  notify(message: string): void;
  openSection(section: OrderSection): void;
};

export function OwnerOrderEdit({ order, intake, promptGift, refreshOrder, notify, openSection, ...editor }: Props) {
  const { price, priceError, financials } = useOrderFinancials(editor.client, order);
  const priceVersions = (price?.tasks || price?.items || [])
    .map(item => `${item.task_id}:${item.private_version}`).sort().join(',');
  const primary = primaryTasks(order.tasks).filter(task => task.status !== 'cancelled');
  const sections: OrderSection[] = ['overview', 'prices', 'payroll', 'edit', 'photos'];
  if (order.status !== 'cancelled' && order.owner_creation?.documents_enabled !== false) sections.push('documents');
  const source = isAlfortSource(order.alfort_source) && !order.alfort_source_ambiguous ? order.alfort_source : undefined;
  const place = typeof source?.location === 'string' ? source.location.trim() : null;

  return <section class="owner-order-edit owner-order-detail order-sheet owner-visit-card" aria-label="Изменить заказ">
    <OwnerOrderHeading vehicle={order.vehicle} status={<StandardOrderStatus order={order} />} vin={order.vin}
      colour={order.colour} date={order.planned_date || order.due_date || workshopOrderDay(order.closed_at)} place={place}
      done={primary.filter(task => task.status === 'completed').length} count={primary.length}
      total={ownerAmountDue(order, price)} priceLoading={!price && !priceError} />
    <OrderSectionBar sections={sections} selected="edit" payrollLabel="Расчёт механиков" change={section => {
      if (section !== 'edit' && mayLeaveOwnerOrderDraft()) openSection(section);
    }} />
    {order.status === 'published' && <OrderEditor {...editor} seed={{ mode: 'edit', order, intake, promptGift }} quoteRevision={priceVersions} />}
    <section class="owner-order-detail owner-edit-financials owner-visit-box" aria-label="Цены и начисления">
      <h3>Цены и начисления</h3>
      {priceError ? <p role="alert">
        Не удалось загрузить стоимость работ.{' '}
        <button type="button" class="button" onClick={() => void financials().catch(() => {})}>Повторить расчёт</button>
      </p> : !price && <p role="status">Загружаем стоимость работ…</p>}
      {price?.commercial && order.status !== 'cancelled' && <OwnerCommercial client={editor.client} orderId={order.id}
        terms={price.commercial} refresh={async () => { await refreshOrder(); await financials(); }} />}
      <OrderJobPrices order={order} staff={editor.staff} client={editor.client}
        price={price} refreshPrice={financials} mutate={editor.mutate}
        reload={() => refreshOrder().catch(() => {})} notify={notify} />
    </section>
  </section>;
}
