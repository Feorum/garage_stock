import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  ledgerHeaders,
  ledgerValue,
  resultLabel,
  settlementCellNote,
  settlementResultLabel,
} from './ledger-shared.js';
import {
  reconcileLedger,
  reconciliationValue,
  type LedgerProfile,
  type ReconciliationRecord,
  type ReconciliationSource,
} from './ledger-reconciliation-model';
import { readLedgerSheetVersion } from './ledger-reconciliation-read';
import { useOwnerData } from './owner-data';
import type { Cell, Header, LedgerRow, Sheet, Workbook } from './ledger-types';
import type { Client } from './workspace-types';
import './ledger-reconciliation.css';

const STATUS = {
  linked: 'Сопоставлено',
  'order-only': 'Заказ без пары',
  'act-only': 'Расчёт с актом без пары',
  'without-act': 'Работа владельца без акта',
  'act-unknown': 'Статус акта не определён',
};
const REASONS = {
  'missing-date': 'Дата работы отсутствует или не определена.',
  'missing-vin': 'Полный VIN из 17 символов не найден.',
  'multiple-vins': 'В тексте расчёта указано несколько разных VIN.',
  collision: 'VIN и дата повторяются среди строк одного из листов.',
  'no-counterpart': 'На другом листе нет строки с этим VIN и датой.',
};
const FIELDS = {
  orders: [
    ['A', 'Дата заказа'], ['C', 'Менеджер'], ['D', 'Модель'], ['E', 'VIN'], ['F', 'Цвет'],
    ['G', 'Оклейка'], ['H', 'Тонировка'], ['I', 'Готовность'], ['J', 'Заметки исполнения'],
  ],
  settlement: [
    ['A', 'Дата работы'], ['B', 'Цена'], ['C', 'Запись о работе'], ['V', 'Плательщик'], ['W', '№ счёта / акта'],
  ],
};
const PAGE_SIZE = 30;

export function ledgerProfile(sheet: Sheet): LedgerProfile | undefined {
  const profile = sheet.metadata?.profile;
  return profile === 'orders' || profile === 'settlement' ? profile : undefined;
}

export function ledgerBookLabel(book: Workbook, books: Workbook[]) {
  const title = book.name || book.filename || 'Книга';
  const versions = books.filter((candidate) => (candidate.name || candidate.filename || 'Книга') === title);
  if (versions.length < 2) return title;
  const imported = book.imported_at ? new Date(book.imported_at) : null;
  const date = imported && !Number.isNaN(imported.getTime()) ? imported.toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Minsk',
  }) : '';
  const suffix = book.id.slice(-8);
  const reference = versions.some((version) => version.id !== book.id && version.id.endsWith(suffix)) ? book.id : suffix;
  return date ? `${date} · ${title} · ${reference}` : `${reference} · ${title}`;
}

function rowLabel(row: LedgerRow) {
  return row.source_row == null ? 'Ручная запись' : `Строка ${row.source_row}`;
}

function originalValue(cell?: Cell) {
  return cell?.formula ? cell.cached : cell?.value;
}

function currentLabel(source: ReconciliationSource, row: LedgerRow, column: string) {
  const result = reconciliationValue(source, row, column);
  return ledgerProfile(source.data.sheet) === 'settlement'
    ? settlementResultLabel(row, column, result)
    : resultLabel(result, row.cells[column]?.type);
}

function searchable(source: ReconciliationSource, row: LedgerRow) {
  return [rowLabel(row), ...Object.entries(row.cells).flatMap(([column, cell]) => [
    currentLabel(source, row, column), cell.value, settlementCellNote(row, column), cell.expression,
  ])].join(' ');
}

function Fact({
  source, row, field, original = false,
}: {
  source: ReconciliationSource;
  row: LedgerRow;
  field: Header;
  original?: boolean;
}) {
  const { column, label } = field;
  const cell = (original ? row.original_cells : row.cells)?.[column];
  const result = original ? null : reconciliationValue(source, row, column);
  const settlement = ledgerProfile(source.data.sheet) === 'settlement';
  const originalCellValue = originalValue(cell);
  const value = original
    ? settlement
      ? settlementResultLabel(row, column, { value: originalCellValue ?? null, status: 'ok' }, true)
      : ledgerValue(originalCellValue, cell?.type)
    : currentLabel(source, row, column);
  const note = settlementCellNote(row, column, original);
  return (
    <div>
      <dt>{column} · {label}</dt>
      <dd>{value}</dd>
      {result?.error && <p class="ledger-cell-note is-warning">{result.error}</p>}
      {cell?.formula && <p class="ledger-cell-note">Формула · <code>{cell.formula}</code></p>}
      {cell?.expression && <p class="ledger-cell-note">Введено · <code>{cell.expression}</code></p>}
      {original && settlement && column === 'W' && cell?.format && cell.format !== 'General' && (
        <p class="ledger-cell-note">Формат · <code>{cell.format}</code></p>
      )}
      {note && <p class="ledger-reconciliation-note">Примечание к ячейке · {note}</p>}
    </div>
  );
}

function SourceRow({
  source, row, profile,
}: {
  source: ReconciliationSource;
  row: LedgerRow;
  profile: LedgerProfile;
}) {
  const fields = FIELDS[profile].map(([column, label]) => ({ column, label }));
  const sourceColumns = Object.keys(row.metadata?.cell_sources || {});
  const original = Object.fromEntries(sourceColumns.map((column) =>
    [column, row.original_cells?.[column] || { type: 'string', value: null }]));
  const headers = ledgerHeaders(source.data.sheet, profile, [row, { ...row, cells: { ...original, ...row.original_cells } }]);
  return (
    <section class="ledger-reconciliation-side">
      <h4>{profile === 'orders' ? 'Заказ' : 'Расчёт'} · {rowLabel(row)}</h4>
      <p class="ledger-cell-note">{source.data.sheet.name}</p>
      <dl class="ledger-values ledger-reconciliation-facts">
        {fields.map((field) => <Fact key={field.column} {...{ source, row, field }} />)}
      </dl>
      <details class="ledger-source-detail">
        <summary>Все значения записи</summary>
        <dl class="ledger-values">
          {headers.filter(({ column }) => !!row.cells[column] || !!settlementCellNote(row, column)).map((field) =>
            <Fact key={field.column} {...{ source, row, field }} />)}
        </dl>
      </details>
      {row.original_cells && (
        <details class="ledger-source-detail">
          <summary>Исходные значения и формулы книги</summary>
          <dl class="ledger-values">
            {headers.filter(({ column }) => !!row.original_cells?.[column] || !!settlementCellNote(row, column, true))
              .map((field) => (
                <Fact key={field.column} source={source} row={row} field={{
                  ...field, label: field.sourceLabel || field.label,
                }} original />
              ))}
          </dl>
        </details>
      )}
    </section>
  );
}

function Record({ record, orders, settlement }: {
  record: ReconciliationRecord; orders: ReconciliationSource; settlement: ReconciliationSource;
}) {
  const [expanded, setExpanded] = useState(false);
  const key = record.order || record.settlement;
  const locations = [
    record.order && `Заказ · ${rowLabel(record.order.row).toLocaleLowerCase('ru')}`,
    record.settlement && `Расчёт · ${rowLabel(record.settlement.row).toLocaleLowerCase('ru')}`,
  ].filter(Boolean).join(' / ');
  const act = record.settlement && (record.status === 'linked' || record.status === 'act-only')
    ? currentLabel(settlement, record.settlement.row, 'W').trim()
      || String(reconciliationValue(settlement, record.settlement.row, 'W').value ?? '') : '';
  return (
    <details class="ledger-reconciliation-record" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary class="ledger-reconciliation-summary">
        <span>{key?.date ? ledgerValue(key.date, 'date') : 'Без даты'}</span>
        <strong>
          {STATUS[record.status]}{act && ` · ${act.startsWith('№') ? act : `№ ${act}`}`}
          <small>{locations}</small>
        </strong>
        <span>{key?.vins.join(' / ') || 'VIN не указан'}</span>
      </summary>
      {expanded && (
        <div class="ledger-reconciliation-body">
          {record.reason && <p>{REASONS[record.reason]}</p>}
          {record.status === 'act-unknown' && <p>Значение W нужно проверить.</p>}
          <div class="ledger-reconciliation-sides">
            {record.order && <SourceRow source={orders} row={record.order.row} profile="orders" />}
            {record.settlement && <SourceRow source={settlement} row={record.settlement.row} profile="settlement" />}
          </div>
        </div>
      )}
    </details>
  );
}

export function LedgerReconciliation({
  client, source, profile, books, disabled,
}: {
  client: Client; source: ReconciliationSource; profile: LedgerProfile; books: Workbook[]; disabled: boolean;
}) {
  const { latestLedgerRevision } = useOwnerData();
  const opposite = profile === 'orders' ? 'settlement' : 'orders';
  const choices = useMemo(() => books.flatMap((book) => book.sheets
    .filter((sheet) => ledgerProfile(sheet) === opposite)
    .map((sheet) => ({ book, sheet }))), [books, opposite]);
  const [selected, setSelected] = useState('');
  const [other, setOther] = useState<{ source: ReconciliationSource; counterpart: ReconciliationSource } | null>(null);
  const [failed, setFailed] = useState<{ source: ReconciliationSource; targetId: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const id = choices.length === 1 ? choices[0].sheet.id : selected;
  const target = choices.find(({ sheet }) => sheet.id === id);
  const targetId = target?.sheet.id;
  const counterpart = other?.source === source && other.counterpart.data.sheet.id === targetId ? other.counterpart : null;
  const loadFailed = failed?.source === source && failed.targetId === targetId;

  useEffect(() => {
    if (!targetId || !target || counterpart) return;
    const abort = new AbortController();
    const active = source.data.import;
    const reuse = source.calc && { id: active.id, revision: active.revision, calculator: source.calc };
    void readLedgerSheetVersion(client, targetId, abort.signal, latestLedgerRevision, reuse)
      .then(({ data, calculation }) => {
        if (data.import.id !== target.book.id || ledgerProfile(data.sheet) !== opposite) throw new Error();
        if (data.import.id === active.id && data.import.revision !== active.revision) throw new Error();
        if (!abort.signal.aborted) setOther({ source, counterpart: { data, calc: calculation.calculator } });
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed({ source, targetId });
      });
    return () => abort.abort();
  }, [client, targetId, retry, source, latestLedgerRevision]);

  const orders = profile === 'orders' ? source : counterpart;
  const settlement = profile === 'settlement' ? source : counterpart;
  const records = useMemo(() => orders && settlement ? reconcileLedger(orders, settlement) : [], [orders, settlement]);
  const counts = useMemo(() => {
    const counts: Record<ReconciliationRecord['status'], number> = {
      linked: 0, 'order-only': 0, 'act-only': 0, 'without-act': 0, 'act-unknown': 0,
    };
    for (const row of records) counts[row.status]++;
    return counts;
  }, [records]);
  const needle = query.trim().toLocaleLowerCase('ru');
  const shown = records.filter((record) =>
    (!filter || record.status === filter) && (!needle || [
      record.order?.vins.join(' '), record.settlement?.vins.join(' '),
      record.order && orders && searchable(orders, record.order.row),
      record.settlement && settlement && searchable(settlement, record.settlement.row),
    ].join(' ').toLocaleLowerCase('ru').includes(needle)));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1));
  const orderCount = counts.linked + counts['order-only'];
  const settlementCount = records.length - counts['order-only'];
  const title = opposite === 'orders' ? 'Книга и лист заказов' : 'Книга и лист расчёта';

  return (
    <section id="ledger-reconciliation" class="ledger-reconciliation" aria-label="Сверка заказов и расчёта">
      <h3>Сверка заказов и расчёта</h3>
      <p class="ledger-reconciliation-intro">
        Действующие записи сопоставляются по полному VIN и дате в столбце A. Для сопоставления требуется номер счёта / акта в W.
      </p>
      <div class="ledger-toolbar">
        <label>
          {title}
          <select disabled={disabled || !choices.length} value={id} onChange={(event) => {
            setSelected(event.currentTarget.value);
            setOther(null);
            setFailed(null);
            setPage(0);
          }}>
            {choices.length !== 1 && <option value="">Выберите книгу и лист</option>}
            {choices.map(({ book, sheet }) => (
              <option key={sheet.id} value={sheet.id}>
                {choices.some((choice) => choice.sheet.id !== sheet.id && choice.sheet.name === sheet.name)
                  ? `${ledgerBookLabel(book, books)} · ${sheet.name}`
                  : `${sheet.name} · ${ledgerBookLabel(book, books)}`}
              </option>
            ))}
          </select>
        </label>
        {loadFailed && (
          <button type="button" class="button" disabled={disabled} onClick={() => {
            setFailed(null);
            setRetry(retry + 1);
          }}>Загрузить ещё раз</button>
        )}
      </div>
      {!choices.length && <p role="status">Нет импортированного листа для сверки.</p>}
      {!!targetId && !counterpart && (
        <p role="status">{loadFailed ? 'Не удалось загрузить лист для сверки.' : 'Загрузка листа для сверки…'}</p>
      )}
      {orders && settlement && (
        <>
          <p role="status">Действующие заказы · {orderCount} / Строки расчёта · {settlementCount}</p>
          <dl class="ledger-counts ledger-reconciliation-counts">
            {(Object.keys(counts) as (keyof typeof counts)[]).map((status) => (
              <div key={status}><dt>{STATUS[status]}</dt><dd>{counts[status]}</dd></div>
            ))}
          </dl>
          <div class="ledger-toolbar">
            <label>
              Статус сверки
              <select value={filter} onChange={(event) => {
                setFilter(event.currentTarget.value);
                setPage(0);
              }}>
                <option value="">Все записи сверки</option>
                {(Object.keys(STATUS) as (keyof typeof STATUS)[]).map((status) => (
                  <option key={status} value={status}>{STATUS[status]}</option>
                ))}
              </select>
            </label>
            <label>
              Поиск по сверке
              <input type="search" value={query} onInput={(event) => {
                setQuery(event.currentTarget.value);
                setPage(0);
              }} />
            </label>
          </div>
          {shown.length ? (
            <div class="ledger-list">
              {shown.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).map((record) => (
                <Record key={record.order?.row.id || record.settlement?.row.id} {...{ record, orders, settlement }} />
              ))}
            </div>
          ) : <p>Подходящих записей нет.</p>}
          {shown.length > PAGE_SIZE && (
            <div class="ledger-pagination">
              <p>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, shown.length)} из {shown.length}</p>
              <div>
                <button type="button" class="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Предыдущие</button>
                <button type="button" class="button" disabled={(currentPage + 1) * PAGE_SIZE >= shown.length} onClick={() => setPage(currentPage + 1)}>Следующие</button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
