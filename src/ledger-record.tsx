import {
  isSettlementSection,
  isSettlementMoney,
  resultFor,
  resultLabel,
  ledgerValue,
  ledgerIssues,
  ledgerReadOnly,
  rowDescription,
  settlementActStatus,
  settlementCellNote,
  settlementMoneyLabel,
  settlementResultLabel,
} from './ledger-shared.js';
import { settlementRules, sumSettlementAmounts } from './ledger-settlement.js';
import type { Calc, Header, LedgerRow, Sheet } from './ledger-types';
export function needsReview(sheet: Sheet, row: LedgerRow, headers: Header[], calc: Calc) {
  return (
    ledgerIssues(sheet, row, headers, calc).length > 0 ||
    headers.some((h) => resultFor(sheet, row, h.column, calc).status === 'error')
  );
}
function Values({
  sheet,
  row,
  headers,
  calc,
  original = false,
}: {
  sheet: Sheet;
  row: LedgerRow;
  headers: Header[];
  calc: Calc;
  original?: boolean;
}) {
  const cells = original ? row.original_cells || {} : row.cells;
  const settlement = isSettlementSection(sheet, row.section);
  return (
    <dl class="ledger-values">
      {headers.map((h) => {
        const cell = cells[h.column];
        const note = settlement ? settlementCellNote(row, h.column, original) : undefined;
        if (!note && (!cell || (cell.value == null && cell.cached == null && !cell.formula))) return null;
        const result = original
          ? { value: (cell?.formula ? cell.cached : cell?.value) ?? null, status: 'ok', error: '', warning: '' }
          : resultFor(sheet, row, h.column, calc);
        const label = settlement ? settlementResultLabel(row, h.column, result, original) : resultLabel(result, cell?.type);
        const rule = settlement && row.source_row == null && Object.hasOwn(settlementRules, h.column)
          ? settlementRules[h.column as keyof typeof settlementRules]
          : undefined;
        return (
          <div key={h.column}>
            <dt>
              {h.column} · {original ? h.sourceLabel || h.label : h.label}
            </dt>
            <dd>{label}</dd>
            {note && <dd class="ledger-cell-note">Примечание · {note}</dd>}
            {result.error && <p class="is-warning">{result.error}</p>}
            {result.warning && <p class="is-warning">{result.warning}</p>}
            {cell?.formula && (
              <p class="ledger-cell-note">
                {cell.override && !original ? 'Значение задано вручную' : 'Исходная формула'} ·{' '}
                <code>{cell.formula}</code>
              </p>
            )}
            {(cell?.expression || rule) && <dd class="ledger-cell-note"><code>{cell?.expression || rule}</code></dd>}
          </div>
        );
      })}
    </dl>
  );
}
export function LedgerRecord({
  sheet,
  row,
  headers,
  calc,
  locked,
  edit,
  history,
}: {
  sheet: Sheet;
  row: LedgerRow;
  headers: Header[];
  calc: Calc;
  locked: boolean;
  edit: () => void;
  history: () => void;
}) {
  const date = headers.find((h) => /date|дат[аы]/i.test(h.label))?.column || 'A';
  const amount = headers.find((h) => /^(price|цена|сумма|стоимость)(\s|$)/i.test(h.label))?.column || 'B';
  const settlement = isSettlementSection(sheet, row.section);
  const actStatus = settlement ? settlementActStatus(row, resultFor(sheet, row, 'W', calc)) : undefined;
  const origin = settlement && row.cells.C?.origin_order?.match(
    /^(standard|custom):([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i,
  );
  const orderLink = origin && '#orders/' + (origin[1] === 'custom' ? 'custom-' : '') + origin[2];
  const results = headers.map((h) => resultFor(sheet, row, h.column, calc));
  const errors = results.filter((r) => r.status === 'error').length,
    manual = results.filter((r) => r.status === 'override').length;
  const issues = ledgerIssues(sheet, row, headers, calc);
  const summaryValue = (column: string, type?: string) => {
    const result = resultFor(sheet, row, column, calc);
    return settlement ? settlementResultLabel(row, column, result) : resultLabel(result, type);
  };
  return (
    <details class="ledger-record" data-ledger-row={row.id} data-settlement-act={actStatus}>
      <summary class="ledger-summary">
        <span class="ledger-row-number">{row.source_row ?? 'Новая'}</span>
        <span class="ledger-row-date">
          {summaryValue(date, row.cells[date]?.type)}
        </span>
        <strong class="ledger-row-description">{rowDescription(row, headers)}</strong>
        <span class="ledger-row-amount">{summaryValue(amount)}</span>
        <span class="ledger-row-state">
          {row.archived
            ? 'В архиве'
            : errors
              ? 'Недоступно: ' + errors
              : issues.length
                ? 'Нужна проверка'
                : manual
                  ? 'Вручную: ' + manual
                  : row.version > 1
                    ? 'Изменено'
                    : settlement && row.source_row == null
                      ? 'Ручная запись'
                      : 'Исходная запись'}
          {actStatus && <><br />{actStatus === 'act' ? 'Есть акт' : actStatus === 'owner' ? 'Работа владельца' : 'Акт не подтверждён'}</>}
        </span>
      </summary>
      <div class="ledger-record-body">
        {issues.map((i) => (
          <p class="is-warning" key={i}>
            {i}
          </p>
        ))}
        <Values {...{ sheet, row, headers, calc }} />
        {orderLink && <p><a href={orderLink}>Открыть заказ в приложении</a></p>}
        <p>
          {sheet.name} · {row.source_row ? 'исходная строка ' + row.source_row : 'ручная запись'} · версия{' '}
          {row.version}
        </p>
        {row.original_cells && (!settlement || row.source_row != null) && (
          <details class="ledger-source-detail">
            <summary>Исходные значения и формулы книги</summary>
            <Values {...{ sheet, row, headers, calc }} original />
          </details>
        )}
        {!ledgerReadOnly(sheet, row.section, row) && (
          <div class="button-row">
            <button class="button" disabled={locked} onClick={edit}>
              Изменить запись
            </button>
            <button class="button" disabled={locked} onClick={history}>
              {row.archived ? 'История и восстановление' : 'История / архив'}
            </button>
          </div>
        )}
      </div>
    </details>
  );
}
export function Totals({
  sheet,
  rows,
  headers,
  calc,
}: {
  sheet: Sheet;
  rows: LedgerRow[];
  headers: Header[];
  calc: Calc;
}) {
  const settlement = isSettlementSection(sheet, rows[0]?.section || '');
  return (
    <details class="ledger-source-detail">
      <summary>Текущие итоги по столбцам раздела</summary>
      <p>Все действующие записи раздела, включая ручные. Фильтры списка не меняют итог.</p>
      <dl class="ledger-values">
        {headers
          .filter((h) => !settlement || !['A', 'C', 'V', 'W'].includes(h.column))
          .filter((h) => !/rate|курс|процент|%|date|дата|цена\s*(за|м)/i.test(h.label))
          .map((h) => {
            const money = settlement && isSettlementMoney(h.column);
            const display = money ? settlementMoneyLabel : ledgerValue;
            const values: number[] = [];
            let missing = 0, blank = 0;
            for (const row of rows) {
              if (row.archived) continue;
              const r = resultFor(sheet, row, h.column, calc);
              if (r.status === 'error') missing++;
              else if (typeof r.value === 'number' && Number.isFinite(r.value)) {
                values.push(r.value);
              } else if (r.value == null || r.value === '') {
                blank++;
                if (!settlement && /^(price|цена)(\s|$)/i.test(h.label)) missing++;
              }
            }
            if (!(values.length || missing)) return null;
            const total = money ? sumSettlementAmounts(values) : values.reduce((sum, value) => sum + value, 0);
            return (
              <div key={h.column}>
                <dt>
                  {h.column} · {h.label}
                </dt>
                <dd>{missing ? 'Недоступно' : display(total)}</dd>
                {missing > 0 ? (
                  <p>
                    Неподтверждённых значений: {missing}. Сумма известных значений: {display(total)}.
                  </p>
                ) : (
                  blank > 0 && <p>Пустых полей исключено: {blank}.</p>
                )}
              </div>
            );
          })}
      </dl>
    </details>
  );
}
