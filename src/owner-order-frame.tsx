import { CalendarDays, CircleAlert, CircleCheck, Clock, MapPin, Undo2, Wrench } from 'lucide-preact';
import type { ComponentChildren } from 'preact';
import { maskedVin } from './dashboard-order-table';
import { Progress, Status } from './interface';
import { orderPhase, type Money, type OwnerOrder } from './owner-model';
import { money } from './pay-model';
import { dayLabel, wasReturned } from './shift-model';

export function ownerCustomerTotal(price: Money | null) {
  return price?.commercial?.agreed_total_kopeks ?? price?.agreed_total_kopeks ?? price?.effective_total_kopeks ??
    (price?.effective_total_kopeks === undefined && price?.status === 'priced' && price.net_amount != null
      ? Math.round(price.net_amount * 100) : null);
}

export function ownerAmountDue(order: OwnerOrder, price: Money | null) {
  return order.owner_creation ? price?.effective_gross_kopeks ?? null : ownerCustomerTotal(price);
}

const colourSwatches: Record<string, string> = {
  'белый': '#f5f7f8', 'чёрный': '#313a49', 'черный': '#313a49', 'серый': '#929eae',
  'серебристый': '#b3bdc7', 'бежевый': '#bfa17e', 'синий': '#416892', 'голубой': '#88a7be',
  'красный': '#af514a', 'зелёный': '#698172', 'зеленый': '#698172', 'коричневый': '#846b58',
};

function OrderLocation({ place }: { place?: string | null }) {
  return <span><MapPin size={15} aria-hidden="true" />{place || 'Место не указано'}</span>;
}

export function OwnerOrderHeading({ vehicle, status, vin, colour, place, date, done, count, total, custom, priceLoading }: {
  vehicle: string; status: ComponentChildren; vin?: string; colour?: string; place?: string | null;
  date?: string | null; done: number | null; count: number; total: number | null; custom?: boolean; priceLoading?: boolean;
}) {
  const swatch = colour && colourSwatches[colour.trim().toLocaleLowerCase('ru-RU')];
  return <header class="owner-visit-heading">
    <div>
      <div class="order-detail-head"><h2>{vehicle}</h2>{status}{custom && <small class="muted">Кастомный</small>}</div>
      <div class="owner-visit-meta">
        {vin && <span class="owner-visit-vin">{maskedVin(vin)}</span>}
        {colour && <span><i class="owner-visit-colour" aria-hidden="true" style={swatch ? { background: swatch } : undefined} />{colour}</span>}
        <OrderLocation place={place} />
        {date && <span><CalendarDays size={15} aria-hidden="true" /><time dateTime={date}>{dayLabel(date)}</time></span>}
      </div>
    </div>
    <div class="owner-visit-totals">
      {count > 0 && <div class={done === count ? 'owner-visit-progress is-complete' : 'owner-visit-progress'}>
        <small>Выполнено</small>{done === null ? <span class="muted">Не указано</span> : <Progress done={done} total={count} />}
      </div>}
      <div class="owner-visit-total"><small>Для клиента</small><strong>{total == null
        ? priceLoading ? 'Загрузка…' : 'Не указано'
        : money(total)}</strong></div>
    </div>
  </header>;
}

export function StandardOrderStatus({ order, missingPrice = false }: { order: OwnerOrder; missingPrice?: boolean }) {
  const phase = orderPhase(order);
  if (order.status === 'published' && order.vehicle_workflow?.state === 'review') {
    return <Status tone="attention" icon={CircleAlert}>{missingPrice ? 'Уточнить цену'
      : order.vehicle_workflow.unfinished_count ? 'С остатком' : 'На проверке'}</Status>;
  }
  if (wasReturned(order)) return <Status tone="returned" icon={Undo2}>Возврат</Status>;
  if (phase.tone === 'active') return <Status tone="work" icon={Wrench}>{phase.label}</Status>;
  if (order.status === 'closed' || phase.tone === 'completed') return <Status tone="ready" icon={CircleCheck}>{phase.label}</Status>;
  return <Status tone="neutral" icon={Clock}>{phase.tone === 'pending' ? 'В плане' : phase.label}</Status>;
}

export const scopedReport = (id: string, custom = false) => '#reports?visit=' + encodeURIComponent((custom ? 'custom-' : '') + id);
