import { History as HistoryIcon } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { instantLabel } from './shift-model';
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
}

function History({ client, orderId }: { client: Client; orderId: string }) {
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

  if (failed) return <p role="alert">Не удалось загрузить историю.{' '}
    <button class="button button-small" type="button" onClick={() => setAttempt(n => n + 1)}>Повторить</button>
  </p>;
  if (!timeline) return <p role="status">Загружаем историю…</p>;

  const entries = timeline.events.map(event => ({
    label: events[event.action],
    time: event.action === 'close' ? timeline.closed_at || event.created_at : event.created_at,
  }));
  if (timeline.closed_at && !timeline.events.some(event => event.action === 'close')) {
    entries.push({ label: timeline.status === 'cancelled' ? 'Отменён' : events.close, time: timeline.closed_at });
  }
  return entries.length ? <ol>{entries.map(({ label, time }, index) =>
    <li key={index}><span>{label}</span><time dateTime={time}>{instantLabel(time)}</time></li>,
  )}</ol> : <p>История передачи пока пуста.</p>;
}

export function OrderTimeline({ client, orderId, version, children, compact }: {
  client: Client; orderId: string; version: number; children?: ComponentChildren; compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <details class="order-timeline" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{compact && <HistoryIcon size={17} aria-hidden="true" />}История<span class={compact ? 'sr-only' : undefined}> заказа</span></summary>
    {open && <History key={orderId + '/' + version} client={client} orderId={orderId} />}
    {open && children}
  </details>;
}
