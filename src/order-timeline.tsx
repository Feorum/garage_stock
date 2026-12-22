import { History as HistoryIcon } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { newestFirst } from './order-calendar';
import { instantLabel, stageLabel, type WrappingStage } from './shift-model';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';
import './order-timeline.css';

const events = {
  take: 'Взят в работу', handoff: 'Передан владельцу', return: 'Возвращён в работу', close: 'Закрыт',
};

interface Timeline {
  order_id: string;
  status: string;
  closed_at: string | null;
  events: { action: keyof typeof events; created_at: string }[];
  work_events?: { action: 'check' | 'uncheck'; work_name: string; stage: WrappingStage | null; created_at: string }[];
}

export interface TimelineEntry { label: string; time: string; participation?: boolean }

function History({ client, orderId, localEntries }: { client: Client; orderId: string; localEntries?: TimelineEntry[] }) {
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setFailed(false);
    readRpc<Timeline>(client, 'garage_order_timeline', { p_order_id: orderId }, request.signal)
      .then(result => {
        if (result?.order_id !== orderId || !Array.isArray(result.events)) throw new Error('Invalid timeline');
        if (!request.signal.aborted) setTimeline(result);
      })
      .catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [client, orderId, attempt]);

  const entries = (timeline?.events ?? []).flatMap(event => events[event.action] ? [{
    label: events[event.action],
    time: event.action === 'close' ? timeline?.closed_at || event.created_at : event.created_at,
  }] : []);
  if (timeline?.closed_at && !timeline.events.some(event => event.action === 'close')) {
    entries.push({ label: timeline.status === 'cancelled' ? 'Отменён' : events.close, time: timeline.closed_at });
  }
  const savedWork = Array.isArray(timeline?.work_events) ? timeline.work_events : undefined;
  for (const entry of localEntries ?? []) {
    if (entry.participation && savedWork) continue;
    if (!entries.some(other => other.time === entry.time && other.label === entry.label)) entries.push(entry);
  }
  for (const work of savedWork ?? []) {
    const action = work.action === 'uncheck' ? 'Отметка снята' : 'Ваша отметка';
    entries.push({ label: [action, work.stage && stageLabel[work.stage], work.work_name].filter(Boolean).join(' · '),
      time: work.created_at });
  }
  if (localEntries || savedWork) entries.sort((a, b) => newestFirst(a.time, b.time));
  return <>
    {failed && <p role="alert">Не удалось загрузить историю.{' '}
      <button class="button button-small" type="button" onClick={() => setAttempt(n => n + 1)}>Повторить</button>
    </p>}
    {!failed && !timeline && <p role="status">Загружаем историю…</p>}
    {entries.length > 0 && <ol>{entries.map(({ label, time }, index) =>
      <li key={index}><span>{label}</span><time dateTime={time}>{instantLabel(time)}</time></li>,
    )}</ol>}
    {timeline && !entries.length && <p>{localEntries ? 'Событий пока нет.' : 'История передачи пока пуста.'}</p>}
  </>;
}

export function OrderTimeline({ client, orderId, version, children, compact, title, localEntries }: {
  client: Client; orderId: string; version: number; children?: ComponentChildren; compact?: boolean;
  title?: string; localEntries?: TimelineEntry[];
}) {
  const [open, setOpen] = useState(false);
  return <details class="order-timeline" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{compact && <HistoryIcon size={17} aria-hidden="true" />}{title || <>История<span class={compact ? 'sr-only' : undefined}> заказа</span></>}</summary>
    {open && <History key={orderId + '/' + version} client={client} orderId={orderId} localEntries={localEntries} />}
    {open && children}
  </details>;
}
