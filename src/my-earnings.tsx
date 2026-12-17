import { useEffect, useState } from 'preact/hooks';
import { RefreshCw } from 'lucide-preact';
import { IconButton } from './interface';
import './my-earnings.css';
import { subscribeBoardUpdates } from './board-updates';
import { statementByVisit, type PersonalStatement } from './my-earnings-model';
import { money } from './pay-model';
import { formatOrderDay } from './order-calendar';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

export function MyEarnings({ client, profileId }: { client: Client; profileId: string }) {
  const [visits, setVisits] = useState<ReturnType<typeof statementByVisit> | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    setVisits(null);
    setFailed(false);
    readRpc<PersonalStatement>(client, 'garage_my_statement', {}, ctl.signal).then(statement => {
      if (!ctl.signal.aborted) setVisits(statementByVisit(statement));
    }).catch(() => { if (!ctl.signal.aborted) setFailed(true); });
    return () => ctl.abort();
  }, [client, retry]);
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
  return <section class="personal-statement">
    <header>
      <h1 data-route-heading tabIndex={-1}>Мои выплаты</h1>
      {visits && <IconButton icon={RefreshCw} label="Обновить выплаты" onClick={() => setRetry(n => n + 1)} />}
    </header>
    <p>Ваши начисления по закрытым заказам и отметки владельца о выдаче денег.</p>
    {failed ? <p role="alert">Не удалось загрузить выплаты. <button class="button" onClick={() => setRetry(n => n+1)}>Повторить</button></p>
      : !visits ? <p role="status">Загружаем выплаты…</p>
      : !visits.length ? <p>Начислений и отметок по вашим выплатам пока нет.</p>
      : visits.map(visit => (
        <article key={visit.key}>
          <h2>{visit.vehicle}</h2>
          <dl>
            <div><dt>Начислено вам</dt><dd>{visit.accruedKopeks === null ? 'Сумма уточняется' : money(visit.accruedKopeks)}</dd></div>
            {visit.paidKopeks !== null && <div>
              <dt>Подтверждённые выплаты</dt><dd>{money(visit.paidKopeks)}</dd>
            </div>}
            {visit.balanceKopeks !== null && <div class="personal-balance">
              <dt>{visit.balanceKopeks < 0 ? 'Сверх начисления по записям' : 'Остаток по записям'}</dt>
              <dd>{money(Math.abs(visit.balanceKopeks))}</dd>
            </div>}
          </dl>
          {visit.paidKopeks !== null
            ? <ul aria-label="Выплаты по датам">{visit.payouts.map(payout => <li>
              <time dateTime={payout.paid_on}>{formatOrderDay(payout.paid_on)}</time> · {money(payout.amount_kopeks)}
            </li>)}</ul>
            : <p>{visit.markedOn ? 'Выплата ожидается · ' + formatOrderDay(visit.markedOn) : 'Владелец ещё не отметил выплату.'}</p>}
        </article>
      ))}
  </section>;
}