import { useEffect, useRef, useState } from 'preact/hooks';
import { formatOrderDay } from './order-calendar';
import { decimal, hundredths, money } from './pay-model';
import { readRpc, uncertainWrite } from './workspace-rpc';
import { workshopDay } from './workspace-types';
import type { Client } from './workspace-types';
import './owner-order-results.css';

const amountLabels = {
  revenue_kopeks: 'Выручка, BYN',
  consumables_kopeks: 'Расходники, BYN',
  labor_kopeks: 'Начисления за работу, BYN',
  rent_kopeks: 'Аренда, BYN',
  other_kopeks: 'Другие расходы, BYN',
} as const;
type Amount = keyof typeof amountLabels;
const amounts = Object.keys(amountLabels) as Amount[];
type Values = Record<Amount, number | null> & { work_date: string; tint_assigned: boolean };
type Draft = Record<Amount, string> & { work_date: string; tint_assigned: boolean };
type Saved = Values & {
  version: number; after_consumables_kopeks: number | null; result_kopeks: number | null;
  tint_kopeks: number | null; tint_payee: string | null; total_labor_kopeks: number | null;
};
type Choice = {
  order_id: string; custom: boolean; vehicle: string; order_number: string | null; order_date?: string; archived: boolean;
};
type Reference = {
  work_date: string | null; revenue_kopeks: number | null; issued_act: boolean; film_kopeks: number | null;
  labor_kopeks: number | null; separate_custom_amounts: boolean;
};
type Detail = { saved: Saved | null; reference: Reference };
type Terms = { version: number; tint_payee: string | null; tint_kopeks: number | null; geely_film_kopeks: number | null; custom_film_kopeks: number | null };
type TermAmount = 'tint_kopeks' | 'geely_film_kopeks' | 'custom_film_kopeks';
const termLabels: Record<TermAmount, string> = {
  tint_kopeks: 'Тонировка за машину, BYN',
  geely_film_kopeks: 'Плёнка Geely за машину, BYN',
  custom_film_kopeks: 'Плёнка для нестандартного заказа, BYN',
};
const termAmounts = Object.keys(termLabels) as TermAmount[];
type MonthRow = Choice & Saved;
type Metric = 'after_consumables_kopeks' | 'result_kopeks';

function orderKey(order: Choice) {
  return (order.custom ? 'custom/' : '') + order.order_id;
}

function orderTitle(order: Choice) {
  return [order.vehicle, order.order_number || 'Нестандартный заказ', order.archived ? 'В архиве' : ''].filter(Boolean).join(' · ');
}

function enterAmount(value?: number | null) {
  return value == null ? '' : decimal(value);
}

function resultDraft(detail: Detail): Draft {
  const { saved, reference } = detail;
  if (saved) return {
    work_date: saved.work_date,
    tint_assigned: saved.tint_assigned,
    revenue_kopeks: enterAmount(saved.revenue_kopeks),
    consumables_kopeks: enterAmount(saved.consumables_kopeks),
    labor_kopeks: enterAmount(saved.labor_kopeks),
    rent_kopeks: enterAmount(saved.rent_kopeks),
    other_kopeks: enterAmount(saved.other_kopeks),
  };
  return {
    work_date: reference.work_date || '',
    tint_assigned: false,
    revenue_kopeks: enterAmount(reference.revenue_kopeks),
    consumables_kopeks: '',
    labor_kopeks: reference.separate_custom_amounts ? '' : enterAmount(reference.labor_kopeks),
    rent_kopeks: '',
    other_kopeks: '',
  };
}

function enterValues(draft: Draft): Values | null {
  const values: Values = {
    work_date: draft.work_date, tint_assigned: draft.tint_assigned,
    revenue_kopeks: null, consumables_kopeks: null, labor_kopeks: null, rent_kopeks: null, other_kopeks: null,
  };
  for (const field of amounts) {
    if (!draft[field].trim()) continue;
    const value = hundredths(draft[field]);
    if (value == null) return null;
    values[field] = value;
  }
  return values;
}

function LoadingError({ message, retry }: { message: string; retry(): void }) {
  return <p role="alert">{message} <button type="button" class="button" onClick={retry}>Повторить</button></p>;
}

function TermsEditor({ client, terms, refresh, saved }: {
  client: Client; terms: Terms; refresh(): void; saved(value: Terms): void;
}) {
  const [draft, setDraft] = useState<(Record<TermAmount, string> & { tint_payee: string; version: number }) | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);

  function edit() {
    setStatus('');
    setDraft({
      version: terms.version, tint_payee: terms.tint_payee || '', tint_kopeks: enterAmount(terms.tint_kopeks),
      geely_film_kopeks: enterAmount(terms.geely_film_kopeks), custom_film_kopeks: enterAmount(terms.custom_film_kopeks),
    });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || guard.current) return;
    if (draft.version !== terms.version) {
      setDraft(null);
      setStatus('Ставки обновились. Откройте настройки снова.');
      return;
    }
    const input: Omit<Terms, 'version'> = {
      tint_payee: draft.tint_payee.trim() || null, tint_kopeks: null, geely_film_kopeks: null, custom_film_kopeks: null,
    };
    for (const field of termAmounts) {
      if (!draft[field].trim()) continue;
      const number = hundredths(draft[field]);
      if (number == null) {
        setStatus('Проверьте суммы. Можно указать до двух знаков после запятой.');
        return;
      }
      input[field] = number;
    }
    if ((input.tint_payee == null) !== (input.tint_kopeks == null)) {
      setStatus('Для тонировки укажите исполнителя и ставку.');
      return;
    }
    const key = JSON.stringify([draft.version, input]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    guard.current = true;
    setBusy(true);
    setStatus('');
    try {
      const updated = await readRpc<Terms>(client, 'garage_save_order_result_terms', {
        p_expected_version: draft.version, p_terms: input, p_request_id: request.current.id,
      });
      request.current = null;
      saved(updated);
      refresh();
      setDraft(null);
      setStatus('Ставки сохранены.');
    } catch (failure) {
      const error = failure as { code?: string; status?: number; message?: string };
      if (error.code === '40001') {
        request.current = null;
        refresh();
        setDraft(null);
        setStatus('Ставки уже изменились. Загружаем сохранённые значения.');
      } else if (uncertainWrite(error)) {
        setStatus('Сохранение не подтверждено. Повторите с теми же данными.');
      } else {
        request.current = null;
        setStatus('Не удалось сохранить ставки.');
      }
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  const configured = termAmounts.some(field => terms[field] != null);
  return <section class="owner-board-card order-result-card" aria-label="Ставки для расчёта">
    {draft ? <form onSubmit={save} aria-label="Настройки ставок расчёта">
      <fieldset disabled={busy}>
        <h2>Ставки для расчёта</h2>
        <div class="order-result-fields">
          <label>Исполнитель тонировки<input maxLength={120} value={draft.tint_payee}
            onInput={event => setDraft({ ...draft, tint_payee: event.currentTarget.value })} /></label>
          {termAmounts.map(field => <label key={field}>{termLabels[field]}
            <input inputMode="decimal" maxLength={14} placeholder="Не задана" value={draft[field]}
              onInput={event => setDraft({ ...draft, [field]: event.currentTarget.value })} />
          </label>)}
        </div>
        <p>Новые ставки действуют для следующих подстановок.</p>
        <div class="button-row">
          <button type="submit" class="button button-primary">Сохранить ставки</button>
          <button type="button" class="button" onClick={() => { setDraft(null); setStatus(''); }}>Отмена</button>
        </div>
      </fieldset>
    </form> : <button type="button" class="button" onClick={edit}>{configured ? 'Изменить ставки' : 'Настроить ставки'}</button>}
    {status && <p role="status">{status}</p>}
  </section>;
}

function ResultEditor({ client, order, terms, refreshTerms, afterSave, savingChanged }: {
  client: Client; order: Choice; terms: Terms | null; refreshTerms(): void; afterSave(): void; savingChanged(saving: boolean): void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [filmTermsVersion, setFilmTermsVersion] = useState<number | null>(null);
  const [tintTerms, setTintTerms] = useState<Terms | null>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  const guard = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    setDetail(null);
    setDraft(null);
    setFilmTermsVersion(null);
    setTintTerms(null);
    const params = { p_order_id: order.order_id, p_custom: order.custom };
    void readRpc<Detail>(client, 'garage_order_result', params, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDetail(result);
      setDraft(resultDraft(result));
    }, () => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort();
  }, [client, order.order_id, order.custom, revision]);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (guard.current || !detail || !draft) return;
    const values = enterValues(draft);
    if (!values || !values.work_date) {
      setStatus('Проверьте дату и суммы. В сумме можно указать до двух знаков после запятой.');
      return;
    }
    const version = detail.saved?.version ?? 0;
    const tintVersion = values.tint_assigned && !detail.saved?.tint_assigned ? tintTerms?.version : null;
    const expectedTerms = tintVersion ?? filmTermsVersion;
    if (tintVersion != null && filmTermsVersion != null && tintVersion !== filmTermsVersion) {
      setStatus('Плёнка и тонировка выбраны по разным версиям ставок. Проверьте подстановки.');
      return;
    }
    const key = JSON.stringify([version, expectedTerms, values]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    guard.current = true;
    setBusy(true);
    savingChanged(true);
    setStatus('');
    try {
      await readRpc<Saved>(client, 'garage_save_order_result', {
        p_order_id: order.order_id, p_custom: order.custom, p_expected_version: version,
        p_result: values, p_request_id: request.current.id, p_expected_terms_version: expectedTerms,
      });
      request.current = null;
      setRevision(value => value + 1);
      setStatus('Результат сохранён.');
      afterSave();
    } catch (failure) {
      const error = failure as { code?: string; status?: number; message?: string };
      if (error.code === '40001') {
        request.current = null;
        setRevision(value => value + 1);
        setStatus('Расчёт или ставки уже изменились. Загружаем сохранённые значения.');
        refreshTerms();
        afterSave();
      } else if (uncertainWrite(error)) {
        setStatus('Сохранение не подтверждено. Повторите с теми же данными.');
      } else {
        request.current = null;
        setStatus('Не удалось сохранить результат. Проверьте дату и суммы.');
      }
    } finally {
      guard.current = false;
      setBusy(false);
      savingChanged(false);
    }
  }

  const reference = detail?.reference;
  const film = reference?.film_kopeks;
  const filmRate = order.custom ? terms?.custom_film_kopeks : terms?.geely_film_kopeks;
  const tint = detail?.saved?.tint_assigned ? detail.saved : tintTerms ?? terms;
  return <article class="owner-board-card order-result-card">
    <h2>{orderTitle(order)}</h2>
    {loadError ? <LoadingError message="Не удалось загрузить расчёт." retry={() => setRevision(value => value + 1)} />
      : !draft ? <p role="status">Загружаем расчёт…</p>
        : <form onSubmit={save} aria-label="Расчёт по заказу">
          <fieldset disabled={busy}>
            <p>Оставьте неизвестные суммы пустыми. Укажите 0, если расхода не было.</p>
            <div class="order-result-fields">
              <label>Дата выполнения<input type="date" required min="0001-01-01" max="9999-12-31" value={draft.work_date}
                onInput={event => setDraft({ ...draft, work_date: event.currentTarget.value })} /></label>
              {amounts.map(field => <label key={field}>
                {field === 'labor_kopeks' && draft.tint_assigned ? 'Прочие начисления за работу, BYN' : amountLabels[field]}
                <input type="text" inputMode="decimal" maxLength={14} placeholder="Неизвестно" value={draft[field]}
                  onInput={event => setDraft({ ...draft, [field]: event.currentTarget.value })} />
              </label>)}
            </div>
            {tint?.tint_kopeks != null && <label class="order-result-tint">
              <input type="checkbox" checked={draft.tint_assigned}
                onChange={event => {
                  const assigned = event.currentTarget.checked;
                  setTintTerms(assigned ? terms : null);
                  setDraft({ ...draft, tint_assigned: assigned, labor_kopeks: '' });
                }} />
              Назначен исполнитель тонировки · {tint.tint_payee} · {money(tint.tint_kopeks)} за машину
            </label>}
            {draft.tint_assigned && <p>В «Прочие начисления» укажите работу остальных исполнителей. Тонировка включается в общий расход один раз.</p>}
            <ul class="order-result-notes">
              {reference?.work_date && <li>Последняя отметка выполнения · {formatOrderDay(reference.work_date)}. Проверьте дату для отчёта.</li>}
              {reference?.revenue_kopeks != null && <li>
                {reference.issued_act ? 'Зафиксированная сумма акта' : 'Цена клиента в заказе'} · {money(reference.revenue_kopeks)}.
              </li>}
              {reference?.issued_act && reference.revenue_kopeks == null && <li>Историческая сумма акта неизвестна.</li>}
              {reference?.labor_kopeks != null && <li>Сохранённые начисления по работам · {money(reference.labor_kopeks)}. Проверьте общую сумму с учётом начислений подрядчикам.</li>}
              {reference?.separate_custom_amounts && <li>В заказе есть отдельные суммы. Впишите общий размер начислений вручную, учитывая каждую работу один раз.</li>}
            </ul>
            <div class="button-row order-result-actions">
              {film != null
                ? <button type="button" class="button" onClick={() => {
                    setFilmTermsVersion(null);
                    setDraft({ ...draft, consumables_kopeks: enterAmount(film) });
                  }}>Подставить плёнку из заказа · {money(film)}</button>
                : terms && filmRate != null ? <button type="button" class="button" onClick={() => {
                    setFilmTermsVersion(terms.version);
                    setDraft({ ...draft, consumables_kopeks: enterAmount(filmRate) });
                  }}>
                    {order.custom ? 'Подставить плёнку для нестандартного заказа' : 'Подставить плёнку, если это Geely'} · {money(filmRate)}
                  </button> : null}
              {(film != null || filmRate != null) &&
                <span>Подстановка заменяет поле «Расходники». Впишите туда общую сумму с учётом остальных материалов.</span>}
            </div>
            <p>Сохранение подтверждает дату и указанные суммы для этого отчёта. Начисления и отметки о выплатах ведутся отдельно.</p>
            <button type="submit" class="button button-primary">Сохранить результат</button>
          </fieldset>
        </form>}
    {status && <p role="status">{status}</p>}
  </article>;
}

const totalLabel: Record<Metric, string> = {
  after_consumables_kopeks: 'Выручка минус расходники',
  result_kopeks: 'Результат после начислений, аренды и других расходов',
};
const rubles = new Intl.NumberFormat('ru-RU');
function totalMoney(value: bigint) {
  const absolute = value < 0n ? -value : value;
  return (value < 0n ? '−' : '') + rubles.format(absolute / 100n) + ',' + String(absolute % 100n).padStart(2, '0') + '\u00a0BYN';
}
function metricTotal(rows: MonthRow[], field: Metric) {
  let total = 0n;
  let known = 0;
  for (const row of rows) {
    const value = row[field];
    if (value == null) continue;
    total += BigInt(value);
    known++;
  }
  return { known, total };
}

function MonthReport({ client, revision, edit, busy }: {
  client: Client; revision: number; edit(order: Choice): void; busy: boolean;
}) {
  const [month, setMonth] = useState(() => workshopDay().slice(0, 7));
  const [rows, setRows] = useState<MonthRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month >= '0001-01' && month <= '9999-12';
  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setFailed(false);
    if (validMonth) {
      void readRpc<MonthRow[]>(client, 'garage_order_results', { p_month: month + '-01' }, controller.signal).then(result => {
        if (!controller.signal.aborted) setRows(result);
      }, () => {
        if (!controller.signal.aborted) setFailed(true);
      });
    }
    return () => controller.abort();
  }, [client, month, revision, attempt, validMonth]);

  return <section class="owner-board-card order-result-card" aria-label="Итог по месяцу работ">
    <h2>Итог по месяцу работ</h2>
    <label class="order-result-month">Месяц работ<input type="month" min="0001-01" max="9999-12" value={month}
      onInput={event => setMonth(event.currentTarget.value)} /></label>
    {!validMonth ? <p>Выберите месяц.</p>
      : failed ? <LoadingError message="Не удалось загрузить итог за месяц." retry={() => setAttempt(value => value + 1)} />
        : rows == null ? <p role="status">Загружаем итог…</p>
          : !rows.length ? <p>За этот месяц нет сохранённых расчётов.</p> : <>
            <dl class="order-result-totals" aria-live="polite">
              {(Object.keys(totalLabel) as Metric[]).map(field => {
                const { known, total } = metricTotal(rows, field);
                return <div key={field}><dt>{totalLabel[field]}</dt>
                  <dd>{known ? (known < rows.length ? 'Известная сумма · ' : '') + totalMoney(total) : 'Неизвестно'}</dd>
                  {known < rows.length && <dd class="order-result-missing">Заказов без суммы · {rows.length - known}</dd>}
                </div>;
              })}
            </dl>
            <ul class="order-result-monthly-list">
              {rows.map(row => <li key={orderKey(row)}>
                <div><h3>{orderTitle(row)}</h3><time dateTime={row.work_date}>{formatOrderDay(row.work_date)}</time></div>
                <dl>
                  <div><dt>{totalLabel.after_consumables_kopeks}</dt><dd>{row.after_consumables_kopeks == null ? 'Неизвестно' : money(row.after_consumables_kopeks)}</dd></div>
                  <div><dt>Всего начислено за работу</dt><dd>{row.total_labor_kopeks == null ? 'Неизвестно' : money(row.total_labor_kopeks)}</dd></div>
                  {row.tint_kopeks != null && <div><dt>Тонировка · {row.tint_payee}</dt><dd>{money(row.tint_kopeks)}</dd></div>}
                  <div><dt>{totalLabel.result_kopeks}</dt><dd>{row.result_kopeks == null ? 'Неизвестно' : money(row.result_kopeks)}</dd></div>
                </dl>
                <button type="button" class="button" disabled={busy} onClick={() => edit(row)}>Открыть расчёт</button>
              </li>)}
            </ul>
          </>}
  </section>;
}

export function OwnerOrderResults({ client }: { client: Client }) {
  const [term, setTerm] = useState('');
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [order, setOrder] = useState<Choice | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [terms, setTerms] = useState<Terms | null>(null);
  const [termsAttempt, setTermsAttempt] = useState(0);
  const [termsFailed, setTermsFailed] = useState(false);
  const editor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setChoices(null);
    setFailed(false);
    const timer = window.setTimeout(() => {
      void readRpc<Choice[]>(client, 'garage_order_result_choices', { p_query: term }, controller.signal).then(result => {
        if (!controller.signal.aborted) setChoices(result);
      }, () => {
        if (!controller.signal.aborted) setFailed(true);
      });
    }, term ? 260 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [client, term, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    setTermsFailed(false);
    void readRpc<Terms>(client, 'garage_order_result_terms', {}, controller.signal).then(result => {
      if (!controller.signal.aborted) setTerms(result);
    }, () => {
      if (!controller.signal.aborted) setTermsFailed(true);
    });
    return () => controller.abort();
  }, [client, termsAttempt]);

  function refreshTerms() { setTermsAttempt(value => value + 1); }

  const options = choices || [];
  const selected = order ? orderKey(order) : '';
  return <section class="owner-board owner-order-results">
    <h1 data-route-heading tabIndex={-1}>Результат по заказам</h1>
    <p>В итог попадают сохранённые расчёты по месяцу выполнения работ. При окончательном удалении заказа его расчёт удаляется.</p>
    {termsFailed && <LoadingError message="Не удалось загрузить ставки." retry={refreshTerms} />}
    {terms && <TermsEditor client={client} terms={terms} refresh={refreshTerms} saved={setTerms} />}
    <div class="owner-board-card order-result-card order-result-picker">
      <label>Найти заказ<input type="search" maxLength={120} value={term} disabled={saving}
        placeholder="Автомобиль, номер заказа или VIN" onInput={event => setTerm(event.currentTarget.value)} /></label>
      <label>Заказ<select value={selected} disabled={saving || !choices}
        onChange={event => setOrder(options.find(candidate => orderKey(candidate) === event.currentTarget.value) || null)}>
        <option value="">{choices ? 'Выберите заказ' : 'Заказы загружаются…'}</option>
        {order && !options.some(candidate => orderKey(candidate) === selected) && <option value={selected}>{orderTitle(order)}</option>}
        {options.map(candidate => <option key={orderKey(candidate)} value={orderKey(candidate)}>
          {orderTitle(candidate)}{candidate.order_date ? ' · ' + formatOrderDay(candidate.order_date) : ''}
        </option>)}
      </select></label>
      {failed ? <LoadingError message="Не удалось найти заказы." retry={() => setAttempt(value => value + 1)} />
        : choices && !choices.length ? <p role="status">Заказы не найдены.</p> : null}
    </div>
    <div ref={editor} tabIndex={-1}>
      {order && <ResultEditor key={orderKey(order)} client={client} order={order} terms={terms} refreshTerms={refreshTerms} savingChanged={setSaving}
        afterSave={() => setRevision(value => value + 1)} />}
    </div>
    <MonthReport client={client} revision={revision} busy={saving} edit={result => {
      setOrder(result);
      editor.current?.focus();
    }} />
  </section>;
}
