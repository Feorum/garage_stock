import { useEffect, useRef, useState } from 'preact/hooks';
import {
  isSettlementSection,
  ledgerFailure,
  ledgerValue,
  resultFor,
  settlementCellNote,
  visibleSettlementNote,
  settlementMoneyLabel,
  settlementSourceValue,
} from './ledger-shared.js';
import {
  hasSettlementExpression,
  parseSettlementAmount,
  settlementAmounts,
  settlementRules,
} from './ledger-settlement.js';
import { OrderSettlementPrefill } from './order-settlement-prefill';
import { readRpc } from './workspace-rpc';
import { applyLedgerEdits, ledgerColumn, type LedgerEdits } from './ledger-row-draft';
import type { Client } from './workspace-types';
import type { Calc, Cell, Cells, Header, LedgerRow, Save, Sheet } from './ledger-types';

export function LedgerForm({
  client,
  sheet,
  row,
  latest,
  headers,
  samples,
  section,
  calc,
  save,
  close,
  busy,
}: {
  client: Client;
  sheet: Sheet;
  row: LedgerRow | null;
  latest?: LedgerRow;
  headers: Header[];
  samples: LedgerRow[];
  section: string;
  calc: Calc;
  save: Save;
  close: () => void;
  busy: boolean;
}) {
  const [base, setBase] = useState(row);
  const [draft, setDraft] = useState<LedgerEdits>({});
  const [draftNote, setDraftNote] = useState<string>();
  const [prefillOrigin, setPrefillOrigin] = useState<string>();
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState('');
  const settlement = isSettlementSection(sheet, section);
  const manualSettlement = settlement && base?.source_row == null;
  const baseNote = (base && settlementCellNote(base, 'C')) || '';
  const oversizedNote = 'Примечание не может быть длиннее 8000 символов.';
  const conflict = !!(base && latest && base.version !== latest.version);
  function field(h: Header) {
    const { cell, type } = ledgerColumn(h, base, samples, settlement);
    const calculated =
      cell?.formula && !cell.override && base ? resultFor(sheet, base, h.column, calc) : undefined;
    const value = base && settlement && h.column === 'W' && cell?.value === base.original_cells?.W?.value
      ? settlementSourceValue(base, 'W') ?? cell?.value
      : calculated ? calculated.value : cell?.value;
    const current = draft[h.column] || {
      text: cell?.expression ?? (value == null ? '' : String(value)),
      override: !!cell?.override,
    };
    return { cell, type, current, calculated };
  }
  function change(column: string, text: string, override: boolean) {
    setDraft((old) => ({ ...old, [column]: { text, override } }));
  }
  function noteControl() {
    return (
      <label>
        Примечание к названию (C)
        <textarea
          value={draftNote ?? baseNote}
          onInput={(e) => setDraftNote(e.currentTarget.value)}
        />
      </label>
    );
  }
  function control(h: Header) {
    const { cell, type, current, calculated } = field(h);
    const expressionEntry = manualSettlement && hasSettlementExpression(h.column);
    const props = {
      id: 'ledger-field-' + h.column,
      disabled: !!cell?.formula && !current.override,
      value: current.text,
      onInput: (e: Event) => change(h.column, (e.currentTarget as HTMLInputElement).value, current.override),
    };
    return (
      <div class="ledger-control" key={h.column}>
        <label for={props.id}>
          {h.column} · {h.label}
        </label>
        {type === 'boolean' ? (
          <select {...props}>
            <option value="">Не указано</option>
            <option value="true">Да</option>
            <option value="false">Нет</option>
          </select>
        ) : (settlement && h.column === 'C') || /description|описан|назван|наименован|комментар/i.test(h.label) ? (
          <textarea {...props} rows={2} maxLength={settlement ? 8000 : undefined} />
        ) : (
          <input
            {...props}
            type={
              !settlement && type === 'number' && (cell?.type !== 'error' || cell?.formula)
                ? 'number'
                : type === 'date'
                  ? 'date'
                  : 'text'
            }
            inputMode={settlement && type === 'number' && !expressionEntry ? 'decimal' : undefined}
            maxLength={settlement ? (type === 'number' ? 300 : 8000) : undefined}
            step={type === 'number' ? 'any' : undefined}
          />
        )}
        {manualSettlement && h.column === 'W' && <small>Для работы владельца оставьте поле пустым.</small>}
        {settlement && h.column === 'C' && noteControl()}
        {cell?.formula && (
          <>
            <label class="ledger-override">
              <input
                type="checkbox"
                id={'ledger-override-' + h.column}
                checked={current.override}
                onChange={(e) => change(h.column, current.text, e.currentTarget.checked)}
              />
              Задать значение вручную
            </label>
            <code>{cell.formula}</code>
            {calculated?.error && <p>{calculated.error}</p>}
          </>
        )}
      </div>
    );
  }
  function editedCells() {
    const result = applyLedgerEdits(base, headers, samples, draft, settlement);
    if ('error' in result) throw new Error(result.error);
    const { cells } = result;
    if (settlement && draftNote !== undefined && draftNote !== baseNote) {
      if (Array.from(draftNote).length > 8000) throw new Error(oversizedNote);
      cells.C = { ...(cells.C || { type: 'string', value: null }), note: draftNote };
    }
    if (prefillOrigin) {
      cells.C = { ...(cells.C || { type: 'string', value: null }), origin_order: prefillOrigin };
    }
    return cells;
  }
  function applyPrefill(values: Record<string, string>, note: string, origin: string) {
    const conflicting = ['C', 'W'].find((column) => {
      const original = draft[column]?.text.trim();
      return original && original !== values[column]?.trim();
    });
    if (conflicting || (prefillOrigin && prefillOrigin !== origin)) {
      setFeedback('В форме уже указано другое название или номер акта. Проверьте запись перед подстановкой.');
      return false;
    }
    const notes = draftNote || '';
    const combined = note && !notes.split(/\r?\n\r?\n/).includes(note) ? [notes, note].filter(Boolean).join('\n\n') : notes;
    if (Array.from(combined).length > 8000) {
      setFeedback(oversizedNote);
      return false;
    }
    const skipped = headers.filter(({ column, type }) => {
      const entered = draft[column]?.text.trim();
      const offered = values[column]?.trim();
      if (!entered || !offered || entered === offered) return false;
      if (type !== 'number') return true;
      try {
        return parseSettlementAmount(entered, hasSettlementExpression(column)).value !== parseSettlementAmount(offered, false).value;
      } catch {
        return true;
      }
    });
    setDraft((old) => {
      const next = { ...old };
      for (const [column, text] of Object.entries(values)) {
        if (text && !old[column]?.text.trim()) next[column] = { text, override: false };
      }
      return next;
    });
    if (combined !== notes) setDraftNote(combined);
    setPrefillOrigin(origin);
    setFeedback(skipped.length ? 'Проверьте сохранённый ввод: ' + skipped.map((h) => `${h.column} · ${h.label}`).join(', ') + '.' : '');
    return true;
  }
  let preview: ReturnType<typeof settlementAmounts> | undefined;
  if (manualSettlement) {
    try { preview = settlementAmounts(editedCells()); }
    catch { /* The submit handler identifies invalid input. */ }
  }
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (conflict || busy) return;
    let cells: Cells;
    try { cells = editedCells(); }
    catch (error) { return setFeedback((error as Error).message); }
    if (settlement && !base && !Object.values(cells).some((c) => (c.value != null && c.value !== '') || c.note?.trim()))
      return setFeedback('Заполните хотя бы одно значение записи.');
    if (manualSettlement) {
      const amounts = settlementAmounts(cells);
      if (Object.values(amounts).some((amount) => !Number.isFinite(amount) || Math.abs(amount) > 1e15))
        return setFeedback('Проверьте суммы. Результат выходит за допустимый диапазон.');
      for (const [column, value] of Object.entries(amounts)) {
        cells[column] = { type: 'number', value };
      }
    }
    if (
      await save('garage_ledger_save_row', {
        p_row_id: base?.id || null,
        p_expected_version: base?.version || 0,
        p_section: section,
        p_cells: cells,
        p_archived: base?.archived || false,
        p_reason: reason.trim(),
      })
    )
      close();
  }
  return (
    <form class="ledger-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>{base ? 'Изменить запись' : 'Добавить запись'}</legend>
        {manualSettlement && !base && <OrderSettlementPrefill client={client} headers={headers} apply={applyPrefill} />}
        {manualSettlement && <p class="field-hint">Допускается сложение и вычитание сумм в B, F–R и Y.</p>}
        <div class="ledger-form-grid">
          {headers.filter((h) => !base?.cells[h.column]?.formula).map((h) => {
            if (manualSettlement && Object.hasOwn(settlementRules, h.column)) {
              const column = h.column as keyof typeof settlementRules;
              const id = 'ledger-field-' + column;
              return (
                <div class="ledger-control" key={column}>
                  <label for={id}>{column} · {h.label}</label>
                  <output id={id}>{settlementMoneyLabel(preview?.[column])}</output>
                  <code>{settlementRules[column]}</code>
                </div>
              );
            }
            return control(h);
          })}
        </div>
        {headers.some((h) => base?.cells[h.column]?.formula) && (
          <details class="ledger-source-detail">
            <summary>Сохранённые расчёты и ручные значения</summary>
            <div class="ledger-form-grid">
              {headers.filter((h) => base?.cells[h.column]?.formula).map(control)}
            </div>
          </details>
        )}
        <label>
          Причина изменения
          <textarea
            required
            maxLength={2000}
            value={reason}
            onInput={(e) => setReason(e.currentTarget.value)}
          />
        </label>
        {conflict && latest && (
          <section role="status">
            <h3>Проверьте последнюю версию</h3>
            {Object.entries(draft).map(([col, d]) => (
              <p key={col}>
                {col} · Ваш ввод: {d.text} · Последнее сохранённое значение:{' '}
                {ledgerValue(latest.cells[col]?.value)}
              </p>
            ))}
            {draftNote !== undefined && <p>C · Последнее сохранённое примечание: {settlementCellNote(latest, 'C') || '—'}</p>}
            <button class="button" type="button" onClick={() => setBase(latest)}>
              Применить мой ввод к последней версии
            </button>
          </section>
        )}
        <p role="status">{feedback}</p>
        <div class="button-row">
          <button class="button button-primary" disabled={conflict}>
            {base ? 'Сохранить изменения' : 'Добавить запись'}
          </button>
          <button class="button" type="button" onClick={close}>
            Отменить редактирование
          </button>
        </div>
      </fieldset>
    </form>
  );
}

interface Revision {
  id: string;
  action: string;
  version: number;
  reason?: string;
  actor_name?: string;
  created_at?: string;
  after_state?: { cells: Record<string, Cell> };
}
export function LedgerHistory({
  client,
  row,
  busy,
  save,
  close,
}: {
  client: Client;
  row: LedgerRow;
  busy: boolean;
  save: Save;
  close: () => void;
}) {
  const [events, setEvents] = useState<Revision[]>([]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError('');
    readRpc<Revision[]>(client, 'garage_ledger_history', { p_row_id: row.id }, ac.signal)
      .then((data) => {
        if (!ac.signal.aborted) setEvents(data);
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(ledgerFailure(e));
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [row.id, client, attempt]);
  async function change(revision?: Revision) {
    if (!form.current?.reportValidity() || busy) return;
    const params = { p_row_id: row.id, p_expected_version: row.version, p_reason: reason.trim() };
    const ok = revision
      ? await save('garage_ledger_restore', { ...params, p_revision_id: String(revision.id) })
      : await save('garage_ledger_save_row', {
          ...params,
          p_cells: row.cells,
          p_section: row.section,
          p_archived: true,
        });
    if (ok) close();
  }
  return (
    <form class="ledger-form ledger-history" ref={form} onSubmit={(e) => e.preventDefault()}>
      <fieldset disabled={busy}>
        <legend>История и восстановление записи</legend>
        <label>
          Причина архивации или восстановления
          <textarea
            required
            maxLength={2000}
            value={reason}
            onInput={(e) => setReason(e.currentTarget.value)}
          />
        </label>
        {loading && <p role="status">Загрузка истории записи…</p>}
        {error && (
          <p role="alert">
            {error}{' '}
            <button class="button" type="button" onClick={() => setAttempt((v) => v + 1)}>
              Повторить загрузку истории
            </button>
          </p>
        )}
        <ol>
          {events.map((entry) => (
            <li key={entry.id}>
              <strong>
                {entry.action === 'import' ? 'Исходная запись книги' : 'Версия ' + entry.version}
              </strong>
              <p>{entry.action === 'import' ? 'Исходный снимок книги' : entry.reason}</p>
              <small>
                {entry.actor_name}{' '}
                {entry.created_at &&
                  new Date(entry.created_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk' })}
              </small>
              <details class="ledger-source-detail">
                <summary>Значения в этой версии</summary>
                <dl>
                  {Object.entries(entry.after_state?.cells || {}).map(([key, c]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>
                        {ledgerValue(c.value, c.type)} {(c.formula || c.expression) && <code>{c.formula || c.expression}</code>}
                      </dd>
                      {visibleSettlementNote(c.note) && <dd><p>{visibleSettlementNote(c.note)}</p></dd>}
                    </div>
                  ))}
                </dl>
              </details>
              <button class="button" type="button" onClick={() => change(entry)}>
                Восстановить эту версию
              </button>
            </li>
          ))}
        </ol>
        {!row.archived && (
          <button class="button" type="button" onClick={() => change()}>
            В архив
          </button>
        )}{' '}
        <button type="button" class="button" onClick={close}>
          Закрыть историю
        </button>
      </fieldset>
    </form>
  );
}
