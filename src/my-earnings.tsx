import { useEffect, useState } from 'preact/hooks';
import { subscribeBoardUpdates } from './board-updates';
import { money } from './pay-model';
import { formatOrderDay } from './order-calendar';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

type Visit = { order_id: string; custom: boolean; vehicle: string };
type Payout = Visit & { paid_on: string; amount_kopeks: number };
type Entry = Visit & { accrued_kopeks: number | null; payouts: Payout[]; marked_on?: string };
type Statement = {
  accruals: (Visit & { accrued_kopeks: number | null })[];
  payouts: Payout[];
  unpaid: (Visit & { marked_on: string })[];
};

function visits(data: Statement) {
  const entries = new Map<string, Entry>();
  function visit(row: Visit) {
    const key = (row.custom ? 'c-' : 's-') + row.order_id;
    let entry = entries.get(key);
    if (!entry) {
      entry = { ...row, accrued_kopeks: null, payouts: [] };
      entries.set(key, entry);
    }
    return entry;
  }
  for (const row of data.accruals) visit(row).accrued_kopeks = row.accrued_kopeks;
  for (const row of data.payouts) visit(row).payouts.push(row);
  for (const row of data.unpaid) visit(row).marked_on = row.marked_on;
  return [...entries.values()].sort((a,b) => a.vehicle.localeCompare(b.vehicle,'ru') || a.order_id.localeCompare(b.order_id));
}

export function MyEarnings({ client, profileId }: { client: Client; profileId: string }) {
  const [data, setData] = useState<Statement | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    setData(null);
    setFailed(false);
    readRpc<Statement>(client, 'garage_my_statement', {}, ctl.signal).then(result => {
      if (!ctl.signal.aborted) setData(result);
    }).catch(() => { if (!ctl.signal.aborted) setFailed(true); });
    return () => ctl.abort();
  }, [client,retry]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) setRetry(n => n + 1); };
    const stop = subscribeBoardUpdates(client, profileId, refresh, undefined, 'personal-pay', false);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      stop();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [client, profileId]);
  const entries = data && visits(data);
  return <section class="owner-board">
    <h1 data-route-heading tabIndex={-1}>Мои выплаты</h1>
    <p>Ваши начисления по закрытым заказам и отметки владельца о выдаче денег.</p>
    {data && <button class="button" onClick={() => setRetry(n => n + 1)}>Обновить выплаты</button>}
    {failed ? <p role="alert">Не удалось загрузить выплаты. <button class="button" onClick={() => setRetry(n => n+1)}>Повторить</button></p>
      : !entries ? <p role="status">Загружаем выплаты…</p>
      : !entries.length ? <p>Начислений и отметок по вашим выплатам пока нет.</p>
      : entries.map(row => {
        const paid = row.payouts.reduce((sum,p) => sum + p.amount_kopeks,0);
        const difference = row.accrued_kopeks === null ? null : row.accrued_kopeks - paid;
        return <article class="owner-board-card" key={(row.custom ? 'c-' : 's-') + row.order_id}>
          <h2>{row.vehicle}</h2>
          <p>Начислено вам · {row.accrued_kopeks === null ? 'Сумма уточняется' : money(row.accrued_kopeks)}</p>
          {row.payouts.length ? <>
            <p>Подтверждённые выплаты · {money(paid)}</p>
            <ul>{row.payouts.map(p => <li>{formatOrderDay(p.paid_on)} · {money(p.amount_kopeks)}</li>)}</ul>
            {difference !== null && <p>{difference < 0 ? 'Сверх начисления по записям' : 'Остаток по записям'} · {money(Math.abs(difference))}</p>}
          </> : <p>{row.marked_on ? 'Выплата ожидается · ' + formatOrderDay(row.marked_on) : 'Владелец ещё не отметил выплату.'}</p>}
        </article>;
      })}
  </section>;
}
