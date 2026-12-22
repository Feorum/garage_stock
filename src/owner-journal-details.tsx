import { useState } from 'preact/hooks';
import {
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  FileText,
  History,
  Layers,
  LockKeyhole,
  Plus,
  Receipt,
  UsersRound,
  Wallet,
} from 'lucide-preact';
import { paymentChannels, paymentStatuses } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { money } from './pay-model';
import { ExecutorMarker } from './executor-marker';
import { workshopDay } from './workspace-types';
import {
  ActPill,
  ActRow,
  Empty,
  FlowList,
  LinkRow,
  Pair,
  WorkerList,
  entryInfo,
  entryTitle,
  methods,
  useDetail,
  useRead,
  visitLink,
  type Controls,
  type Editor,
  type Panel,
} from './owner-journal-ui';
import {
  amount,
  asCents,
  display,
  journalKinds,
  monthLabel,
  sourceDrift,
  statementLabel,
  subtotal,
  visitKey,
  visitName,
  type Act,
  type ChargeDetail,
  type Detail,
  type Entry,
  type Expense,
  type Journal,
  type Key,
  type Share,
  type VisitDetail,
  type Worker,
} from './owner-journal-model';
import { JournalHistory } from './owner-journal-confirm';
import { JournalResults } from './owner-journal-results';

export const categories = { tax: 'Налог', rent: 'Аренда', other: 'Прочие расходы' };
export function panelLabel(panel: Panel): string {
  switch (panel.kind) {
    case 'more':
      return 'Инструменты отчётов';
    case 'create':
      return 'Новая операция';
    case 'acts':
      return 'Акты и поступления';
    case 'workers':
      return 'Механики';
    case 'worker':
      return 'Расчёт · ' + panel.worker.name;
    case 'visit':
      return 'Расчёт по автомобилю';
    case 'movement':
      return 'Операция';
    case 'history':
      return 'История правок';
    case 'stock':
      return 'Плёнка и расходники';
    case 'contractors':
      return 'Подрядчики';
    case 'results':
      return 'Результаты по заказам';
    case 'expenses':
      return panel.category === 'tax' ? 'Налоги' : 'Затраты за месяц';
    case 'expense':
      return 'Затраты за период';
    case 'edit': {
      const e = panel.editor;
      switch (e.type) {
        case 'act':
          return 'Отметка по акту № ' + e.act.number;
        case 'result':
          return 'Результат · ' + e.visit.vehicle;
        case 'film':
          return 'Плёнка · ' + e.visit.order.vehicle;
        case 'payroll':
        case 'legacy':
        case 'custom':
          return 'Начисления · ' + e.visit.order.vehicle;
        case 'bank':
          return e.row ? 'Замена поступления ALFORT' : 'Поступление ALFORT';
        case 'expense':
          return e.expense ? 'Изменить начисление' : 'Новое начисление за период';
        case 'void':
          return 'Отмена записи';
        case 'cash':
          return e.row ? 'Исправление операции' : journalKinds[e.kind || 'mechanic'];
      }
    }
  }
}
function MoreTools({ ctrl }: { ctrl: Controls }) {
  function scroll(id: string) {
    ctrl.close();
    requestAnimationFrame(() => {
      const node = document.getElementById(id);
      if (id === 'report-alfort') node?.querySelector('details')?.setAttribute('open', '');
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: 'start' });
    });
  }
  return (
    <nav class="jr-more" aria-label="Инструменты отчётов">
      <a href="#reports/activity" onClick={ctrl.close}>
        Отчёт по работам <ArrowUpRight size={17} />
      </a>
      <LinkRow action={() => scroll('report-widgets')}>Виджеты и сводка заказов</LinkRow>
      <LinkRow action={() => scroll('report-alfort')}>История GPT ALFORT</LinkRow>
      <LinkRow action={() => scroll('report-history')}>История заказов</LinkRow>
      <LinkRow icon={History} action={() => ctrl.open({ kind: 'history' })}>
        История правок
      </LinkRow>
      <a href="#ledger" onClick={ctrl.close}>
        Учёт бизнеса <ArrowUpRight size={17} />
      </a>
      <a href="#pay" onClick={ctrl.close}>
        Распределение оплаты <ArrowUpRight size={17} />
      </a>
    </nav>
  );
}
function Create({ edit }: { edit: Controls['edit'] }) {
  return (
    <>
      <h3>Поступления</h3>
      <LinkRow action={() => edit({ type: 'bank' })}>Банк · ALFORT</LinkRow>
      <LinkRow action={() => edit({ type: 'cash', kind: 'customer_cash' })}>Наличные от клиента</LinkRow>
      <h3>Выплаты и расходы</h3>
      {(['mechanic', 'mechanic_unpaid', 'contractor', 'materials', 'rent', 'tax', 'other'] as const).map(kind => (
        <LinkRow key={kind} action={() => edit({ type: 'cash', kind })}>
          {journalKinds[kind]}
        </LinkRow>
      ))}
      <h3>Начисления за период</h3>
      {(['tax', 'rent', 'other'] as const).map(category => (
        <LinkRow key={category} action={() => edit({ type: 'expense', category })}>
          {categories[category]}
        </LinkRow>
      ))}
    </>
  );
}

function RecordHistory({ id, open }: { id: string; open: Controls['open'] }) {
  return (
    <LinkRow icon={History} action={() => open({ kind: 'history', id })}>
      История этой записи
    </LinkRow>
  );
}
function MovementDetails({ ctrl, source }: { ctrl: Controls; source: Entry }) {
  const { data, pending } = useDetail<{ movement: Entry }>(ctrl, source.kind === 'alfort' ? 'bank' : 'cash', source.id);
  if (!data) return <>{pending}</>;
  const row = data.movement;
  const bank = row.kind === 'alfort';
  return (
    <>
      <div class="jr-paper">
        <h3>{entryTitle(row)}</h3>
        <strong class="jr-main-amount">
          {row.kind === 'mechanic_unpaid' ? 'Без движения денег' : money(row.amount_kopeks)}
        </strong>
        <Pair label="Дата операции">{formatOrderDay(row.moved_on)}</Pair>
        <Pair label="Способ">{methods[row.method]}</Pair>
        {row.payee && <Pair label={bank ? 'Плательщик' : 'Получатель'}>{row.payee}</Pair>}
        {row.note && <p class="jr-note">{row.note}</p>}
      </div>
      {row.voided_at && <p class="notice">Отменено. {row.void_reason || 'Сумма исключена из оборота.'}</p>}
      {row.order_id &&
        (row.order_available ? (
          <LinkRow
            icon={ClipboardList}
            action={() => ctrl.open({ kind: 'visit', visit: { order_id: row.order_id!, custom: row.custom } })}
          >
            {entryInfo(row)}
          </LinkRow>
        ) : (
          <p class="jr-note">{entryInfo(row)} · Заказ недоступен. Данные операции сохранены.</p>
        ))}
      {row.mechanic_id && (
        <LinkRow
          icon={UsersRound}
          action={() =>
            ctrl.open({
              kind: 'worker',
              worker: ctrl.report?.staff.find(x => x.mechanic_id === row.mechanic_id) || {
                name: row.payee || 'Механик',
                mechanic_id: row.mechanic_id!,
                accrued_kopeks: null,
                paid_kopeks: null,
                missing: 0,
                undated: 0,
                accrual_count: 0,
              },
            })
          }
        >
          Расчёты с механиком
        </LinkRow>
      )}
      {row.expense_id && (
        <LinkRow icon={Receipt} action={() => ctrl.open({ kind: 'expense', id: row.expense_id! })}>
          {row.expense_title}
        </LinkRow>
      )}
      {bank && (
        <>
          <h3>Состав платежа</h3>
          {row.lines?.map(l =>
            l.available ? (
              <LinkRow
                key={l.order_id}
                icon={FileText}
                action={() => ctrl.open({ kind: 'visit', visit: { order_id: l.order_id, custom: false } })}
                value={display(l.amount_kopeks)}
              >
                Акт {l.number} · {l.vehicle}
              </LinkRow>
            ) : (
              <Pair key={l.order_id} label={'Акт ' + l.number + ' · ' + l.vehicle + ' · в архиве'}>
                {display(l.amount_kopeks)}
              </Pair>
            )
          )}
          <p class="jr-note">
            В журнале учтена одна банковская операция. При отмене восстанавливаются прежние отметки всех связанных
            актов.
          </p>
        </>
      )}
      <RecordHistory id={row.id} open={ctrl.open} />
      {!row.voided_at && (
        <div class="jr-buttons">
          <button
            class="button jr-danger"
            type="button"
            disabled={!ctrl.online}
            onClick={() => ctrl.edit({ type: 'void', row })}
          >
            {bank ? 'Отменить весь платёж' : 'Отменить операцию'}
          </button>
          {(!row.order_id || row.order_available) && (
            <button
              class="button button-primary"
              type="button"
              disabled={!ctrl.online}
              onClick={() => ctrl.edit(bank ? { type: 'bank', row } : { type: 'cash', row })}
            >
              {bank ? 'Заменить платёж' : 'Исправить'}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function AmountDue({ share: s }: { share: Share }) {
  const balance = asCents(s.balance_kopeks);
  if (s.origin && !s.closed_on) return <span class="jr-balance">Остаток неизвестен · нет даты закрытия</span>;
  if (s.accrued_kopeks == null) return <span class="jr-balance">Остаток неизвестен · неполное начисление</span>;
  return (
    <span class="jr-balance">
      {statementLabel(s)}
      {balance != null && balance !== 0n && <> · {money(balance < 0n ? -balance : balance)}</>}
    </span>
  );
}
function WorkerDirectory({ ctrl, data }: { ctrl: Controls; data: Journal }) {
  const [query, setQuery] = useState('');
  const { pending, data: roster } = useDetail<{ workers: Pick<Worker, 'name' | 'mechanic_id'>[] }>(ctrl, 'workers');
  const period = new Map(data.staff.map(w => [w.mechanic_id, w]));
  const matches = (w: Worker) => w.name.toLocaleLowerCase('ru').includes(query.trim().toLocaleLowerCase('ru'));
  const other = (roster?.workers || [])
    .filter(w => !period.has(w.mechanic_id))
    .map(w => ({ ...w, accrued_kopeks: null, paid_kopeks: null, missing: 0, undated: 0, accrual_count: 0 }))
    .filter(matches);
  return (
    <>
      <input
        type="search"
        aria-label="Найти механика"
        placeholder="Имя механика"
        value={query}
        onInput={e => setQuery(e.currentTarget.value)}
      />
      <h3>{monthLabel(ctrl.month)} · BYN</h3>
      <WorkerList staff={data.staff.filter(matches)} open={ctrl.open} />
      <p class="jr-note">
        Месяц начисления определяется датой закрытия, месяц выплаты — датой выдачи. Откройте имя, чтобы проверить
        остаток конкретного визита.
      </p>
      {pending}
      {!!other.length && (
        <>
          <h3>Без операций за месяц</h3>
          <p class="jr-note">Остатки за прежние визиты доступны в расчёте каждого механика.</p>
          {other.map(worker => (
            <LinkRow key={worker.mechanic_id} action={() => ctrl.open({ kind: 'worker', worker })}>
              <ExecutorMarker name={worker.name} id={worker.mechanic_id} />
            </LinkRow>
          ))}
        </>
      )}
      <a href="#pay" class="jr-action" onClick={ctrl.close}>
        Распределение оплаты <ArrowUpRight size={15} />
      </a>
    </>
  );
}
function WorkerDetails({ ctrl, worker }: { ctrl: Controls; worker: Worker }) {
  const { data, pending } = useDetail<Detail>(ctrl, 'worker', worker.mechanic_id);
  if (!data) return <>{pending}</>;
  const w = ctrl.report?.staff.find(x => x.mechanic_id === worker.mechanic_id);
  return (
    <>
      <div class="jr-paper">
        <h3>{monthLabel(ctrl.month)}</h3>
        <Pair label="Начислено по закрытию">{display(w?.accrued_kopeks)}</Pair>
        {!!w?.missing && <p>Неполная сумма · требуют сверки {w.missing}</p>}
        <Pair label="Выдано в этом месяце">{display(w?.paid_kopeks, 'Нет отметки')}</Pair>
      </div>
      <div class="jr-sub">
        <h3>По автомобилям</h3>
        <button
          type="button"
          disabled={!ctrl.online}
          class="button button-small"
          onClick={() => ctrl.edit({ type: 'cash', kind: 'mechanic', mechanic: worker })}
        >
          Выдать
        </button>
      </div>
      <p class="jr-note">Остатки за все визиты по {formatOrderDay(ctrl.report?.as_of)} включительно.</p>
      {data.visits.length === 0 && <Empty>Нет связанных визитов.</Empty>}
      {data.visits.map(s => (
        <button
          type="button"
          key={visitKey(s)}
          class="jr-record jr-worker-visit"
          disabled={s.archived}
          onClick={() => ctrl.open({ kind: 'visit', visit: s })}
        >
          <span>
            <b>{visitName(s)}</b>
            <small>
              {s.act_number && 'Акт ' + s.act_number + ' · '}
              {s.closed_on ? formatOrderDay(s.closed_on) : s.archived ? 'В архиве' : 'Без даты закрытия'}
            </small>
            <small>
              Начислено {amount(s.accrued_kopeks)} · Выдано {amount(s.paid_kopeks)}
            </small>
          </span>
          <AmountDue share={s} />
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      ))}
      <h3>Выплаты и отметки за месяц</h3>
      <FlowList rows={data.movements} open={ctrl.open} />
    </>
  );
}

function Acts({ ctrl, initial }: { ctrl: Controls; initial?: Act['status'] }) {
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState<string>(initial || 'all');
  const [channel, setChannel] = useState('all');
  const [query, setQuery] = useState('');
  const search = query.trim();
  const remote = useRead<{ acts: Act[] }>(
    ctrl.client,
    'garage_report_detail',
    {
      p_month: ctrl.month + '-01',
      p_scope: 'acts',
      p_search: search,
    },
    !all && !search,
    ctrl.revision
  );
  const matched = new Set(remote.data?.acts.map(a => a.order_id));
  const source = all
    ? remote.data?.acts
    : search && !remote.data
      ? undefined
      : ctrl.report?.acts.filter(a => !search || matched.has(a.order_id));
  const relevant = source?.filter(
    a => (filter === 'all' || a.status === filter) && (channel === 'all' || a.channel === channel)
  );
  const owing = subtotal((relevant || []).filter(a => a.status === 'unpaid').map(a => a.amount_kopeks));
  return (
    <>
      <div class="jr-sub">
        <h3>{all ? 'Все даты' : monthLabel(ctrl.month)}</h3>
        <button
          type="button"
          class="button button-small"
          disabled={!ctrl.online}
          onClick={() => ctrl.edit({ type: 'bank' })}
        >
          Сверить платёж
        </button>
      </div>
      <label class="jr-check">
        <input type="checkbox" checked={all} onChange={e => setAll(e.currentTarget.checked)} />
        Акты за все месяцы
      </label>
      <input
        type="search"
        aria-label="Найти акт"
        maxLength={120}
        placeholder="Номер акта, автомобиль или VIN"
        value={query}
        onInput={e => setQuery(e.currentTarget.value)}
      />
      <div class="jr-fields">
        <label>
          Статус
          <select value={filter} onChange={e => setFilter(e.currentTarget.value)}>
            <option value="all">Все статусы</option>
            {Object.entries(paymentStatuses).map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label>
          Способ
          <select value={channel} onChange={e => setChannel(e.currentTarget.value)}>
            <option value="all">Все способы</option>
            {Object.entries(paymentChannels).map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
      {relevant ? (
        <>
          <Pair label="Явно не оплачено">
            {owing.known || !owing.missing ? money(owing.value) : 'Сумма неизвестна'}
          </Pair>
          {owing.missing > 0 && <p class="jr-note">Без известной суммы · {owing.missing}</p>}
          {!relevant.length && <Empty>Подходящих актов нет.</Empty>}
          {relevant.map(act => (
            <ActRow key={act.order_id} act={act} open={ctrl.open} allDates={all} />
          ))}
        </>
      ) : all || search ? (
        remote.pending
      ) : (
        <Empty>Обновите данные журнала.</Empty>
      )}
    </>
  );
}

function VisitPanel({ ctrl, visit }: { ctrl: Controls; visit: Key }) {
  const { data, pending } = useDetail<VisitDetail>(ctrl, 'visit', visit.order_id, visit.custom);
  if (!data) return <>{pending}</>;
  const { order, act, result, visits, movements } = data;
  const payments = movements.filter(m => m.kind !== 'alfort');
  const drift = sourceDrift(result);
  const canEdit = ctrl.online && !order.archived;
  const payrollEditor = (share: Share): Editor =>
    order.custom
      ? { type: 'custom', visit: data }
      : share.origin === 'legacy'
        ? { type: 'legacy', visit: data }
        : { type: 'payroll', visit: data, share };
  return (
    <>
      <div class="jr-sub">
        <h3>{visitName(order)}</h3>
        {!order.archived && (
          <a href={visitLink(visit)}>
            К заказу <ArrowUpRight size={15} />
          </a>
        )}
      </div>
      {order.archived && <p class="notice">Автомобиль в архиве. Сохранённые суммы доступны для сверки.</p>}
      {act && (
        <div class="jr-paper">
          <div class="jr-sub">
            <h3>Акт № {act.number}</h3>
            <ActPill act={act} />
          </div>
          <Pair label={formatOrderDay(act.act_date)}>{display(act.amount_kopeks, 'Сумма неизвестна')}</Pair>
          <p class="jr-note">
            <LockKeyhole size={13} aria-hidden="true" />{' '}
            {act.amount_kopeks == null ? 'Исходная сумма при выдаче неизвестна.' : 'Сумма зафиксирована при выдаче.'}
          </p>
          <Pair label="Способ">{paymentChannels[act.channel]}</Pair>
          {act.payment_after_period ? (
            <p class="jr-note">
              Показана отметка на конец месяца. Позже поступил связанный платёж. Для сверки откройте месяц поступления.
            </p>
          ) : act.receipt_id ? (
            <>
              <p>
                Поступление ALFORT · {display(act.transfer_kopeks)} · {formatOrderDay(act.received_on)}
              </p>
              <small>Доля акта · {display(act.amount_kopeks)}. Для изменения откройте весь платёж.</small>
            </>
          ) : (
            <button
              type="button"
              class="jr-action"
              disabled={!ctrl.online}
              onClick={() => ctrl.edit({ type: 'act', act })}
            >
              Изменить отметку
            </button>
          )}
        </div>
      )}
      {movements
        .filter(m => m.kind === 'alfort')
        .map(row => (
          <FlowList key={row.id} rows={[row]} open={ctrl.open} />
        ))}
      <h3>Начисления механикам</h3>
      {visits.map(s => (
        <div class="jr-share" key={s.mechanic_id}>
          <LinkRow
            action={() =>
              ctrl.open({
                kind: 'worker',
                worker: ctrl.report?.staff.find(m => m.mechanic_id === s.mechanic_id) || {
                  mechanic_id: s.mechanic_id,
                  name: s.person,
                  missing: 0,
                  undated: 0,
                  accrual_count: 0,
                  accrued_kopeks: null,
                  paid_kopeks: null,
                },
              })
            }
            value={display(s.accrued_kopeks)}
          >
            <ExecutorMarker name={s.person} id={s.mechanic_id} />
          </LinkRow>
          <Pair label="Выдано">{display(s.paid_kopeks, 'Нет отметки')}</Pair>
          <div class="jr-sub">
            <AmountDue share={s} />
            {s.origin && canEdit && (
              <button type="button" class="jr-action" onClick={() => ctrl.edit(payrollEditor(s))}>
                Исправить начисление
              </button>
            )}
          </div>
        </div>
      ))}
      {!visits.length && <Empty>В этом периоде подтверждённых начислений по визиту нет.</Empty>}
      {order.custom && (
        <>
          {order.standalone?.map((t, i) => (
            <Pair label={'Отдельная сумма · ' + t.name} key={i}>
              {display(t.kopeks)}
            </Pair>
          ))}
          {order.allocations?.map((t, i) => (
            <Pair label={t.name} key={i}>
              {display(t.kopeks)}
            </Pair>
          ))}
          {canEdit && order.status === 'closed' && (
            <button type="button" class="jr-action" onClick={() => ctrl.edit({ type: 'custom', visit: data })}>
              Распределение кастомного заказа
            </button>
          )}
        </>
      )}
      <div class="jr-sub">
        <h3>Денежные операции</h3>
        {canEdit && (
          <button
            class="button button-small"
            type="button"
            onClick={() => ctrl.edit({ type: 'cash', kind: 'mechanic', visit: order })}
          >
            <Plus size={15} />
            Добавить
          </button>
        )}
      </div>
      <FlowList rows={payments} open={ctrl.open} />
      <h3>Затраты и результат</h3>
      {!order.custom && canEdit && (
        <LinkRow
          icon={Layers}
          value={display(result.reference.film_kopeks, 'Не указано')}
          action={() => ctrl.edit({ type: 'film', visit: data })}
        >
          Плёнка в заказе
        </LinkRow>
      )}
      <div class="jr-paper">
        {result.saved && (
          <>
            <Pair label="Выручка">{display(result.saved.revenue_kopeks)}</Pair>
            <Pair label="Расходники">{display(result.saved.consumables_kopeks)}</Pair>
            <Pair label="Начисления">{display(result.saved.labor_kopeks)}</Pair>
            {result.saved.tint_assigned && (
              <Pair label={'Тонировка · ' + result.saved.tint_payee}>{display(result.saved.tint_kopeks)}</Pair>
            )}
            <Pair label="Аренда">{display(result.saved.rent_kopeks)}</Pair>
            <Pair label="Прочие расходы">{display(result.saved.other_kopeks)}</Pair>
            <Pair label={'Результат · ' + formatOrderDay(result.saved.work_date)} strong>
              {display(result.saved.result_kopeks, 'Не рассчитан')}
            </Pair>
          </>
        )}
        {!!drift.length && (
          <p class="jr-warning">
            <CircleAlert size={15} /> Сверить с источником · {drift.join(', ')}.
          </p>
        )}
        {canEdit && (
          <button class="jr-action" type="button" onClick={() => ctrl.edit({ type: 'result', visit: order })}>
            {result.saved ? 'Изменить результат' : 'Рассчитать результат'}
          </button>
        )}
      </div>
      <LinkRow icon={Receipt} value="За период" action={() => ctrl.open({ kind: 'expenses', category: 'tax' })}>
        Налоги мастерской
      </LinkRow>
      <RecordHistory id={order.order_id} open={ctrl.open} />
    </>
  );
}

function Expenses({ ctrl, data, category }: { ctrl: Controls; data: Journal; category?: Expense['category'] }) {
  const [include, setInclude] = useState(false);
  const items = data.expenses.filter(e => (!category || category === e.category) && (include || !e.voided_at));
  const sums = subtotal(items.filter(e => !e.voided_at).map(e => e.amount_kopeks));
  const ratePaid = subtotal(items.filter(e => !e.voided_at).map(e => e.paid_kopeks));
  return (
    <>
      <div class="jr-sub">
        <h3>{monthLabel(ctrl.month)}</h3>
        <button
          type="button"
          class="button button-small"
          disabled={!ctrl.online}
          onClick={() => ctrl.edit({ type: 'expense', category })}
        >
          <Plus size={15} />
          Начисление
        </button>
      </div>
      {!category && (
        <>
          <LinkRow icon={Layers} action={() => ctrl.open({ kind: 'stock' })}>
            Плёнка и расходники
          </LinkRow>
          <LinkRow icon={UsersRound} action={() => ctrl.open({ kind: 'workers' })}>
            Механики
          </LinkRow>
          <LinkRow icon={Wallet} action={() => ctrl.open({ kind: 'contractors' })}>
            Подрядчики
          </LinkRow>
          <LinkRow icon={Receipt} action={() => ctrl.open({ kind: 'expenses', category: 'tax' })}>
            Налоги
          </LinkRow>
          <LinkRow icon={ClipboardList} action={() => ctrl.open({ kind: 'results' })}>
            Расходы по заказам
          </LinkRow>
          <h3>Общие начисления</h3>
        </>
      )}
      {sums.count > 0 && (
        <div class="jr-paper">
          <Pair label={sums.missing ? 'Известная сумма' : 'Начислено'}>
            {sums.known ? money(sums.value) : 'Не указано'}
          </Pair>
          {sums.missing > 0 && <p class="jr-note">Нужна сверка · {sums.missing}</p>}
          <Pair label="Привязанные платежи">{ratePaid.known ? money(ratePaid.value) : 'Нет записей'}</Pair>
        </div>
      )}
      <label class="jr-check">
        <input type="checkbox" checked={include} onChange={e => setInclude(e.currentTarget.checked)} />
        Показывать отменённые
      </label>
      {items.map(e => (
        <button type="button" class="jr-record" key={e.id} onClick={() => ctrl.open({ kind: 'expense', id: e.id })}>
          <span>
            <b>{e.title}</b>
            <small>
              {categories[e.category]} · {e.voided_at ? 'Отменено' : e.source}
            </small>
          </span>
          <span>
            <b>{display(e.amount_kopeks, 'Не указано')}</b>
            <small>Уплачено · {amount(e.paid_kopeks)}</small>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
      {!items.length && <Empty>За период начислений нет.</Empty>}
      <p class="jr-note">
        Оплата попадает в движение денег по дате списания. Затраты за период учитываются один раз, отдельно от расходов
        конкретных заказов.
      </p>
    </>
  );
}
function ExpenseDetail({ ctrl, id }: { ctrl: Controls; id: string }) {
  const { data, pending } = useDetail<ChargeDetail>(ctrl, 'expense', id);
  if (!data) return <>{pending}</>;
  const e = data.expense,
    balance = asCents(e.balance_kopeks),
    hasPayments = data.movements.some(m => !m.voided_at);
  return (
    <>
      <h3>{e.title}</h3>
      <p>
        {categories[e.category]} · {monthLabel(e.period_start)}
      </p>
      <p class="jr-note">{e.source}</p>
      <div class="jr-paper">
        <Pair label="Начислено">{display(e.amount_kopeks, 'Не указано')}</Pair>
        {data.allocations.length > 0 && <Pair label="Из них учтено в заказах">{display(e.allocated_kopeks)}</Pair>}
        <Pair label={'Уплачено по ' + formatOrderDay(ctrl.report?.as_of)}>
          {display(e.paid_kopeks, 'Нет платежей')}
        </Pair>
        <Pair label={balance !== null && balance < 0n ? 'Переплата' : 'Остаток'} strong>
          {balance == null ? 'Требует сверки' : money(balance < 0n ? -balance : balance)}
        </Pair>
      </div>
      {data.allocations.length > 0 && (
        <>
          <h3>Распределено по заказам</h3>
          {data.allocations.map(item => (
            <LinkRow
              key={visitKey(item)}
              action={() => ctrl.open({ kind: 'visit', visit: item })}
              value={display(item.amount_kopeks)}
            >
              {item.vehicle} · {formatOrderDay(item.work_date)}
            </LinkRow>
          ))}
        </>
      )}
      {e.voided_at ? (
        <p class="notice">Начисление отменено.</p>
      ) : (
        <>
          {!e.payments_complete && (
            <p class="jr-note">Для расчёта остатка откройте начисление и подтвердите полноту привязанных платежей.</p>
          )}
          <div class="jr-buttons">
            <button
              type="button"
              class="button"
              disabled={!ctrl.online}
              onClick={() => ctrl.edit({ type: 'expense', expense: e })}
            >
              Изменить начисление
            </button>
            <button
              type="button"
              class="button button-primary"
              disabled={!ctrl.online}
              onClick={() => ctrl.edit({ type: 'cash', kind: e.category, expense: e })}
            >
              Записать оплату
            </button>
          </div>
        </>
      )}
      <h3>Платежи</h3>
      <FlowList rows={data.movements} open={ctrl.open} />
      <RecordHistory id={id} open={ctrl.open} />
      {!e.voided_at &&
        (data.allocations.length > 0 ? (
          <p class="jr-note">Для отмены сначала снимите распределение в расчётах заказов.</p>
        ) : hasPayments ? (
          <p class="jr-note">Чтобы отменить начисление, сначала проверьте и отмените или перенесите его платежи.</p>
        ) : (
          <button
            class="button jr-danger"
            type="button"
            disabled={!ctrl.online}
            onClick={() => ctrl.edit({ type: 'void', row: e })}
          >
            Отменить начисление
          </button>
        ))}
    </>
  );
}
function Materials({ ctrl, data, mode }: { ctrl: Controls; data: Journal; mode: 'stock' | 'contractors' }) {
  const remote = useDetail<{ movements: Entry[] }>(ctrl, mode);
  const stock = mode === 'stock';
  const lines = stock ? data.results : data.results.filter(r => r.tint_assigned);
  const charges = subtotal(lines.map(r => (stock ? r.consumables_kopeks : r.tint_kopeks)));
  const paid = subtotal((remote.data?.movements || []).filter(r => !r.voided_at).map(r => r.amount_kopeks));
  return (
    <>
      <div class="jr-sub">
        <h3>{monthLabel(ctrl.month)}</h3>
        <button
          type="button"
          class="button button-small"
          disabled={!ctrl.online}
          onClick={() => ctrl.edit({ type: 'cash', kind: stock ? 'materials' : 'contractor' })}
        >
          {stock ? 'Записать закупку' : 'Записать выплату'}
        </button>
      </div>
      <div class="jr-paper">
        <Pair label={stock ? 'Закуплено материалов' : 'Выдано подрядчикам'}>
          {remote.data ? money(paid.value) : '—'}
        </Pair>
        <Pair label={stock ? 'Расходники по заказам' : 'Начислено за тонировку'}>
          {charges.known ? money(charges.value) : 'Нет данных'}
        </Pair>
        {!!charges.missing && <p class="jr-note">Неполная сумма. Без данных · {charges.missing}</p>}
      </div>
      <p class="jr-note">
        {stock
          ? 'Закупка учитывается в кассе. В результат попадает сохранённый расход по каждому заказу.'
          : 'Назначение исполнителя тонировки и фактическая оплата учитываются отдельно.'}
      </p>
      <h3>Сохранённые расчёты</h3>
      {lines.map(row => (
        <LinkRow
          key={visitKey(row)}
          action={() => ctrl.open({ kind: 'visit', visit: row })}
          value={display(stock ? row.consumables_kopeks : row.tint_kopeks)}
        >
          {visitName(row)}
          {!stock && ' · ' + row.tint_payee}
        </LinkRow>
      ))}
      <LinkRow action={() => ctrl.open({ kind: 'results' })}>Все результаты и добавление расчёта</LinkRow>
      <h3>Платежи за месяц</h3>
      {remote.data ? <FlowList rows={remote.data.movements} open={ctrl.open} /> : remote.pending}
    </>
  );
}

export function JournalDetails({ panel, ...ctrl }: Controls & { panel: Panel }) {
  if (panel.kind === 'more') return <MoreTools ctrl={ctrl} />;
  if (panel.kind === 'history') return <JournalHistory ctrl={ctrl} id={panel.id} />;
  if (panel.kind === 'movement') return <MovementDetails ctrl={ctrl} source={panel.row} />;
  if (panel.kind === 'visit')
    return (
      <VisitPanel ctrl={panel.allDates ? { ...ctrl, month: workshopDay().slice(0, 7) } : ctrl} visit={panel.visit} />
    );
  if (panel.kind === 'worker') return <WorkerDetails ctrl={ctrl} worker={panel.worker} />;
  if (panel.kind === 'expense') return <ExpenseDetail ctrl={ctrl} id={panel.id} />;
  if (panel.kind === 'acts') return <Acts ctrl={ctrl} initial={panel.status} />;
  if (!ctrl.report) return <p role="status">Обновляем сводку…</p>;
  switch (panel.kind) {
    case 'workers':
      return <WorkerDirectory ctrl={ctrl} data={ctrl.report} />;
    case 'create':
      return <Create edit={ctrl.edit} />;
    case 'results':
      return <JournalResults ctrl={ctrl} data={ctrl.report} />;
    case 'expenses':
      return <Expenses ctrl={ctrl} data={ctrl.report} category={panel.category} />;
    case 'stock':
    case 'contractors':
      return <Materials ctrl={ctrl} data={ctrl.report} mode={panel.kind} />;
    case 'edit':
      return null;
  }
}
