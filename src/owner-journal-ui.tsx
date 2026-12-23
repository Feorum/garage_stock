import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  ArrowDownLeft,
  Banknote,
  BriefcaseBusiness,
  Building2,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Clock3,
  Landmark,
  Layers,
  Receipt,
  UsersRound,
  Wallet,
  type LucideIcon,
} from 'lucide-preact';
import { paymentChannels, paymentStatuses } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { ExecutorMarker } from './executor-marker';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';
import { journalError } from './owner-journal-data';
import {
  amount,
  entryKind,
  isIncome,
  journalKinds,
  type Act,
  type Entry,
  type Expense,
  type Journal,
  type Key,
  type Kind,
  type Share,
  type VisitDetail,
  type Worker,
} from './owner-journal-model';

export type Editor =
  | { type: 'cash'; row?: Entry; visit?: Key & { vehicle: string }; mechanic?: Worker; expense?: Expense; kind?: Kind }
  | { type: 'bank'; row?: Entry }
  | { type: 'expense'; expense?: Expense; category?: Expense['category'] }
  | { type: 'void'; row: Entry | Expense }
  | { type: 'act'; act: Act }
  | { type: 'result'; visit: Key & { vehicle: string } }
  | { type: 'film'; visit: VisitDetail }
  | { type: 'payroll'; visit: VisitDetail; share?: Share }
  | { type: 'custom'; visit: VisitDetail }
  | { type: 'legacy'; visit: VisitDetail };
export type Panel =
  | { kind: 'more' | 'workers' | 'results' | 'stock' | 'contractors' | 'create' }
  | { kind: 'acts'; status?: Act['status'] }
  | { kind: 'expenses'; category?: Expense['category'] }
  | { kind: 'expense'; id: string }
  | { kind: 'history'; id?: string }
  | { kind: 'movement'; row: Entry }
  | { kind: 'worker'; worker: Worker }
  | { kind: 'visit'; visit: Key; allDates?: boolean }
  | { kind: 'edit'; editor: Editor };

export interface Controls {
  client: Client;
  month: string;
  revision?: number;
  report: Journal | null;
  online: boolean;
  open(panel: Panel): void;
  edit(editor: Editor): void;
  back(): void;
  close(): void;
  refresh(): void;
}
export function visitLink(key: Key) {
  return '#orders/' + (key.custom ? 'custom-' : '') + encodeURIComponent(key.order_id);
}

export function useRead<T>(client: Client, rpc: string, args: Record<string, unknown>, skip = false, revision = 0) {
  const identity = rpc + JSON.stringify(args);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (skip) return;
    const controller = new AbortController();
    // Keep an open detail visible while checking the same record. A
    // different identity or failed check must never show the old record.
    setState(previous => previous?.key === identity && previous.data != null ? previous : { key: identity });
    void readRpc<T>(client, rpc, args, controller.signal)
      .then(data => {
        if (data == null) throw new Error();
        if (!controller.signal.aborted) setState({ key: identity, data });
      })
      .catch(error => {
        if (!controller.signal.aborted) setState({ key: identity, error: journalError(error) });
      });
    return () => controller.abort();
  }, [client, identity, skip, retry, revision]);
  const current = !skip && state?.key === identity ? state : null;
  return {
    data: current?.data,
    pending: skip ? null : current?.error ? (
      <p role="alert">
        {current.error}{' '}
        <button type="button" class="button button-small" onClick={() => setRetry(x => x + 1)}>
          Повторить
        </button>
      </p>
    ) : !current?.data ? (
      <p role="status">Загружаем данные…</p>
    ) : null,
  };
}
export function useDetail<T>({ client, month, revision }: Controls, scope: string, id?: string, custom = false) {
  return useRead<T>(
    client,
    'garage_report_detail',
    { p_month: month + '-01', p_scope: scope, p_id: id || null, p_custom: custom },
    false,
    revision
  );
}

export function Pair({
  label,
  children,
  strong = false,
}: {
  label: string;
  children: ComponentChildren;
  strong?: boolean;
}) {
  return (
    <div class={'jr-pair' + (strong ? ' strong' : '')}>
      <span>{label}</span>
      <b>{children}</b>
    </div>
  );
}
export function LinkRow({
  children,
  value,
  action,
  icon: Icon,
}: {
  children: ComponentChildren;
  value?: ComponentChildren;
  action(): void;
  icon?: LucideIcon;
}) {
  return (
    <button type="button" class="jr-link" onClick={action}>
      {Icon && <Icon size={16} aria-hidden="true" />}
      <span>{children}</span>
      {value != null && <b>{value}</b>}
      <ChevronRight size={15} aria-hidden="true" />
    </button>
  );
}
export function DateLabel({ day }: { day: string }) {
  return (
    <time dateTime={day} aria-label={formatOrderDay(day)} title={formatOrderDay(day)}>
      {day.slice(8, 10)}.{day.slice(5, 7)}
    </time>
  );
}
export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="jr-empty">{children}</p>;
}
export function ActPill({ act }: { act: Act }) {
  const Icon = act.status === 'paid' ? CircleCheck : act.status === 'unpaid' ? Clock3 : CircleDashed;
  return (
    <span class={'jr-pill ' + act.status}>
      <Icon size={14} aria-hidden="true" />
      {paymentStatuses[act.status]}
    </span>
  );
}
export function ActRow({ act, open, allDates }: { act: Act; open: Controls['open']; allDates?: boolean }) {
  return (
    <button
      class="jr-record"
      type="button"
      onClick={() => open({ kind: 'visit', visit: { order_id: act.order_id, custom: false }, allDates })}
    >
      <span>
        <b>
          № {act.number} · {act.vehicle}
        </b>
        <small>
          {act.vin_suffix && 'VIN …' + act.vin_suffix + ' · '}
          {formatOrderDay(act.act_date)} · {paymentChannels[act.channel]}
        </small>
      </span>
      <span>
        <b>{amount(act.amount_kopeks, 'Неизвестно')}</b>
        <ActPill act={act} />
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  );
}
const illustrations: Record<Kind, LucideIcon> = {
  customer_cash: Banknote,
  alfort: Landmark,
  mechanic: UsersRound,
  mechanic_unpaid: Clock3,
  contractor: BriefcaseBusiness,
  materials: Layers,
  rent: Building2,
  tax: Receipt,
  other: Wallet,
};
export const methods = { none: 'Без движения денег', cash: 'Наличные', bank_byn: 'Б/н BYN' };
export function entryTitle(row: Entry) {
  const person = ['contractor', 'mechanic', 'mechanic_unpaid'].includes(row.kind) ? row.payee : null;
  return [journalKinds[entryKind(row)], person].filter(Boolean).join(' · ');
}
export function entryInfo(row: Entry) {
  if (row.lines?.length) return (row.lines.length === 1 ? 'Акт ' : 'Акты ') + row.lines.map(x => x.number).join(', ');
  return [
    row.vehicle,
    row.vin_suffix && '…' + row.vin_suffix,
    row.act_number && 'Акт ' + row.act_number,
    row.custom && 'Кастомный',
    row.expense_title,
    !row.vehicle && !row.expense_title && row.note,
  ]
    .filter(Boolean)
    .join(' · ');
}
export function Movement({ row, open, compact = false }: { row: Entry; open: Controls['open']; compact?: boolean }) {
  const Icon = illustrations[entryKind(row)] || ArrowDownLeft;
  const incoming = isIncome(row);
  return (
    <button
      type="button"
      class={['jr-tx', compact ? 'compact' : '', row.voided_at ? 'voided' : ''].join(' ')}
      data-journal-key={row.event_key}
      onClick={() => open({ kind: 'movement', row })}
    >
      <DateLabel day={row.moved_on} />
      <span class="jr-title">
        <span class={'jr-symbol ' + (incoming ? 'green' : row.kind === 'mechanic' ? 'blue' : '')}>
          <Icon size={17} aria-hidden="true" />
        </span>
        <span>
          <b>{entryTitle(row)}</b>
          <small>
            {entryInfo(row)}
            {row.voided_at ? ' · Отменено' : ''}
          </small>
        </span>
      </span>
      {!compact && <span class="jr-method">{methods[row.method]}</span>}
      <strong class={incoming ? 'positive' : ''}>
        {row.kind === 'mechanic_unpaid' ? '—' : (incoming ? '+' : '−') + amount(row.amount_kopeks)}
      </strong>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  );
}
export function FlowList({ rows, open }: { rows: Entry[]; open: Controls['open'] }) {
  return rows.length ? (
    <div class="jr-flows">
      {rows.map(row => (
        <Movement key={row.event_key} row={row} open={open} compact />
      ))}
    </div>
  ) : (
    <Empty>За этот период операций нет.</Empty>
  );
}
export function WorkerList({ staff, open }: { staff: Worker[]; open: Controls['open'] }) {
  return staff.length ? (
    <div class="jr-people">
      <div class="jr-person jr-label">
        <span>Имя</span>
        <span>Начислено</span>
        <span>Выдано</span>
      </div>
      {staff.map(w => (
        <button type="button" key={w.mechanic_id} class="jr-person" onClick={() => open({ kind: 'worker', worker: w })}>
          <span>
            <ExecutorMarker name={w.name} id={w.mechanic_id} />
          </span>
          <b>
            {amount(w.accrued_kopeks)}
            {w.missing > 0 && <small>Неполно · {w.missing}</small>}
            {w.undated > 0 && <small>Без даты · {w.undated}</small>}
          </b>
          <b>{amount(w.paid_kopeks)}</b>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      ))}
    </div>
  ) : (
    <Empty>Нет начислений и выдач за период.</Empty>
  );
}
