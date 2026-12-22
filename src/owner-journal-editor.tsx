import { useState } from 'preact/hooks';
import { ArrowRight } from 'lucide-preact';
import { paymentChannels, paymentStatuses } from './act-payment-model.js';
import { decimal, hundredths, money } from './pay-model';
import { payoutRecipients, type PayoutAccount } from './owner-cash-flow-model';
import { formatOrderDay } from './order-calendar';
import { workshopDay } from './workspace-types';
import { maskedVin } from './dashboard-order-table';
import type { CashOrder } from './finance-submission';
import {
  display,
  entryKind,
  journalKinds,
  monthLabel,
  visitKey,
  type Act,
  type Category,
  type Draft,
  type Expense,
  type Kind,
} from './owner-journal-model';
import { ActPill, Pair, useDetail, useRead, type Controls, type Editor } from './owner-journal-ui';
import { ReviewChange } from './owner-journal-confirm';
import { JournalOrderFields } from './owner-journal-order-fields';

type Fields<K extends Editor['type']> = {
  ctrl: Controls;
  editor: Extract<Editor, { type: K }>;
  preview: (draft: Draft) => void;
};
type CurrentOrder = CashOrder & { customer_allowed?: boolean; vin_suffix?: string };

function CheckButton({ disabled = false }: { disabled?: boolean }) {
  return (
    <button type="submit" class="button button-primary" disabled={disabled}>
      Проверить изменения
      <ArrowRight size={17} aria-hidden="true" />
    </button>
  );
}
function ConfirmVoid({ editor: { row }, preview }: Fields<'void'>) {
  const expense = 'period_start' in row;
  const bank = !expense && row.kind === 'alfort';
  return (
    <form
      class="jr-form"
      onSubmit={e => {
        e.preventDefault();
        preview({
          action: expense ? 'expense_void' : bank ? 'bank_void' : 'cash_void',
          payload: expense ? { id: row.id, expected_version: row.version } : { id: row.id },
        });
      }}
    >
      <Pair label={expense ? row.title : journalKinds[entryKind(row)]}>{display(row.amount_kopeks)}</Pair>
      <p class="jr-warning">
        {bank
          ? 'Будет отменён весь банковский платёж. Все связанные акты вернутся к прежним отметкам.'
          : 'После отмены запись останется в истории и перестанет учитываться в итогах.'}
      </p>
      <CheckButton />
    </form>
  );
}
function ActFields({ editor: { act }, preview }: Fields<'act'>) {
  const [channel, setChannel] = useState(act.channel);
  const [status, setStatus] = useState(act.status);
  if (act.receipt_id) return <p class="notice">Сначала проверьте связанное банковское поступление.</p>;
  return (
    <form
      class="jr-form"
      onSubmit={e => {
        e.preventDefault();
        preview({
          action: 'act_mark',
          payload: { order_id: act.order_id, expected_version: act.version, channel, status },
        });
      }}
    >
      <Pair label={act.vehicle}>{display(act.amount_kopeks, 'Сумма неизвестна')}</Pair>
      <label>
        Статус оплаты
        <select name="status" value={status} onChange={e => setStatus(e.currentTarget.value as Act['status'])}>
          {Object.entries(paymentStatuses).map(([v, n]) => (
            <option key={v} value={v}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label>
        Способ оплаты
        <select name="channel" value={channel} onChange={e => setChannel(e.currentTarget.value as Act['channel'])}>
          {Object.entries(paymentChannels).map(([v, n]) => (
            <option key={v} value={v}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <p class="jr-note">Отметка не проводит деньги в кассе.</p>
      <CheckButton disabled={channel === act.channel && status === act.status} />
    </form>
  );
}
function ExpenseFields({ ctrl, editor, preview }: Fields<'expense'>) {
  const e = editor.expense;
  const [category, setCategory] = useState<Category>(editor.category || e?.category || 'tax');
  const [title, setTitle] = useState(e?.title || '');
  const [period, setPeriod] = useState(e?.period_start.slice(0, 7) || ctrl.month);
  const [source, setSource] = useState(e?.source || '');
  const [total, setTotal] = useState(e?.amount_kopeks == null ? '' : decimal(e.amount_kopeks));
  const [complete, setComplete] = useState(e?.payments_complete || false);
  const cents = total.trim() ? hundredths(total) : null;
  const invalid = !!total.trim() && cents === null;
  return (
    <form
      class="jr-form"
      onSubmit={event => {
        event.preventDefault();
        if (invalid || !title.trim() || !source.trim() || !period) return;
        preview({
          action: 'expense_save',
          payload: {
            id: e?.id || null,
            expected_version: e?.version || 0,
            period_start: period + '-01',
            category,
            title: title.trim(),
            source: source.trim(),
            amount_kopeks: cents,
            payments_complete: complete,
          },
        });
      }}
    >
      <div class="jr-fields">
        <label>
          Статья
          <select
            name="category"
            value={category}
            onChange={ev => {
              setCategory(ev.currentTarget.value as Category);
              setComplete(false);
            }}
          >
            <option value="tax">Налог</option>
            <option value="rent">Аренда</option>
            <option value="other">Прочие расходы</option>
          </select>
        </label>
        <label>
          Период
          <input
            required
            type="month"
            min="0001-01"
            max="9999-12"
            value={period}
            onChange={ev => {
              setPeriod(ev.currentTarget.value);
              setComplete(false);
            }}
          />
        </label>
      </div>
      <label>
        {category === 'tax' ? 'Вид налога' : 'Название расхода'}
        <input name="title" value={title} required maxLength={120} onInput={ev => setTitle(ev.currentTarget.value)} />
      </label>
      <label>
        Источник начисления
        <input
          name="source"
          placeholder="Например, документ или расчёт"
          required
          maxLength={500}
          value={source}
          onInput={ev => setSource(ev.currentTarget.value)}
        />
      </label>
      <label>
        Начислено, BYN
        <input
          name="amount"
          inputMode="decimal"
          maxLength={13}
          placeholder="Не указано"
          value={total}
          onInput={ev => setTotal(ev.currentTarget.value)}
        />
      </label>
      {invalid && <p role="alert">Укажите сумму с точностью до копейки или оставьте поле пустым.</p>}
      <label class="jr-check">
        <input type="checkbox" checked={complete} onChange={ev => setComplete(ev.currentTarget.checked)} />
        Подтверждаю, что все платежи по начислению учтены
      </label>
      <p class="jr-note">
        {category === 'tax'
          ? 'Налог вводится по документу за выбранный период.'
          : 'В расчёте заказа можно указать долю общей затраты за этот месяц.'}{' '}
        Фактический платёж записывается отдельно.
      </p>
      <CheckButton disabled={invalid || !source.trim() || !title.trim()} />
    </form>
  );
}
function BankFields({ ctrl, editor: { row }, preview }: Fields<'bank'>) {
  const today = workshopDay();
  const [day, setDay] = useState(row?.moved_on || today);
  const [entered, setEntered] = useState(row ? decimal(row.amount_kopeks) : '');
  const [confirmed, setConfirmed] = useState(false);
  const [selected, setSelected] = useState(() => new Set((row?.lines || []).map(l => l.order_id)));
  const [query, setQuery] = useState('');
  const { pending, data } = useDetail<{ acts: Act[] }>(ctrl, 'acts');
  if (!data) return <>{pending}</>;
  const eligible = data.acts.filter(
    a =>
      a.amount_kopeks != null &&
      a.amount_kopeks > 0 &&
      ((row && a.receipt_id === row.id) ||
        (!a.receipt_id && a.status !== 'paid' && ['unknown', 'bank_byn'].includes(a.channel)))
  );
  const chosen = eligible.filter(a => selected.has(a.order_id));
  const unavailable = row?.lines?.filter(l => !eligible.some(a => a.order_id === l.order_id)) || [];
  const total = chosen.reduce((n, a) => n + BigInt(a.amount_kopeks!), 0n);
  const cents = hundredths(entered);
  const valid =
    !!cents &&
    cents > 0 &&
    BigInt(cents) === total &&
    !!selected.size &&
    chosen.length === selected.size &&
    !!day &&
    day <= today &&
    confirmed;
  return (
    <form
      class="jr-form"
      onSubmit={event => {
        event.preventDefault();
        if (!valid) return;
        preview({
          action: row ? 'bank_replace' : 'bank_add',
          payload: {
            ...(row ? { id: row.id } : {}),
            received_on: day,
            amount_kopeks: cents,
            confirm_alfort: true,
            lines: chosen.map(a => ({
              order_id: a.order_id,
              expected_version: a.version,
              amount_kopeks: a.amount_kopeks,
            })),
          },
        });
      }}
    >
      {row && <p class="jr-warning">При замене обновляется весь платёж. Отметки исключённых актов восстановятся.</p>}
      {unavailable.map(line => (
        <div key={line.order_id} class="jr-warning">
          <p>
            Акт № {line.number} · {line.vehicle} · {display(line.amount_kopeks)}. Для нового платежа недоступен.
            Исходная строка останется в истории.
          </p>
          <label class="jr-check">
            <input
              type="checkbox"
              checked={!selected.has(line.order_id)}
              onChange={event => {
                const next = new Set(selected);
                if (event.currentTarget.checked) next.delete(line.order_id);
                else next.add(line.order_id);
                setSelected(next);
                setConfirmed(false);
              }}
            />
            Исключить из замены
          </label>
        </div>
      ))}
      <div class="jr-fields">
        <label>
          Дата поступления
          <input
            name="received_on"
            type="date"
            min="0001-01-01"
            max={today}
            required
            value={day}
            onInput={e => {
              setDay(e.currentTarget.value);
              setConfirmed(false);
            }}
          />
        </label>
        <label>
          Сумма по выписке, BYN
          <input
            name="amount"
            inputMode="decimal"
            maxLength={13}
            required
            value={entered}
            onInput={e => {
              setEntered(e.currentTarget.value);
              setConfirmed(false);
            }}
          />
        </label>
      </div>
      <label>
        Акты для сверки
        <input
          type="search"
          value={query}
          placeholder="Номер акта или автомобиль"
          onInput={e => setQuery(e.currentTarget.value)}
        />
      </label>
      {!eligible.length && <p class="jr-note">Нет доступных актов с известной положительной суммой.</p>}
      <div class="jr-candidates">
        {eligible
          .filter(a => [a.vehicle, a.number].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
          .map(a => (
            <label key={a.order_id} class="jr-check">
              <input
                type="checkbox"
                name="acts"
                value={a.order_id}
                checked={selected.has(a.order_id)}
                onChange={e => {
                  const next = new Set(selected);
                  if (e.currentTarget.checked) next.add(a.order_id);
                  else next.delete(a.order_id);
                  setSelected(next);
                  setConfirmed(false);
                }}
              />
              <span>
                № {a.number} · {a.vehicle}
                <small>{formatOrderDay(a.act_date)}</small>
              </span>
              <b>{display(a.amount_kopeks)}</b>
            </label>
          ))}
      </div>
      <div class="jr-paper">
        <Pair label={'Выбрано актов · ' + chosen.length}>{money(total)}</Pair>
        <Pair label="Разница">{cents === null ? '—' : money(BigInt(cents) - total)}</Pair>
        {selected.size !== chosen.length && <p role="alert">Не все акты доступны. Проверьте прежний платёж.</p>}
      </div>
      <label class="jr-check">
        <input type="checkbox" checked={confirmed} onChange={ev => setConfirmed(ev.currentTarget.checked)} />
        Подтверждаю поступление ALFORT по выписке
      </label>
      <CheckButton disabled={!valid} />
    </form>
  );
}

const keyOf = (o: CashOrder) => (o.custom ? 'custom-' : '') + o.id;
const cashOrderName = (o: CurrentOrder) =>
  [o.vehicle, maskedVin(o.vin || o.vin_suffix || ''), o.custom ? 'Кастомный' : '', formatOrderDay(o.order_day)]
    .filter(Boolean)
    .join(' · ');
function CashFields({ ctrl, editor, preview }: Fields<'cash'>) {
  const { row, expense, mechanic, visit } = editor;
  const [kind, setKind] = useState<Kind>(row ? entryKind(row) : editor.kind || 'mechanic');
  const [day, setDay] = useState(row?.moved_on || workshopDay());
  const [method, setMethod] = useState(row?.method === 'bank_byn' ? 'bank_byn' : 'cash');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<string>(
    row?.order_id ? visitKey({ order_id: row.order_id, custom: row.custom }) : visit ? visitKey(visit) : ''
  );
  const [mechanicId, setMechanic] = useState(mechanic?.mechanic_id || row?.mechanic_id || '');
  const [contractor, setContractor] = useState(row?.kind === 'contractor' ? row.payee || '' : '');
  const [charge, setCharge] = useState(expense?.id || row?.expense_id || '');
  const [amount, setAmount] = useState(row ? decimal(row.amount_kopeks) : '');
  const [note, setNote] = useState(row?.note || '');
  const [sourceConfirmed, setSourceConfirmed] = useState(false);
  const marker = kind === 'mechanic_unpaid',
    isCash = kind === 'customer_cash',
    isWorker = marker || kind === 'mechanic';
  const needVisit = isCash || isWorker || kind === 'contractor';
  const needExpense = kind === 'tax' || kind === 'other' || kind === 'rent';
  const initialId = row?.order_id || visit?.order_id,
    custom = row?.custom || !!visit?.custom;
  const choices = useRead<CurrentOrder[]>(
    ctrl.client,
    'garage_cash_entry_orders',
    { p_kind: kind, p_query: query.trim() },
    !needVisit
  );
  const original = useRead<CurrentOrder>(
    ctrl.client,
    'garage_report_detail',
    { p_month: ctrl.month + '-01', p_scope: 'cash_order', p_id: initialId, p_custom: custom },
    !needVisit || !initialId || !!query.trim()
  );
  const accounts = useRead<PayoutAccount[]>(ctrl.client, 'garage_mechanic_accounts', {}, !isWorker);
  const expenses = useRead<{ expenses: Expense[] }>(
    ctrl.client,
    'garage_report_detail',
    {
      p_month: ctrl.month + '-01',
      p_scope: 'charges',
    },
    !needExpense
  );
  const orders = (choices.data || []).slice();
  if (
    original.data &&
    (!isCash || original.data.customer_allowed) &&
    !orders.some(o => keyOf(o) === keyOf(original.data!))
  )
    orders.unshift(original.data);
  const selected = orders.find(o => keyOf(o) === selection);
  const recipients = payoutRecipients(accounts.data || []);
  const eligible = expenses.data?.expenses.filter(x => x.category === kind) || [];
  const known = isCash ? selected?.customer_kopeks : null;
  const amountKopeks = marker ? 0 : hundredths(amount);
  const valid =
    (!needVisit || !!selected) &&
    (!isWorker || recipients.some(r => r.id === mechanicId)) &&
    (kind !== 'contractor' || !!contractor.trim()) &&
    (!isCash || (known != null ? amountKopeks === known : sourceConfirmed)) &&
    (!needExpense || (kind !== 'tax' && !charge) || eligible.some(x => x.id === charge)) &&
    (marker || (amountKopeks != null && amountKopeks > 0)) &&
    !!day &&
    day <= workshopDay();
  const choose = (key: string) => {
    const choice = orders.find(o => keyOf(o) === key);
    setSelection(key);
    setSourceConfirmed(false);
    if (isCash) setAmount(choice?.customer_kopeks == null ? '' : decimal(choice.customer_kopeks));
  };
  return (
    <form
      class="jr-form"
      onSubmit={event => {
        event.preventDefault();
        if (!valid) return;
        preview({
          action: row ? 'cash_replace' : 'cash_add',
          payload: {
            ...(row ? { id: row.id } : {}),
            kind: kind === 'tax' ? 'other' : kind,
            moved_on: day,
            amount_kopeks: amountKopeks,
            method: marker ? 'none' : isCash ? 'cash' : method,
            order_id: needVisit ? selected!.id : null,
            custom: needVisit && !!selected?.custom,
            mechanic_id: isWorker ? mechanicId : null,
            contractor: kind === 'contractor' ? contractor.trim() : null,
            note: note.trim(),
            confirmed_from_source: isCash && known == null && sourceConfirmed,
            expense_id: needExpense && charge ? charge : null,
          },
        });
      }}
    >
      {row && (
        <Pair label="Исходная сумма">{row.kind === 'mechanic_unpaid' ? 'Нет движения' : money(row.amount_kopeks)}</Pair>
      )}
      <label>
        Вид операции
        <select
          name="kind"
          value={kind}
          onChange={e => {
            setKind(e.currentTarget.value as Kind);
            setSelection('');
            setQuery('');
            setCharge('');
            setAmount('');
            setSourceConfirmed(false);
          }}
        >
          {Object.entries(journalKinds)
            .filter(([id]) => id !== 'alfort')
            .map(([id, title]) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
        </select>
      </label>
      {needVisit && (
        <>
          <label>
            Поиск заказа
            <input
              type="search"
              maxLength={120}
              value={query}
              placeholder="Автомобиль или VIN"
              onInput={e => {
                setQuery(e.currentTarget.value);
                choose('');
              }}
            />
          </label>
          {choices.pending}
          {original.pending}
          <label>
            Заказ
            <select required value={selection} name="order_id" onChange={e => choose(e.currentTarget.value)}>
              <option value="">Выберите заказ</option>
              {orders.map(o => (
                <option key={keyOf(o)} value={keyOf(o)}>
                  {cashOrderName(o)}
                </option>
              ))}
            </select>
          </label>
          {choices.data && !orders.length && <p class="jr-note">Подходящих заказов нет.</p>}
        </>
      )}
      {isWorker && (
        <>
          {accounts.pending}
          <label>
            Механик
            <select name="mechanic_id" required value={mechanicId} onChange={e => setMechanic(e.currentTarget.value)}>
              <option value="">Выберите механика</option>
              {recipients.map(r => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {kind === 'contractor' && (
        <label>
          Подрядчик
          <input
            name="contractor"
            required
            maxLength={120}
            value={contractor}
            onInput={e => setContractor(e.currentTarget.value)}
          />
        </label>
      )}
      {needExpense && (
        <>
          {expenses.pending}
          <label>
            Начисление за период
            <select
              name="expense_id"
              required={kind === 'tax'}
              value={charge}
              onChange={e => setCharge(e.currentTarget.value)}
            >
              <option value="">{kind === 'tax' ? 'Выберите налог' : 'Без привязки'}</option>
              {eligible.map(e => (
                <option key={e.id} value={e.id}>
                  {e.title} · {monthLabel(e.period_start)} · {display(e.amount_kopeks)}
                </option>
              ))}
            </select>
          </label>
          {kind === 'tax' && !eligible.length && expenses.data && (
            <p class="jr-note">Сначала создайте начисление в разделе «Налоги».</p>
          )}
        </>
      )}
      {isCash &&
        selected &&
        (known == null ? (
          <label class="jr-check">
            <input
              type="checkbox"
              required
              checked={sourceConfirmed}
              onChange={e => setSourceConfirmed(e.currentTarget.checked)}
            />
            Подтверждаю полную сумму наличными по источнику
          </label>
        ) : (
          <Pair label="Полная сумма по заказу">{money(known)}</Pair>
        ))}
      {!marker && (
        <label>
          Сумма, BYN
          <input
            name="amount"
            inputMode="decimal"
            maxLength={13}
            value={amount}
            required
            placeholder="0,00"
            onInput={e => setAmount(e.currentTarget.value)}
          />
        </label>
      )}
      {amount && !marker && (amountKopeks == null || amountKopeks <= 0) && (
        <p role="alert">Нужна положительная сумма с точностью до копейки.</p>
      )}
      {known != null && amountKopeks !== known && <p role="alert">Сумма должна совпасть с ценой заказа.</p>}
      <div class="jr-fields">
        <label>
          Дата операции
          <input
            type="date"
            name="moved_on"
            required
            min="0001-01-01"
            max={workshopDay()}
            value={day}
            onInput={e => setDay(e.currentTarget.value)}
          />
        </label>
        {!marker && !isCash && (
          <label>
            Способ
            <select value={method} name="method" onChange={e => setMethod(e.currentTarget.value)}>
              <option value="cash">Наличные</option>
              <option value="bank_byn">Б/н BYN</option>
            </select>
          </label>
        )}
      </div>
      <label>
        Комментарий
        <textarea name="note" maxLength={500} value={note} onInput={e => setNote(e.currentTarget.value)} />
      </label>
      <CheckButton disabled={!valid} />
    </form>
  );
}
export function JournalEditor({ editor, ...ctrl }: Controls & { editor: Editor }) {
  return (
    <ReviewChange ctrl={ctrl}>
      {preview => {
        const props = { ctrl, preview };
        switch (editor.type) {
          case 'void':
            return <ConfirmVoid {...props} editor={editor} />;
          case 'act':
            return <ActFields {...props} editor={editor} />;
          case 'cash':
            return <CashFields {...props} editor={editor} />;
          case 'bank':
            return <BankFields {...props} editor={editor} />;
          case 'expense':
            return <ExpenseFields {...props} editor={editor} />;
          default:
            return <JournalOrderFields {...props} editor={editor} />;
        }
      }}
    </ReviewChange>
  );
}
