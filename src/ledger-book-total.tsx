import { resultFor, resultLabel } from './ledger-shared.js';
import type { Calc, LedgerData } from './ledger-types';

const headers = { F: 'моя зп', Q: 'аренда', R: 'мойка', S: 'расх.', T: 'доход', U: 'общий' };

export function LedgerBookTotal({ data, calc }: { data: LedgerData; calc: Calc }) {
  // The November layout moves the same total down one row. Identify its labels
  // and verify the actual formula before offering it as the workbook total.
  const matches = data.rows.filter(row => !row.archived && row.source_row != null &&
    Object.entries(headers).every(([col, label]) => String(row.cells[col]?.value ?? '').trim().toLowerCase() === label));
  if (matches.length !== 1) return null;
  const number = matches[0].source_row! + 1;
  const total = data.rows.find(row => !row.archived && row.source_row === number);
  const formula = total?.cells.U?.formula;
  if (!total || !formula || formula.replace(/[\u0020$=]/g, '').toUpperCase() !== `SUM(Q${number}:T${number})+F${number}`) return null;
  const result = resultFor(data.sheet, total, 'U', calc);
  return <details class="owner-board-card">
    <summary>Общий по выбранному листу · {resultLabel(result)}</summary>
    <p>{data.sheet.name} · U{number} · <code>{formula}</code></p>
    {total.cells.U.override && <p>Показанное значение задано вручную.</p>}
    <dl class="ledger-values">{['Q','R','S','T','F'].map(col =>
      <div key={col}><dt>{String(matches[0].cells[col].value)}</dt>
        <dd>{resultLabel(resultFor(data.sheet,total,col,calc))}</dd></div>)}</dl>
  </details>;
}
