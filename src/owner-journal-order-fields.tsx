import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { CustomOrder } from './custom-order-model';
import { formatOrderDay } from './order-calendar';
import { previewExcessKopeks, type Payroll } from './order-payroll-model';
import {
  amounts,
  enterAmount,
  prepareResult,
  resultDraft,
  type Amount,
  type ResultTerms,
} from './owner-order-results-model';
import { equalAmounts, hundredths, initialAmounts, title, type PayItem } from './pay-model';
import {
  asCents,
  display,
  sourceDrift,
  visitKey,
  type Draft,
  type Key,
  type VisitDetail,
  type Expense,
} from './owner-journal-model';
import { Empty, Pair, useDetail, useRead, type Controls, type Editor } from './owner-journal-ui';

type OrderEditor = Extract<Editor, { type: 'result' | 'film' | 'payroll' | 'custom' | 'legacy' }>;
type Preview = (draft: Draft) => void;
type Props = { ctrl: Controls; editor: OrderEditor; preview: Preview };
type Prepared = Draft | { error: string };

const resultLabels: Record<Amount, string> = {
  revenue_kopeks: 'Выручка',
  consumables_kopeks: 'Расходники',
  labor_kopeks: 'Начисления за работу',
  rent_kopeks: 'Аренда по заказу',
  other_kopeks: 'Прочие расходы по заказу',
};

function JournalForm({
  label,
  preview,
  prepare,
  children,
}: {
  label: string;
  preview: Preview;
  prepare(): Prepared;
  children: ComponentChildren;
}) {
  const [error, setError] = useState('');
  function submit(event: SubmitEvent) {
    event.preventDefault();
    const draft = prepare();
    if ('error' in draft) {
      setError(draft.error);
      return;
    }
    setError('');
    preview(draft);
  }
  return (
    <form class="jr-form" aria-label={label} onSubmit={submit} onInput={() => error && setError('')}>
      {children}
      {error && (
        <p class="jr-warning" role="alert">
          {error}
        </p>
      )}
      <div class="jr-buttons">
        <button type="submit" class="button button-primary">
          Проверить изменения
        </button>
      </div>
    </form>
  );
}

function MoneyField({
  label,
  value,
  change,
  name,
  task,
  mechanic,
  required = false,
}: {
  label: string;
  value: string;
  change(value: string): void;
  name?: string;
  task?: string;
  mechanic?: string;
  required?: boolean;
}) {
  return (
    <label>
      {label}, BYN
      <input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        maxLength={14}
        name={name}
        data-film-task={task}
        data-legacy-mechanic={mechanic}
        required={required}
        value={value}
        placeholder={required ? undefined : 'Неизвестно'}
        onInput={event => change(event.currentTarget.value)}
      />
    </label>
  );
}

function ConfirmZero({ checked, change }: { checked: boolean; change(value: boolean): void }) {
  return (
    <label class="jr-note">
      <input
        type="checkbox"
        name="zero-confirmed"
        required
        checked={checked}
        onChange={event => change(event.currentTarget.checked)}
      />
      Подтверждаю сумму 0,00 BYN
    </label>
  );
}

function ResultSource({
  label,
  saved,
  current,
  action,
  copy,
}: {
  label: string;
  saved: string;
  current: string;
  action: string;
  copy?: () => void;
}) {
  return (
    <div class="jr-paper">
      <strong>{label}</strong>
      <Pair label="Сохранено в результате">{saved}</Pair>
      <Pair label="В источнике">{current}</Pair>
      {copy && (
        <button class="button button-small" type="button" onClick={copy}>
          {action}
        </button>
      )}
    </div>
  );
}

function ResultForm({
  data,
  terms,
  preview,
  charges,
}: {
  data: VisitDetail;
  terms: ResultTerms;
  preview: Preview;
  charges: Expense[];
}) {
  const { order, result } = data;
  const { saved, reference } = result;
  const [draft, setDraft] = useState(() => resultDraft(result));
  const [alternateLabor, setAlternateLabor] = useState('');
  const [filmTermsVersion, setFilmTermsVersion] = useState<number | null>(null);
  const [links, setLinks] = useState({ rent: result.rent_id || '', other: result.other_id || '' });
  const allocations = (['rent', 'other'] as const).map(kind => {
    const key = kind === 'rent' ? 'rent_kopeks' : 'other_kopeks';
    const prior = kind === 'rent' ? result.rent_id : result.other_id;
    const value = hundredths(draft[key]);
    const options = charges.filter(
      e =>
        e.category === kind &&
        e.period_start.slice(0, 7) === draft.work_date.slice(0, 7) &&
        !e.voided_at &&
        e.amount_kopeks != null
    );
    const selected = options.find(e => e.id === links[kind]);
    const available = selected
      ? BigInt(selected.amount_kopeks!) -
        (asCents(selected.allocated_kopeks) ?? 0n) +
        (prior === selected.id ? BigInt(saved?.[key] ?? 0) : 0n)
      : null;
    const error =
      value && options.length && !links[kind]
        ? 'Уточните, как учитывать расход по заказу.'
        : links[kind] && links[kind] !== 'separate' && !selected
          ? 'Проверьте месяц общей затраты или выберите отдельный расход.'
          : selected && (!value || BigInt(value) > available!)
            ? 'Доля должна быть больше нуля и не превышать доступную сумму.'
            : '';
    return { kind, options, value, selected, available, error };
  });
  const presetFilm = order.custom ? terms.custom_film_kopeks : terms.geely_film_kopeks;
  const tint = saved?.tint_assigned ? saved : terms;
  const drift = sourceDrift(result);
  const dateChanged = Boolean(saved && reference.work_date && saved.work_date !== reference.work_date);
  const copyAmount = (key: Amount, value: number, version: number | null = null) => {
    if (key === 'consumables_kopeks') setFilmTermsVersion(version);
    setDraft(current => ({ ...current, [key]: enterAmount(value) }));
  };
  function prepare(): Prepared {
    const prepared = prepareResult(draft, saved, terms, filmTermsVersion);
    if ('error' in prepared) return prepared;
    for (const entry of allocations) if (entry.error) return { error: entry.error };
    return {
      action: 'result_save',
      payload: {
        order_id: order.order_id,
        custom: order.custom,
        expected_version: prepared.version,
        expected_terms_version: prepared.expectedTerms,
        source_token: result.source_token,
        result: prepared.values,
        rent_id: allocations[0].selected?.id || null,
        other_id: allocations[1].selected?.id || null,
      },
    };
  }
  return (
    <JournalForm label="Результат по заказу" preview={preview} prepare={prepare}>
      {(dateChanged || drift.length > 0) && (
        <p class="jr-warning">Сверьте сохранённые значения с заказом. Подстановки меняют черновик.</p>
      )}
      <p class="jr-note">Пустое поле оставляет сумму неизвестной. Укажите 0, если расхода не было.</p>
      <div class="jr-fields">
        <label>
          Дата выполнения
          <input
            type="date"
            name="work_date"
            min="0001-01-01"
            max="9999-12-31"
            required
            value={draft.work_date}
            onInput={event => setDraft({ ...draft, work_date: event.currentTarget.value })}
          />
        </label>
        {amounts.map(key => (
          <MoneyField
            key={key}
            name={key}
            label={key === 'labor_kopeks' && draft.tint_assigned ? 'Начисления остальным' : resultLabels[key]}
            value={draft[key]}
            change={value => {
              if (key === 'consumables_kopeks') setFilmTermsVersion(null);
              setDraft(current => ({ ...current, [key]: value }));
            }}
          />
        ))}
      </div>
      {allocations.map(({ kind, options, value, available, error }) =>
        links[kind] || (value && options.length) ? (
          <div key={kind}>
            <label>
              {kind === 'rent' ? 'Как учитывать аренду' : 'Как учитывать прочие расходы'}
              <select
                name={kind + '_id'}
                value={links[kind]}
                onChange={event => setLinks({ ...links, [kind]: event.currentTarget.value })}
              >
                <option value="">Выберите основание</option>
                <option value="separate">Отдельный расход по этому заказу</option>
                {options.map(item => (
                  <option key={item.id} value={item.id}>
                    Доля · {item.title} · {display(item.amount_kopeks)}
                  </option>
                ))}
              </select>
            </label>
            {available != null && (
              <p class="jr-note">Доступно {display(available)}. Эта доля уже входит в общую затрату за месяц.</p>
            )}
            {error && links[kind] && <p class="jr-warning">{error}</p>}
          </div>
        ) : null
      )}
      {tint.tint_kopeks != null && (
        <div>
          <label>
            <input
              type="checkbox"
              name="tint_assigned"
              checked={draft.tint_assigned}
              onChange={event => {
                setAlternateLabor(draft.labor_kopeks);
                setDraft({ ...draft, tint_assigned: event.currentTarget.checked, labor_kopeks: alternateLabor });
              }}
            />
            Учесть тонировку отдельно
          </label>
          <p class="jr-note">
            {tint.tint_payee} · {display(tint.tint_kopeks)} за машину.
            {draft.tint_assigned && ' В поле «Начисления остальным» укажите начисления без тонировки.'}
          </p>
        </div>
      )}
      <details open={Boolean(dateChanged || drift.length)}>
        <summary>Сверить с данными заказа</summary>
        <ResultSource
          label="Дата выполнения"
          action="Подставить дату"
          saved={saved?.work_date ? formatOrderDay(saved.work_date) : 'Не сохранена'}
          current={reference.work_date ? formatOrderDay(reference.work_date) : 'Нет даты'}
          copy={reference.work_date ? () => setDraft({ ...draft, work_date: reference.work_date! }) : undefined}
        />
        <ResultSource
          label={reference.issued_act ? 'Зафиксированная сумма акта' : 'Цена клиента'}
          action="Подставить выручку"
          saved={display(saved?.revenue_kopeks)}
          current={display(reference.revenue_kopeks)}
          copy={
            reference.revenue_kopeks != null ? () => copyAmount('revenue_kopeks', reference.revenue_kopeks!) : undefined
          }
        />
        <ResultSource
          label="Плёнка по заказу"
          action="Подставить плёнку"
          saved={display(saved?.consumables_kopeks)}
          current={display(reference.film_kopeks)}
          copy={
            reference.film_kopeks != null ? () => copyAmount('consumables_kopeks', reference.film_kopeks!) : undefined
          }
        />
        {reference.film_kopeks == null && presetFilm != null && (
          <button
            type="button"
            class="button button-small"
            onClick={() => copyAmount('consumables_kopeks', presetFilm, terms.version)}
          >
            {order.custom ? 'Подставить ставку для кастомного заказа' : 'Подставить ставку, если это Geely'} ·{' '}
            {display(presetFilm)}
          </button>
        )}
        <ResultSource
          label="Начисления по работам"
          action="Подставить начисления"
          saved={display(saved?.labor_kopeks)}
          current={display(reference.labor_kopeks)}
          copy={
            reference.labor_kopeks != null && !reference.separate_custom_amounts && !draft.tint_assigned
              ? () => copyAmount('labor_kopeks', reference.labor_kopeks!)
              : undefined
          }
        />
        {reference.other_kopeks != null && <ResultSource
          label="Расходы по заказу"
          action="Подставить расходы"
          saved={display(saved?.other_kopeks)}
          current={display(reference.other_kopeks)}
          copy={() => { copyAmount('other_kopeks', reference.other_kopeks!); setLinks(current => ({ ...current, other: 'separate' })); }}
        />}
        {reference.separate_custom_amounts && (
          <p class="jr-note">В кастомном заказе есть отдельные суммы. Сверьте их с работами перед вводом начислений.</p>
        )}
      </details>
    </JournalForm>
  );
}

function ResultFields({ ctrl, visit, preview }: { ctrl: Controls; visit: Key; preview: Preview }) {
  const detail = useDetail<VisitDetail>(ctrl, 'visit', visit.order_id, visit.custom);
  const terms = useRead<ResultTerms>(ctrl.client, 'garage_order_result_terms', {});
  const charges = useDetail<{ expenses: Expense[] }>(ctrl, 'charges');
  if (!detail.data || !terms.data || !charges.data) return <>{detail.pending || terms.pending || charges.pending}</>;
  return <ResultForm data={detail.data} terms={terms.data} charges={charges.data.expenses} preview={preview} />;
}

type FilmMode = 'order' | 'works';
type Film = {
  mode: FilmMode;
  amount_kopeks: number | null;
  version: number;
  price_token: string;
  editable?: boolean;
  price_changed?: boolean;
  lines: { task_id: string; status: string; work_code: string; name: string; amount_kopeks: number | null }[];
};

function FilmForm({ visit, data, preview }: { visit: Key; data: Film; preview: Preview }) {
  const [mode, setMode] = useState(data.mode);
  const [orderAmount, setOrderAmount] = useState(() => enterAmount(data.amount_kopeks));
  const [workAmounts, setWorkAmounts] = useState(() =>
    Object.fromEntries(data.lines.map(line => [line.task_id, enterAmount(line.amount_kopeks)]))
  );
  const lines = data.lines.filter(
    line => line.status !== 'cancelled' && !['OPS_PREP', 'OPS_HEAT'].includes(line.work_code)
  );
  function prepare(): Prepared {
    let amount: number | null = null;
    const works: Record<string, number> = {};
    if (mode === 'order') {
      amount = hundredths(orderAmount);
      if (orderAmount.trim() && amount == null)
        return { error: 'Введите сумму расхода с точностью до двух знаков после запятой.' };
    } else {
      for (const line of lines) {
        const value = workAmounts[line.task_id];
        if (!value?.trim()) continue;
        const kopeks = hundredths(value);
        if (kopeks == null) return { error: 'Проверьте суммы расхода по работам.' };
        works[line.task_id] = kopeks;
      }
    }
    const unchanged =
      mode === data.mode &&
      (mode === 'order'
        ? amount === data.amount_kopeks
        : lines.every(line => (works[line.task_id] ?? null) === line.amount_kopeks));
    if ((unchanged && !data.price_changed) || (data.version === 0 && amount == null && !Object.keys(works).length)) {
      return { error: 'Укажите расход для выбранного способа учёта.' };
    }
    return {
      action: 'film_save',
      payload: {
        order_id: visit.order_id,
        custom: visit.custom,
        expected_version: data.version,
        price_token: data.price_token,
        mode,
        amount_kopeks: amount,
        works,
      },
    };
  }
  return (
    <JournalForm label="Расход плёнки по заказу" preview={preview} prepare={prepare}>
      <label>
        Способ учёта плёнки
        <select
          name="film-mode"
          value={mode}
          onChange={event => setMode(event.currentTarget.value === 'works' ? 'works' : 'order')}
        >
          <option value="order">За весь автомобиль</option>
          <option value="works" disabled={!lines.length}>
            По работам
          </option>
        </select>
      </label>
      {mode !== data.mode && (
        <p class="jr-warning">
          {mode === 'works'
            ? 'После подтверждения суммы по работам заменят общий расход за автомобиль.'
            : 'После подтверждения общий расход заменит сохранённую разбивку по работам.'}
        </p>
      )}
      {data.price_changed && (
        <p class="jr-warning">Цены в заказе изменились после записи расхода. Сверьте расход с текущим заказом.</p>
      )}
      <p class="jr-note">
        Укажите стоимость использованной плёнки. Пустое поле оставляет расход неизвестным. Если плёнка не
        использовалась, укажите 0.
      </p>
      {mode === 'order' ? (
        <MoneyField label="Расход за автомобиль" name="film-order-amount" value={orderAmount} change={setOrderAmount} />
      ) : lines.length > 0 ? (
        <div class="jr-fields">
          {lines.map(line => (
            <MoneyField
              key={line.task_id}
              task={line.task_id}
              label={line.name}
              value={workAmounts[line.task_id] || ''}
              change={value => setWorkAmounts(current => ({ ...current, [line.task_id]: value }))}
            />
          ))}
        </div>
      ) : (
        <Empty>В заказе нет работ, по которым можно указать расход.</Empty>
      )}
    </JournalForm>
  );
}

function FilmFields({ ctrl, visit, preview }: { ctrl: Controls; visit: Key; preview: Preview }) {
  const { data, pending } = useRead<Film>(ctrl.client, 'garage_order_film', { p_order_id: visit.order_id });
  if (!data) return pending;
  if (data.editable === false) return <Empty>Расход на плёнку этого заказа доступен для просмотра.</Empty>;
  return <FilmForm visit={visit} data={data} preview={preview} />;
}

function PayrollForm({
  visit,
  data,
  preferred,
  preview,
}: {
  visit: Key;
  data: Payroll;
  preferred?: string;
  preview: Preview;
}) {
  const first = data.people.find(person => person.mechanic_id === preferred) ?? data.people[0];
  const [id, setId] = useState(first.mechanic_id);
  const [mode, setMode] = useState<'manual' | 'automatic'>('manual');
  const [amount, setAmount] = useState(() => enterAmount(first.kopeks));
  const [zero, setZero] = useState(false);
  const selected = data.people.find(person => person.mechanic_id === id) ?? first;
  const entered = mode === 'manual' ? hundredths(amount) : null;
  const proposed = mode === 'manual' ? entered : selected.automatic_kopeks;
  const excess = previewExcessKopeks(data, id, proposed);
  function prepare(): Prepared {
    if (mode === 'manual' && entered == null)
      return { error: 'Введите начисление с точностью до двух знаков после запятой.' };
    if (entered === 0 && !zero) return { error: 'Подтвердите нулевое начисление.' };
    if (mode === 'automatic' && selected.override_kopeks == null)
      return { error: 'Для исполнителя уже действует сумма по расчёту.' };
    if (mode === 'manual' && entered === selected.override_kopeks)
      return { error: 'Укажите новое начисление или верните сумму по расчёту.' };
    return {
      action: 'payroll_save',
      payload: {
        order_id: visit.order_id,
        custom: visit.custom,
        expected_token: data.token,
        mechanic_id: id,
        amount_kopeks: entered,
        zero_confirmed: zero && entered === 0,
      },
    };
  }
  return (
    <JournalForm label="Начисление по заказу" preview={preview} prepare={prepare}>
      <label>
        Исполнитель
        <select
          name="payroll-person"
          value={id}
          onChange={event => {
            const next = data.people.find(person => person.mechanic_id === event.currentTarget.value);
            if (!next) return;
            setId(next.mechanic_id);
            setAmount(enterAmount(next.kopeks));
            setMode('manual');
            setZero(false);
          }}
        >
          {data.people.map(person => (
            <option key={person.mechanic_id} value={person.mechanic_id}>
              {person.name}
            </option>
          ))}
        </select>
      </label>
      <div class="jr-paper">
        <Pair label="Начислено сейчас">{display(selected.kopeks)}</Pair>
        <Pair label="По сохранённому расчёту">{display(selected.automatic_kopeks)}</Pair>
      </div>
      <label>
        Сумма начисления
        <select
          name="payroll-mode"
          value={mode}
          onChange={event => {
            setMode(event.currentTarget.value === 'automatic' ? 'automatic' : 'manual');
            setZero(false);
          }}
        >
          <option value="manual">Указать вручную</option>
          <option value="automatic" disabled={selected.override_kopeks == null}>
            Вернуть сумму по расчёту
          </option>
        </select>
      </label>
      {mode === 'manual' && (
        <MoneyField
          required
          label="Новое начисление"
          name="payroll-amount"
          value={amount}
          change={value => {
            setAmount(value);
            setZero(false);
          }}
        />
      )}
      {entered === 0 && <ConfirmZero checked={zero} change={setZero} />}
      {excess != null && excess > 0 && <p class="jr-warning">Начисления превысят лимит на {display(excess)}.</p>}
      <p class="jr-note">
        Здесь меняется начисление выбранному исполнителю. Выдача денег записывается отдельной операцией.
      </p>
    </JournalForm>
  );
}

function PayrollFields({
  ctrl,
  visit,
  preferred,
  preview,
}: {
  ctrl: Controls;
  visit: Key;
  preferred?: string;
  preview: Preview;
}) {
  const { data, pending } = useRead<Payroll>(ctrl.client, 'garage_order_payroll', { p_order_id: visit.order_id });
  if (!data) return pending;
  if (!data.applicable || !data.closed || !data.people.length)
    return <Empty>У заказа нет сохранённого расчёта для исправления.</Empty>;
  return <PayrollForm visit={visit} data={data} preferred={preferred} preview={preview} />;
}

function LegacyForm({
  visit,
  task,
  choices,
  choose,
  preview,
}: {
  visit: Key;
  task: PayItem;
  choices: PayItem[];
  choose(id: string): void;
  preview: Preview;
}) {
  const [values, setValues] = useState(() => initialAmounts(task));
  const [zero, setZero] = useState(false);
  const [acceptedRoster, setAcceptedRoster] = useState(false);
  const chosen = task.candidates.filter(person => person.mechanic_id in values);
  const missing = task.shares.filter(
    share => !task.candidates.some(person => person.mechanic_id === share.mechanic_id)
  );
  const entered = chosen.map(person => ({
    mechanic_id: person.mechanic_id,
    kopeks: hundredths(values[person.mechanic_id]),
  }));
  const partial = entered.reduce((sum, item) => sum + (item.kopeks ?? 0), 0);
  const inRange = partial <= 999_999_999_999;
  const valid = chosen.length > 0 && inRange && entered.every(item => item.kopeks != null);
  const canSplit =
    inRange &&
    entered.some(item => item.kopeks != null) &&
    entered.every(item => item.kopeks != null || !values[item.mechanic_id].trim());
  function change(next: Record<string, string>) {
    setValues(next);
    setZero(false);
  }
  function prepare(): Prepared {
    if (!valid) return { error: 'Введите допустимую сумму для каждого выбранного исполнителя.' };
    if (partial === 0 && !zero) return { error: 'Подтвердите нулевое начисление.' };
    if (missing.length && !acceptedRoster) return { error: 'Подтвердите актуальный состав исполнителей.' };
    return {
      action: 'legacy_pay',
      payload: {
        order_id: visit.order_id,
        custom: visit.custom,
        task_id: task.task_id,
        expected_version: task.version,
        amounts: entered,
        zero_confirmed: partial === 0 && zero,
      },
    };
  }
  return (
    <JournalForm label="Начисления по исторической работе" preview={preview} prepare={prepare}>
      <label>
        Работа
        <select name="legacy-task" value={task.task_id} onChange={event => choose(event.currentTarget.value)}>
          {choices.map(item => (
            <option key={item.task_id} value={item.task_id}>
              {title(item)}
            </option>
          ))}
        </select>
      </label>
      <Pair label="Сохранённое начисление">{display(task.pool_kopeks)}</Pair>
      {task.candidates.map(person => (
        <div key={person.mechanic_id} class="jr-paper">
          {person.former && (
            <label>
              <input
                type="checkbox"
                checked={person.mechanic_id in values}
                onChange={event => {
                  const next = { ...values };
                  if (event.currentTarget.checked) next[person.mechanic_id] = '';
                  else delete next[person.mechanic_id];
                  change(next);
                }}
              />{' '}
              Прежний участник · {person.name}
            </label>
          )}
          {person.mechanic_id in values && (
            <MoneyField
              required
              mechanic={person.mechanic_id}
              label={person.name}
              value={values[person.mechanic_id]}
              change={value => change({ ...values, [person.mechanic_id]: value })}
            />
          )}
        </div>
      ))}
      <Pair label="Итого после изменения" strong>
        {valid ? display(partial) : 'Не рассчитано'}
      </Pair>
      {chosen.length > 1 && (
        <button
          class="button button-small"
          type="button"
          disabled={!canSplit}
          onClick={() =>
            change(
              equalAmounts(
                chosen.map(person => person.mechanic_id),
                partial
              )
            )
          }
        >
          Разделить поровну
        </button>
      )}
      {valid && partial === 0 && <ConfirmZero checked={zero} change={setZero} />}
      {missing.length > 0 && (
        <div class="jr-warning">
          <p>Прежнее распределение включает исполнителей, которых сейчас нет в составе работы.</p>
          <ul>
            {missing.map(person => (
              <li key={person.mechanic_id}>
                {person.name} · {display(person.kopeks)}
              </li>
            ))}
          </ul>
          <label>
            <input
              type="checkbox"
              required
              checked={acceptedRoster}
              onChange={event => setAcceptedRoster(event.currentTarget.checked)}
            />{' '}
            Подтверждаю новый состав
          </label>
        </div>
      )}
    </JournalForm>
  );
}

function LegacyFields({ ctrl, visit, preview }: { ctrl: Controls; visit: Key; preview: Preview }) {
  const { data, pending } = useRead<PayItem[]>(ctrl.client, 'garage_pay_worklist', {});
  const [taskId, setTaskId] = useState('');
  if (!data) return pending;
  const choices = data.filter(
    item => item.order_id === visit.order_id && !item.order_payroll && item.candidates.length > 0
  );
  const task = choices.find(item => item.task_id === taskId) ?? choices[0];
  return task ? (
    <LegacyForm key={task.task_id} visit={visit} task={task} choices={choices} choose={setTaskId} preview={preview} />
  ) : (
    <Empty>Для этого заказа нет исторических работ с подтверждёнными исполнителями.</Empty>
  );
}

type CustomTarget =
  | { field: 'works'; work_id: string; mechanic_id: string }
  | { field: 'payments' | 'allocations'; line: number };
type CustomLine = { id: string; label: string; kopeks: number; target: CustomTarget };
const customGroups = {
  works: 'Начисления по работам',
  payments: 'Отдельные выплаты',
  allocations: 'Распределение средств',
};

function customLines(order: CustomOrder): CustomLine[] {
  const workLines: CustomLine[] = (order.works ?? []).flatMap(work =>
    work.payments.map(payment => ({
      id: 'work:' + work.id + ':' + payment.mechanic_id,
      label: work.name + ' · ' + payment.name,
      kopeks: payment.kopeks,
      target: { field: 'works', work_id: work.id, mechanic_id: payment.mechanic_id },
    }))
  );
  const otherLines = (['payments', 'allocations'] as const).flatMap(field =>
    (order[field] ?? []).map(
      (item, line): CustomLine => ({
        id: field + ':' + line,
        label:
          order[field].filter(other => other.name === item.name).length > 1
            ? item.name + ' · строка ' + (line + 1)
            : item.name,
        kopeks: item.kopeks,
        target: { field, line },
      })
    )
  );
  return [...workLines, ...otherLines];
}

function CustomForm({
  order,
  visit,
  lines,
  preview,
}: {
  order: CustomOrder;
  visit: Key;
  lines: CustomLine[];
  preview: Preview;
}) {
  const [lineId, setLineId] = useState(lines[0].id);
  const [amount, setAmount] = useState(() => enterAmount(lines[0].kopeks));
  const [zero, setZero] = useState(false);
  const line = lines.find(item => item.id === lineId) ?? lines[0];
  const entered = hundredths(amount);
  function prepare(): Prepared {
    if (entered == null) return { error: 'Введите сумму с точностью до двух знаков после запятой.' };
    if (entered === line.kopeks) return { error: 'Укажите новую сумму для выбранной строки.' };
    if (entered === 0 && !zero) return { error: 'Подтвердите нулевую сумму.' };
    return {
      action: 'custom_pay',
      payload: {
        order_id: visit.order_id,
        custom: visit.custom,
        expected_version: order.version,
        ...line.target,
        amount_kopeks: entered,
        zero_confirmed: entered === 0 && zero,
      },
    };
  }
  return (
    <JournalForm label="Сумма по кастомному заказу" preview={preview} prepare={prepare}>
      <label>
        Строка для изменения
        <select
          name="custom-line"
          value={lineId}
          onChange={event => {
            const next = lines.find(item => item.id === event.currentTarget.value);
            if (!next) return;
            setLineId(next.id);
            setAmount(enterAmount(next.kopeks));
            setZero(false);
          }}
        >
          {(Object.keys(customGroups) as (keyof typeof customGroups)[]).map(field => {
            const items = lines.filter(item => item.target.field === field);
            return (
              items.length > 0 && (
                <optgroup key={field} label={customGroups[field]}>
                  {items.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </optgroup>
              )
            );
          })}
        </select>
      </label>
      <div class="jr-paper">
        <Pair label="Сохранённая сумма">{display(line.kopeks)}</Pair>
      </div>
      <MoneyField
        required
        label="Новая сумма"
        name="custom-amount"
        value={amount}
        change={value => {
          setAmount(value);
          setZero(false);
        }}
      />
      {entered === 0 && <ConfirmZero checked={zero} change={setZero} />}
      <p class="jr-note">Чтобы записать фактическую выдачу денег, создайте отдельную операцию.</p>
    </JournalForm>
  );
}

function CustomFields({ ctrl, visit, preview }: { ctrl: Controls; visit: Key; preview: Preview }) {
  const { data, pending } = useRead<CustomOrder>(ctrl.client, 'garage_custom_orders', { p_order_id: visit.order_id });
  if (!data) return pending;
  if (data.status !== 'closed') return <Empty>В журнале доступны суммы закрытых кастомных заказов.</Empty>;
  const lines = customLines(data);
  return lines.length > 0 ? (
    <CustomForm order={data} visit={visit} lines={lines} preview={preview} />
  ) : (
    <Empty>В заказе пока нет начислений или отдельных сумм для исправления.</Empty>
  );
}

export function JournalOrderFields({ ctrl, editor, preview }: Props) {
  if (editor.type === 'result') {
    return <ResultFields key={visitKey(editor.visit)} ctrl={ctrl} visit={editor.visit} preview={preview} />;
  }
  const visit = editor.visit.order;
  const key = visitKey(visit);
  switch (editor.type) {
    case 'film':
      return <FilmFields key={key} ctrl={ctrl} visit={visit} preview={preview} />;
    case 'payroll':
      return (
        <PayrollFields
          key={key + ':' + (editor.share?.mechanic_id ?? '')}
          ctrl={ctrl}
          visit={visit}
          preferred={editor.share?.mechanic_id}
          preview={preview}
        />
      );
    case 'legacy':
      return <LegacyFields key={key} ctrl={ctrl} visit={visit} preview={preview} />;
    case 'custom':
      return <CustomFields key={key} ctrl={ctrl} visit={visit} preview={preview} />;
  }
}
