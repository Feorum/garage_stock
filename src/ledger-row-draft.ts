import { hasSettlementExpression, parseSettlementAmount } from './ledger-settlement.js';
import type { Cells, Header, LedgerRow, Value } from './ledger-types';

export type LedgerEdits = Record<string, { text: string; override: boolean }>;

export function ledgerColumn(header: Header, base: LedgerRow | null, samples: LedgerRow[], settlement = false) {
  const { column, label } = header;
  const cell = base?.cells[column];
  const sample = cell ?? samples.find(row => row.cells[column])?.cells[column];
  let type = header.type || sample?.type;
  if (!type) {
    if (/date|дата/i.test(label)) type = 'date';
    else if (/price|amount|area|rate|цена|стоимость|сумма|площадь|курс/i.test(label)) type = 'number';
    else type = 'string';
  }
  if (cell?.formula || type === 'error') type = 'number';
  else if (settlement && base?.source_row != null && column !== 'W' && cell?.type && cell.type !== 'error') {
    // Imported prices may contain literal notes. W uses the formatted act number, including leading zeros.
    type = cell.type;
  }
  return { cell, type, format: sample?.format || '' };
}

export function applyLedgerEdits(
  base: LedgerRow | null, headers: Header[], samples: LedgerRow[], edits: LedgerEdits, settlement = false,
): { cells: Cells } | { error: string } {
  // Start from the reviewed version. Untouched cells can contain source errors or formulas.
  const cells: Cells = structuredClone(base?.cells || {});
  for (const header of headers) {
    const { column } = header;
    const edit = edits[column];
    if (!edit) continue;
    const { cell, type, format } = ledgerColumn(header, base, samples, settlement);
    if (cell?.formula && !edit.override) {
      cells[column] = { ...cell, override: false };
      continue;
    }
    let value: Value = edit.text.trim() === '' ? null : edit.text;
    let expression: string | undefined;
    if (value !== null && type === 'number') {
      if (settlement) {
        try {
          ({ value, expression } = parseSettlementAmount(edit.text, base?.source_row == null && hasSettlementExpression(column)));
        } catch (error) {
          return { error: (error as Error).message };
        }
      } else {
        value = Number(value);
        if (!Number.isFinite(value)) return { error: 'Введите корректные числовые значения.' };
      }
    } else if (value !== null && type === 'boolean') value = value === 'true';
    if (!cell && value === null) continue;
    cells[column] = {
      ...(cell || { formula: null, cached: null, format }),
      type,
      value,
      ...(cell?.formula ? { override: true } : {}),
    };
    if (expression) cells[column].expression = expression;
    else if (settlement && cell?.expression) delete cells[column].expression;
  }
  // A new settlement can consist solely of a note, which the form applies separately.
  if (!settlement && !base && !Object.values(cells).some(cell => cell.value != null && cell.value !== '')) {
    return { error: 'Заполните хотя бы одно значение записи.' };
  }
  return { cells };
}
