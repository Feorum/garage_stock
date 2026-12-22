import { useState } from 'preact/hooks';
import { ChevronDown, ChevronLeft, ChevronRight, Eye, EyeOff, RefreshCw } from 'lucide-preact';
import { IconButton } from './interface';
import { personalPaymentStatus, statementMonth, type StatementVisit } from './my-earnings-model';
import { usePersonalStatement } from './personal-statement';
import { money } from './pay-model';
import { dayLabel } from './shift-model';
import { workshopDay, type Client } from './workspace-types';
import './my-earnings.css';

const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function Amount({ value, hidden, missing }: { value: number | null; hidden: boolean; missing: string }) {
  if (value === null) return <span class="statement-missing">{missing}</span>;
  return <strong class="statement-money">{hidden ? <span aria-label="Сумма скрыта">••••</span> : money(value)}</strong>;
}

function VisitMeta({ visit }: { visit: StatementVisit }) {
  return <span class="statement-meta">
    {visit.colour && <span>{visit.colour}</span>}
    {visit.vin_suffix && <span>VIN …{visit.vin_suffix}</span>}
    {visit.closed_on ? <span>Закрыт <time dateTime={visit.closed_on}>{dayLabel(visit.closed_on)}</time></span>
      : <span>Дата закрытия не указана</span>}
  </span>;
}

function VisitCard({ visit, hidden }: { visit: StatementVisit; hidden: boolean }) {
  const status = personalPaymentStatus(visit);
  const balance = visit.balanceKopeks;
  return <article class="statement-visit">
    <details>
      <summary>
        <span class="statement-visit-title">
          <strong>{visit.vehicle}</strong>
          <span class={'statement-status tone-' + status.tone}>{status.text}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </span>
        <VisitMeta visit={visit} />
        <span class="statement-visit-amounts">
          <span><small>Начислено вам</small><Amount value={visit.accruedKopeks} hidden={hidden} missing="Сумма уточняется" /></span>
          {visit.paidKopeks !== null && <span class="statement-paid"><small>Выплачено</small>
            <Amount value={visit.paidKopeks} hidden={hidden} missing="" /></span>}
          {balance !== null && <span class={'statement-balance' + (balance ? ' has-balance' : '')}>
            <small>{balance < 0 ? 'Сверх начисления' : 'Остаток'}</small>
            <Amount value={Math.abs(balance)} hidden={hidden} missing="" />
          </span>}
        </span>
      </summary>
      <div class="statement-detail">
        {visit.payouts.length ? <>
          <h3>Выплаты за этот визит</h3>
          <ul aria-label="Выплаты по датам">{visit.payouts.map((payout, index) => <li key={index}>
            <time dateTime={payout.paid_on}>{dayLabel(payout.paid_on)}</time>
            <Amount value={payout.amount_kopeks} hidden={hidden} missing="" />
          </li>)}</ul>
        </> : <p>{visit.markedOn ? <>Выплата ожидается с <time dateTime={visit.markedOn}>{dayLabel(visit.markedOn)}</time></> : 'Нет отметки о выплате.'}</p>}
      </div>
    </details>
  </article>;
}

export function MyEarnings({ client, profileId }: { client: Client; profileId: string }) {
  const { visits, failed, refresh } = usePersonalStatement(client, profileId);
  const [month, setMonth] = useState(() => workshopDay().slice(0, 7));
  const [view, setView] = useState<'orders' | 'payouts'>('orders');
  const [hidden, setHidden] = useState(false);
  const monthly = visits && statementMonth(visits, month);
  const displayMonth = new Date(month + '-01T00:00:00Z');
  function moveMonth(direction: number) {
    const next = new Date(displayMonth);
    next.setUTCMonth(next.getUTCMonth() + direction);
    setMonth(next.toISOString().slice(0, 7));
  }

  return <section class="personal-statement">
    <header>
      <h1 data-route-heading tabIndex={-1}>Мои выплаты</h1>
      {visits && <IconButton icon={RefreshCw} label="Обновить выплаты" onClick={refresh} />}
      <IconButton icon={hidden ? EyeOff : Eye} label={hidden ? 'Показать суммы' : 'Скрыть суммы'}
        onClick={() => setHidden(value => !value)} />
    </header>
    <div class="statement-month-panel">
      <div class="statement-month">
        <IconButton icon={ChevronLeft} label="Предыдущий месяц" onClick={() => moveMonth(-1)} disabled={month === '0001-01'} />
        <label class="statement-month-field">
          <span aria-hidden="true">{monthName.format(displayMonth)}</span>
          <input type="month" aria-label="Месяц выплат" value={month} min="0001-01" max="9999-12" onChange={event => {
            const value = event.currentTarget.value;
            if (/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value)) setMonth(value);
          }} />
        </label>
        <IconButton icon={ChevronRight} label="Следующий месяц" onClick={() => moveMonth(1)} disabled={month === '9999-12'} />
      </div>
      {monthly && <dl class="statement-totals" aria-live="polite">
        <div><dt>Начислено</dt><dd><Amount value={monthly.accruedKopeks} hidden={hidden} missing="Уточняется" /></dd>
          <dd class="statement-meta">По дате закрытия</dd></div>
        <div><dt>Получено</dt><dd><Amount value={monthly.receivedKopeks} hidden={hidden} missing="Нет отметок" /></dd>
          <dd class="statement-meta">По дате выплаты</dd></div>
      </dl>}
    </div>
    {failed ? <p role="alert">Не удалось загрузить выплаты. <button class="button" onClick={refresh}>Повторить</button></p>
      : !monthly ? <p role="status">Загружаем выплаты…</p>
      : <>
        <div class="statement-tabs" role="group" aria-label="Мои выплаты за месяц">
          <button type="button" aria-pressed={view === 'orders'} onClick={() => setView('orders')}>
            Заказы <span>{monthly.orders.length}</span>
          </button>
          <button type="button" aria-pressed={view === 'payouts'} onClick={() => setView('payouts')}>
            Выплаты <span>{monthly.payouts.length}</span>
          </button>
        </div>
        {view === 'orders' ? <>
          {monthly.orders.length ? monthly.orders.map(visit => <VisitCard key={visit.key} visit={visit} hidden={hidden} />)
            : <p>За этот месяц закрытых заказов нет.</p>}
          {monthly.undated.length > 0 && <details class="statement-undated">
            <summary>Заказы без даты закрытия · {monthly.undated.length}</summary>
            {monthly.undated.map(visit => <VisitCard key={visit.key} visit={visit} hidden={hidden} />)}
          </details>}
        </> : monthly.payouts.length ? <ul class="statement-payout-list">
          {monthly.payouts.map(({ visit, payout, index }) => <li key={visit.key + '-' + index}>
            <time dateTime={payout.paid_on}>{dayLabel(payout.paid_on)}</time>
            <div class="statement-payout-row">
              <div><strong>{visit.vehicle}</strong><VisitMeta visit={visit} /></div>
              <Amount value={payout.amount_kopeks} hidden={hidden} missing="" />
            </div>
          </li>)}
        </ul> : <p>За этот месяц отметок о выплатах нет.</p>}
      </>}
  </section>;
}
