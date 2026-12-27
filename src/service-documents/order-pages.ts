import { fieldTargets, measure, page, rule, wrapped, write } from './paper-layout';
import { cellResult, columnIndex, edges, format, sheetContent, type SheetRow } from './sheet-content';
import { referenceRows } from './sheet-format';
import type { Bill, DocumentData } from './model';

function printedHeight(value: number) {
  // The reference is printed on the Excel 96-dpi grid, converted to 1/100 mm.
  return Math.floor(Math.floor(value * 4 / 3) * 2540 / 96) * 72 / 2540;
}
const fields: Record<number, Record<string, string>> = {
  4: { G: 'workshop.taxId' }, 8: { A: 'document.number' },
  18: { U: 'document.carOwner' },
  21: { A: 'document.brand', Q: 'document.model', AH: 'document.plate', BB: 'document.vin', BS: 'document.year', CE: 'document.mileage' },
  53: { CB: 'document.preparedBy' }, 55: { BQ: 'document.inspected' },
};
function cellField({ slot, number }: SheetRow, col: string, rows: SheetRow[], data: DocumentData) {
  if (slot === 6 || slot === 66) return slot === 6 ? 'document.date' : 'document.endDate';
  const group = slot >= 27 && slot <= 32 ? 'works' : slot >= 39 && slot <= 41 ? 'supplies' :
    slot >= 47 && slot <= 49 ? 'parts' : undefined;
  if (!group) return fields[slot]?.[col];
  const index = number - 1 - rows.findIndex(row => row.slot === { works: 27, supplies: 39, parts: 47 }[group]);
  if (!data.draft[group][index]) return;
  const key = col === 'BC' || (col === 'AO' && group === 'supplies') ? 'count' :
    col === 'AC' || col === 'AO' ? 'unit' : col === 'BR' || col === 'BA' ? 'price' : col === 'BP' ? 'condition' : 'name';
  return group + '.' + index + '.' + key;
}

export function orderPages(data: DocumentData, bill?: Bill) {
  const { rows, breaks } = sheetContent(data, bill);
  let p = page();
  const pages = [p];
  let top = 0;
  for (const row of rows) {
    const { slot, number } = row;
    if (breaks.includes(number - 1)) {
      p = page();
      pages.push(p);
      top = 0;
    }
    const bottom = top + printedHeight(row.height);
    if (slot >= 51 && slot <= 60) rule(p, edges[67], top, edges[67], bottom);
    if (slot >= 62) rule(p, edges[56], top, edges[56], bottom);
    for (const { left, right, down } of row.merges) {
      const col = columnIndex(left);
      const x = edges[col - 1], end = edges[columnIndex(right)];
      const width = end - x;
      const height = rows.slice(number - 1, number + down).reduce((sum, r) => sum + printedHeight(r.height), 0);
      const style = referenceRows[slot][2].find(([first, last]) => col >= first && col <= last)![2];
      const grid = (slot === 4 && left === 'G') || slot === 20 || slot === 21 ||
        ((slot >= 25 && slot <= 33 || slot >= 37 && slot <= 42 || slot >= 45 && slot <= 49) && left !== 'CJ') ||
        (slot >= 51 && slot <= 57 && col <= 66);
      if (grid) {
        rule(p, x, top, end, top);
        rule(p, x, top, x, top + height);
        rule(p, end, top, end, top + height);
        rule(p, x, top + height, end, top + height);
      } else if (style === 51 || style === 43) {
        rule(p, x, top + height, end, top + height);
      }
      const field = cellField(row, left, rows, data);
      if (field) p.targets.push({ x, y: top, width, height, field });
      const value = cellResult(row.cells[left] ?? '');
      if (value === '') continue;
      const { face, size: originalSize, align, vertical, amount, white } = format(style);
      const text = typeof value === 'number' ? (amount ? value.toFixed(2) : String(value)).replace('.', ',') : value;
      const targets = slot === 1 ? fieldTargets(text, [
        { field: 'workshop.name', value: data.workshop.name }, { field: 'workshop.site', value: data.workshop.site },
      ]) : slot === 10 && left === 'K' ? fieldTargets(text, [
        { field: 'customer.name', value: data.profile.name }, { field: 'customer.address', value: data.profile.address },
      ]) : undefined;
      const size = row.overflow[left] === 'shrink' ? originalSize * (width - 3) / measure(text, originalSize, face) : originalSize;
      const lines = face === 'italic' ? [{ text, last: true }] : wrapped(text, width - 2, size, face);
      const leading = size === 9 ? 9.9 : 11.15;
      const offset = (lines.length - 1) * leading;
      const start = row.overflow[left] === 'wrap' ? (height - offset) / 2 + size * .34 : vertical === 'top' ? (size === 8 ? 8.15 : size === 11 ? 10.8 : 9.95)
        : vertical === 'bottom' ? height - 3.15 - offset : (height - offset) / 2 + size * .34;
      lines.forEach(({ text: line, last }, i) => {
        const length = measure(line, size, face);
        const pos = align === 'center' ? (width - length) / 2 : align === 'right' ? width - 1 - length : 1;
        const printed = write(p, line, x + pos, top + start + i * leading, size, {
          face, field, color: white ? '#fff' : undefined, justify: align === 'justify' && !last ? width - 2 : undefined,
        });
        targets?.(p, printed);
      });
    }
    top = bottom;
  }
  for (const sheet of pages) {
    // Consolidate shared cell borders so antialiasing cannot darken them.
    const unique = new Map(sheet.rules.map(line => [[line.x, line.y, line.endX, line.endY].join(), line]));
    sheet.rules = Array.from(unique.values());
  }
  return pages;
}
