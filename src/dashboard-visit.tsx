import { CalendarDays, CircleCheck, CircleDashed, ClipboardCheck, MapPin, Undo2, UsersRound, Wrench, XCircle } from 'lucide-preact';
import type { DashboardOrder, DashboardPerson } from './dashboard-model';
import { Status, type Tone } from './interface';
import './dashboard-visit.css';

export function VisitPlace({ location }: { location: string }) {
  return <span class="visit-place"><MapPin size={16} aria-hidden="true" /><span>{location || 'Не указано'}</span></span>;
}

export function VisitColour({ colour }: { colour: string }) {
  if (!colour) return null;
  const tone = colour.trim().toLocaleLowerCase('ru-RU').replaceAll('ё', 'е');
  return <span class="visit-colour"><i aria-hidden="true" data-colour={tone} />{colour}</span>;
}

export function VisitPeople({ people, empty = 'Пока никого', compact }: {
  people: DashboardPerson[]; empty?: string; compact?: boolean;
}) {
  if (compact) return <span class="visit-crew"><UsersRound size={15} aria-hidden="true" />
    <span>{people.length ? people.map(person => person.name || 'Механик').join(', ') : empty}</span></span>;
  if (!people.length) return <span class="visit-crew-empty">{empty}</span>;
  return <span class="visit-people">{people.map(person =>
    <span key={person.id} class="visit-person" data-mechanic-id={person.id}>
      <span class="visit-initial" aria-hidden="true"
        data-initial={person.name?.slice(0, 1) || 'М'}
        style={{ '--visit-person-colour': person.color || '#526f91' }} />
      <span>{person.name || 'Механик'}</span>
    </span>)}</span>;
}

export function visitStatus(order: DashboardOrder) {
  if (order.status === 'removed') return { tone: 'neutral', icon: XCircle, label: order.phaseLabel } as const;
  if (order.status === 'cancelled') return { tone: 'neutral', icon: XCircle, label: 'Отменён' } as const;
  if (order.returned) return { tone: 'returned', icon: Undo2, label: 'Возврат' } as const;
  if (order.status === 'review') return { tone: 'attention', icon: ClipboardCheck, label: order.phaseLabel } as const;
  if (order.inReview) return { tone: 'attention', icon: ClipboardCheck, label: 'На проверке' } as const;
  if (order.status === 'closed' || order.tone === 'completed') {
    return { tone: 'ready', icon: CircleCheck, label: order.phaseLabel } as const;
  }
  if (order.tone === 'active') return { tone: 'work', icon: Wrench, label: 'В работе' } as const;
  if (order.tone === 'pending') return { tone: 'neutral', icon: CalendarDays, label: 'В плане' } as const;
  return { tone: 'neutral', icon: CircleDashed, label: order.phaseLabel } as const;
}

export function VisitStatus({ order, label, tone }: { order: DashboardOrder; label?: string; tone?: Tone }) {
  const phase = visitStatus(order);
  return <Status tone={tone ?? phase.tone} icon={phase.icon}>{label ?? phase.label}</Status>;
}
