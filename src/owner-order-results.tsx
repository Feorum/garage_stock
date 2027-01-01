import { useEffect, useRef, useState } from 'preact/hooks';
import { formatOrderDay } from './order-calendar';
import { money } from './pay-model';
import {
  amounts, enterAmount, metricTotal, prepareResult, prepareTerms, resultDraft, termAmounts,
  type Amount, type Metric, type MonthRow, type ResultChoice, type ResultDetail, type ResultDraft,
  type ResultTerms, type SavedResult, type TermAmount, type TermsDraft,
} from './owner-order-results-model';
import { readRpc, uncertainWrite } from './workspace-rpc';
import { maskedVin } from './dashboard-order-table';
import { workshopDay, type Client } from './workspace-types';
import './owner-order-results.css';

const amountLabels: Record<Amount, string> = {
  revenue_kopeks: 'Выручка, BYN',
  consumables_kopeks: 'Расходники, BYN',
  labor_kopeks: 'Начисления за работу, BYN',
  rent_kopeks: 'Аренда, BYN',
  other_kopeks: 'Другие расходы, BYN',
};
const termLabels: Record<TermAmount, string> = {
  tint_kopeks: 'Тонировка за машину, BYN',
  geely_film_kopeks: 'Плёнка Geely за машину, BYN',
  custom_film_kopeks: 'Плёнка для нестандартного заказа, BYN',
};

function orderKey(order: ResultChoice) {
  return (order.custom ? 'custom/' : '') + order.order_id;
}

function orderTitle(order: ResultChoice) {
  return [order.vehicle, maskedVin(order.vin || ''), order.custom && 'Нестандартный заказ', order.archived ? 'В архиве' : ''].filter(Boolean).join(' · ');
}

function LoadingError({ message, retry }: { message: string; retry(): void }) {
  return <p role="alert">{message} <button type="button" class="button" onClick={retry}>Повторить</button></p>;
}

export function TermsEditor({ client, terms, refresh, saved }: {
  client: Client; terms: ResultTerms; refresh(): void; saved(value: ResultTerms): void;
}) {
  const [draft, setDraft] = useState<TermsDraft | null>(null);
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
    const prepared = prepareTerms(draft);
    if ('error' in prepared) {
      setStatus(prepared.error);
      return;
    }
    const { input } = prepared;
    const key = JSON.stringify([draft.version, input]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    guard.current = true;
    setBusy(true);
    setStatus('');
    try {
      const updated = await readRpc<ResultTerms>(client, 'garage_save_order_result_terms', {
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
  client: Client; order: ResultChoice; terms: ResultTerms | null; refreshTerms(): void; afterSave(): void; savingChanged(saving: boolean): void;
}) {
  const [detail, setDetail] = useState<ResultDetail | null>(null);
  const [draft, setDraft] = useState<ResultDraft | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [filmTermsVersion, setFilmTermsVersion] = useState<number | null>(null);
  const [tintTerms, setTintTerms] = useState<ResultTerms | null>(null);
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
    void readRpc<ResultDetail>(client, 'garage_order_result', params, controller.signal).then(result => {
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
    const prepared = prepareResult(draft, detail.saved, tintTerms, filmTermsVersion);
    if ('error' in prepared) {
      setStatus(prepared.error);
      return;
    }
    const { version, expectedTerms, values } = prepared;
    const key = JSON.stringify([version, expectedTerms, values]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    guard.current = true;
    setBusy(true);
    savingChanged(true);
    setStatus('');
    try {
      await readRpc<SavedResult>(client, 'garage_save_order_result', {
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
              {reference?.labor_kopeks != null && <li>Начисления по работам · {money(reference.labor_kopeks)}.
                {reference.named_contractor_kopeks != null ? ' Включая подрядчиков · ' + money(reference.named_contractor_kopeks)
                  : ' Проверьте общую сумму с учётом начислений подрядчикам.'}</li>}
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
function totalMoney(value: bigint) {
  return value < 0n ? '−' + money(-value) : money(value);
}
function MonthReport({ client, revision, edit, busy }: {
  client: Client; revision: number; edit(order: ResultChoice): void; busy: boolean;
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
  const [choices, setChoices] = useState<ResultChoice[] | null>(null);
  const [order, setOrder] = useState<ResultChoice | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [terms, setTerms] = useState<ResultTerms | null>(null);
  const [termsAttempt, setTermsAttempt] = useState(0);
  const [termsFailed, setTermsFailed] = useState(false);
  const editor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setChoices(null);
    setFailed(false);
    const timer = window.setTimeout(() => {
      void readRpc<ResultChoice[]>(client, 'garage_order_result_choices', { p_query: term }, controller.signal).then(result => {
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
    void readRpc<ResultTerms>(client, 'garage_order_result_terms', {}, controller.signal).then(result => {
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
        placeholder="Автомобиль или VIN" onInput={event => setTerm(event.currentTarget.value)} /></label>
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
