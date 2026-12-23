import { LedgerBookTotal } from './ledger-book-total';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  ledgerHeaders,
  ledgerFailure,
  ledgerSectionLabel,
  ledgerWarning,
  ledgerReadOnly,
  rowDescription,
} from './ledger-shared.js';
import type { Calc, LedgerData, LedgerRow, Save, Section, Workbook } from './ledger-types';
import { LedgerForm, LedgerHistory } from './ledger-form';
import { LedgerRecord, needsReview, Totals } from './ledger-record';
import { LedgerReconciliation, ledgerBookLabel, ledgerProfile } from './ledger-reconciliation';
import { useOwnerData, newestSheet, useResource } from './owner-data';
import { accessDenied } from './workspace-resource';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

function sectionsFor(data: LedgerData): Section[] {
  return data.sheet.metadata?.sections || [...new Set(data.rows.map((r) => r.section))].map((id) => ({ id }));
}
function initialSection(data: LedgerData) {
  const sections = sectionsFor(data);
  const profile = ledgerProfile(data.sheet);
  return sections.find(s => s.id === profile)?.id ||
    sections.find(s => ['ledger', 'entries'].includes(s.id) || s.kind === 'entries')?.id ||
    sections[0]?.id || '';
}
export function LedgerView({ client }: { client: Client }) {
  const store = useOwnerData();
  const { data: books, failed, loaded } = useResource(store.books);
  const first = books?.[0] && newestSheet(books[0]);
  // The list remains authoritative even when a cached book is already on
  // screen. A denial must unmount its rows, editor and calculated totals.
  if (!books || !first) return <section class="ledger-workspace" aria-busy={!loaded} aria-label="Учёт бизнеса для владельца">
    <p role={failed ? 'alert' : 'status'}>{!loaded ? 'Загрузка закрытых записей журнала…'
      : failed ? 'Журнал недоступен. Проверьте подключение и доступ.' : 'Книга ещё не импортирована'}</p>
    {loaded && <button class="button" onClick={() => void store.books.refresh()}>Обновить журнал</button>}
  </section>;
  return <LedgerBook client={client} books={books} first={first} />;
}

function LedgerBook({ client, books, first }: { client: Client; books: Workbook[]; first: string }) {
  const store = useOwnerData();
  const [initial] = useState(() => {
    const book = books[0];
    const cached = store.sheet(first).get();
    const source = cached.data?.data.import;
    return !cached.failed && source && source.id === book.id && source.revision >= store.latestLedgerRevision(book.id)
      ? cached.data : null;
  });
  const [data, setData] = useState<LedgerData | null>(initial?.data ?? null);
  const [calc, setCalc] = useState<Calc>(initial?.calculation.calculator ?? null);
  const [section, setSection] = useState(() => initial ? initialSection(initial.data) : '');
  const [archive, setArchive] = useState('active');
  const [query, setQuery] = useState('');
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(!initial);
  const [pending, setPending] = useState(false);
  const [stale, setStale] = useState(false);
  const [feedback, setFeedback] = useState({ title: '', text: '' });
  const [editor, setEditor] = useState<{ row: LedgerRow | null; history: boolean } | null>(null);
  const [conflict, setConflict] = useState<LedgerRow>();
  const scope = useRef(new AbortController());
  const seq = useRef(0),
    locked = useRef(false);
  const receipts = useRef(new Map<string, string>());
  const panel = useRef<HTMLDivElement>(null);
  const rpc = <T,>(name: string, args: Record<string, unknown> = {}) =>
    readRpc<T>(client, name, args, scope.current.signal);
  function notify(title: string, text = '') {
    setFeedback({ title, text });
  }
  async function load(sheetId: string, clear = true, force = false) {
    const token = ++seq.current;
    const current = () => !scope.current.signal.aborted && token === seq.current;
    setLoading(true);
    try {
      const { data: next, calculation } = await store.sheet(sheetId).read(force);
      if (!current()) return null;
      setCalc(calculation.calculator);
      setData(next);
      setStale(false);
      const sections = sectionsFor(next);
      setSection((s) =>
        data?.sheet.id === next.sheet.id && sections.some((v) => v.id === s) ? s : initialSection(next),
      );
      if (data?.sheet.id !== next.sheet.id) {
        setReconciling(false);
        setIssuesOnly(false);
        setPage(0);
      }
      if (clear) notify('');
      return next;
    } catch (e) {
      if (current()) notify('Журнал недоступен', ledgerFailure(e));
      return null;
    } finally {
      if (current()) setLoading(false);
    }
  }
  useLayoutEffect(() => {
    if (!initial) void load(first);
    return () => {
      scope.current.abort();
      receipts.current.clear();
    };
  }, [client]);
  // A background list may finish just after this screen opens. Join the
  // new revision's read without discarding a draft already being edited.
  useLayoutEffect(() => {
    if (!data) return;
    const current = books.find(b => b.id === data.import.id);
    if (!current?.sheets.some(s => s.id === data.sheet.id)) {
      close();
      setData(null);
      setCalc(null);
      void load(first);
    } else if (current.revision > data.import.revision) {
      setStale(true);
      setCalc(null);
      if (!editor && !pending) void load(data.sheet.id);
      else if (!pending) notify('Книга обновлена', 'Сверьте изменения перед сохранением.');
    }
  }, [books, data, editor, pending, first]);
  function close() {
    setEditor(null);
    setConflict(undefined);
  }
  function open(row: LedgerRow | null, history = false) {
    setEditor({ row, history });
    setConflict(undefined);
  }
  useLayoutEffect(() => {
    if (editor) {
      panel.current?.scrollIntoView({ block: 'start' });
      panel.current?.querySelector<HTMLElement>(':is(input,textarea,select,button):enabled')?.focus({ preventScroll: true });
    }
  }, [editor]);
  const save: Save = async (name, args) => {
    if (!data || locked.current || scope.current.signal.aborted) return false;
    locked.current = true;
    setPending(true);
    // Both edits and archives send a full row. Only the settlement editor
    // understands expressions and the derived S/T/U columns.
    const payload = name === 'garage_ledger_save_row' ? {
      ...args,
      p_sheet_id: data.sheet.id,
      p_cells: data.sheet.metadata?.profile === 'settlement'
        ? { format: 'garage-settlement-v1', cells: args.p_cells }
        : args.p_cells,
    } : args;
    const signature = JSON.stringify([name, payload]);
    const id = receipts.current.get(signature) || crypto.randomUUID();
    receipts.current.set(signature, id);
    store.invalidateLedgerBook(data.import.id, data.sheet.id);
    try {
      const result = await rpc<{ row: LedgerRow; revision: number }>(name, { ...payload, p_request_id: id });
      if (scope.current.signal.aborted) return false;
      if (!result.row || !Number.isInteger(result.revision)) throw new Error();
      receipts.current.delete(signature);
      store.invalidateLedgerBook(data.import.id, data.sheet.id);
      setCalc(null);
      setStale(true);
      setData({
        ...data,
        import: { ...data.import, revision: result.revision },
        rows: data.rows.some((r) => r.id === result.row.id)
          ? data.rows.map((r) => (r.id === result.row.id ? result.row : r))
          : [...data.rows, result.row],
      });
      const refreshed = await load(data.sheet.id, false, true);
      if (!scope.current.signal.aborted)
        notify(
          'Сохранено',
          refreshed
            ? 'Рабочий журнал обновлён.'
            : 'Изменение сохранено. Обновите журнал, чтобы загрузить текущие расчёты.',
        );
      return true;
    } catch (e) {
      if (scope.current.signal.aborted) return false;
      store.invalidateLedgerBook(data.import.id, data.sheet.id);
      if (accessDenied(e)) {
        store.books.revoke();
        return false;
      }
      setCalc(null);
      setStale(true);
      const current = await load(data.sheet.id, false, true);
      if (!scope.current.signal.aborted) {
        if ((e as { code?: string })?.code === '40001')
          setConflict(current?.rows.find((r) => r.id === args.p_row_id));
        notify('Изменение не подтверждено', ledgerFailure(e));
      }
      return false;
    } finally {
      locked.current = false;
      if (!scope.current.signal.aborted) setPending(false);
    }
  };
  const rows = useMemo(() => data?.rows.filter((r) => r.section === section) || [], [data, section]);
  const headers = useMemo(
    () => (data ? ledgerHeaders(data.sheet, section, rows) : []),
    [data, section, rows],
  );
  const flagged = useMemo(
    () =>
      new Set(
        data
          ? rows.filter((r) => !r.archived && needsReview(data.sheet, r, headers, calc)).map((r) => r.id)
          : [],
      ),
    [data, rows, headers, calc],
  );
  const needle = query.trim().toLocaleLowerCase('ru');
  const shown = rows.filter(
    (r) =>
      (archive === 'all' || r.archived === (archive === 'archived')) &&
      (!issuesOnly || flagged.has(r.id)) &&
      (!needle ||
        JSON.stringify([rowDescription(r, headers), r.source_row, r.cells])
          .toLocaleLowerCase('ru')
          .includes(needle)),
  );
  const currentPage = Math.min(page, Math.max(0, Math.ceil(shown.length / 40) - 1));
  const book = books.find((b) => b.id === data?.import.id);
  const sections = data ? sectionsFor(data) : [];
  const selected = sections.find((s) => s.id === section);
  const profile = data && ledgerProfile(data.sheet);
  const profileSection = !!profile && profile === section;
  const showReconciliation = profileSection && reconciling;
  const reconciliationSource = useMemo(() => data && { data, calc }, [data, calc]);
  const busy = loading || pending;
  const frozen = busy || !!editor;
  const canAdd =
    data &&
    selected?.addable !== false &&
    !ledgerReadOnly(data.sheet, section, null) &&
    !/summary|totals|header|template/i.test(section);
  return (
    <section class="ledger-workspace" aria-busy={busy} aria-label="Учёт бизнеса для владельца">
      {data && <div class="ledger-source">
        <strong>{ledgerBookLabel(book || data.import, books)}</strong>
        <span>{data.sheet.name} · версия {data.import.revision}</span>
      </div>}
      <div class="ledger-toolbar ledger-selectors">
        <label hidden={books.length === 1 && !!data}>
          Версия книги
          <select
            value={book?.id || ''}
            disabled={frozen}
            onChange={(e) => {
              const b = books.find((item) => item.id === e.currentTarget.value);
              if (b) {
                const id = newestSheet(b);
                if (id) void load(id);
              }
            }}
          >
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                {ledgerBookLabel(b, books)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Лист / период
          <select
            value={data?.sheet.id || ''}
            disabled={frozen}
            onChange={(e) => {
              const id = e.currentTarget.value;
              e.currentTarget.value = data?.sheet.id || '';
              void load(id);
            }}
          >
            {book?.sheets.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Раздел
          <select
            value={section}
            disabled={frozen}
            onChange={(e) => {
              setSection(e.currentTarget.value);
              setReconciling(false);
              setPage(0);
              setIssuesOnly(false);
            }}
          >
            {sections.map((s) => (
              <option value={s.id} key={s.id}>
                {ledgerSectionLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <button class="button" disabled={busy} onClick={() => load(data?.sheet.id ?? first, true, true)}>
          Обновить журнал
        </button>
        {profileSection && <button
          type="button"
          class="button"
          disabled={frozen || stale}
          aria-controls={showReconciliation ? 'ledger-reconciliation' : undefined}
          aria-expanded={showReconciliation}
          onClick={() => setReconciling(!reconciling)}
        >
          {showReconciliation ? 'Вернуться к журналу' : 'Сверка заказов и расчёта'}
        </button>}
        {!showReconciliation && <button
          class="button button-primary"
          disabled={!canAdd || frozen || stale}
          onClick={() => open(null)}
        >
          Добавить запись
        </button>}
      </div>
      {data && calc && !busy && !stale && <LedgerBookTotal data={data} calc={calc} />}
      <div role="status">
        <strong>{feedback.title}</strong>
        {feedback.text && <p>{feedback.text}</p>}
        {loading && <p>Загрузка закрытых записей журнала…</p>}
      </div>
      {data && (
        <>
          {!!data.sheet.metadata?.warnings?.length && (
            <details class="ledger-source-detail">
              <summary>Замечания к исходным данным: {data.sheet.metadata.warnings.length}</summary>
              {data.sheet.metadata.warnings.map((w, i) => (
                <p key={i}>{ledgerWarning(w)}</p>
              ))}
            </details>
          )}
          {showReconciliation && profile && reconciliationSource ? (
            <LedgerReconciliation
              client={client}
              source={reconciliationSource}
              profile={profile}
              books={books}
              disabled={busy}
            />
          ) : (
            <>
              <div class="ledger-toolbar ledger-filters">
                <label>
                  Поиск по журналу
                  <input
                    type="search"
                    disabled={frozen}
                    value={query}
                    onInput={(e) => {
                      setQuery(e.currentTarget.value);
                      setPage(0);
                    }}
                  />
                </label>
                <label>
                  Записи
                  <select
                    value={archive}
                    disabled={frozen}
                    onChange={(e) => {
                      setArchive(e.currentTarget.value);
                      setPage(0);
                    }}
                  >
                    <option value="active">Действующие</option>
                    <option value="all">Включая архив</option>
                    <option value="archived">Только архив</option>
                  </select>
                </label>
                <button
                  class="button"
                  disabled={frozen}
                  aria-pressed={issuesOnly}
                  onClick={() => {
                    setIssuesOnly(!issuesOnly);
                    setPage(0);
                    if (!issuesOnly) setArchive('active');
                  }}
                >
                  Требуют проверки · {flagged.size}
                </button>
              </div>
              <div ref={panel}>
                {editor &&
                  (editor.history && editor.row ? (
                    <LedgerHistory
                      client={client}
                      row={conflict || editor.row}
                      busy={busy}
                      save={save}
                      close={close}
                    />
                  ) : (
                    <LedgerForm
                      client={client}
                      sheet={data.sheet}
                      row={editor.row}
                      latest={conflict}
                      section={section}
                      samples={rows}
                      headers={headers}
                      calc={calc}
                      save={save}
                      close={close}
                      busy={busy}
                    />
                  ))}
              </div>
              <div class="ledger-list">
                {!shown.length && <p>Подходящих записей нет</p>}
                {shown.slice(currentPage * 40, (currentPage + 1) * 40).map((row) => (
                  <LedgerRecord
                    key={row.id}
                    {...{
                      sheet: data.sheet,
                      row,
                      headers,
                      calc,
                      locked: frozen || stale,
                      edit: () => open(row),
                      history: () => open(row, true),
                    }}
                  />
                ))}
              </div>
              {(selected?.totalable === true ||
                selected?.kind === 'entries' ||
                /^(ledger|entries|work_entries|main|settlement)$/.test(section)) && (
                <Totals sheet={data.sheet} {...{ rows, headers, calc }} />
              )}
              <div class="ledger-pagination">
                <p>
                  {shown.length
                    ? currentPage * 40 +
                      1 +
                      '–' +
                      Math.min((currentPage + 1) * 40, shown.length) +
                      ' из ' +
                      shown.length +
                      ' записей'
                    : 'Записей: 0'}
                </p>
                {shown.length > 40 && (
                  <div>
                    <button class="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
                      Предыдущие
                    </button>
                    <button
                      class="button"
                      disabled={(currentPage + 1) * 40 >= shown.length}
                      onClick={() => setPage(currentPage + 1)}
                    >
                      Следующие
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
