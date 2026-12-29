import { actDateLabel, amountInWords } from '../act-amounts.js';
import { hundredths } from '../pay-model';
import { price, workOrderNotes } from './document-text';
import { DocumentIssue, includedCustomerCharge, type Bill, type DocumentData } from './model';
import { measure, wrapped, type Face } from './paper-layout';
import { columnBands, mergeRanges, referenceRows } from './sheet-format';

type Formula = { formula: string; value: string | number };
export type Cell = string | number | Formula;
export const cellResult = (cell: Cell) => typeof cell === 'object' ? cell.value : cell;
const rubles = (kopeks: number) => kopeks / 100;
export const columnIndex = (name: string) => [...name].reduce((n, ch) => 26 * n + ch.charCodeAt(0) - 64, 0);
export function column(index: number) {
  return (index > 26 ? String.fromCharCode(64 + Math.floor((index - 1) / 26)) : '') + String.fromCharCode(65 + (index - 1) % 26);
}

const ranges = new Map<number, { left: string; right: string; down: number }[]>();
for (const range of mergeRanges) {
  const [, left, first, right, last] = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range)!;
  const row = Number(first);
  if (!ranges.has(row)) ranges.set(row, []);
  ranges.get(row)!.push({ left, right, down: Number(last) - row });
}

// Excel widths are digit-width multiples. Hidden columns occupy no paper.
// Keep all coordinates in points, including the 6 mm print margin.
export const edges = [16.95];
for (const [first, last, width, hidden] of columnBands) {
  for (let col = first; col <= Math.min(last, 100); ++col) {
    edges.push(edges[col - 1] + (hidden ? 0 : width * 4.99));
  }
}

export function format(id: number) {
  const heading = [25, 28, 60, 65, 72, 79].includes(id);
  const caption = [44, 52, 57].includes(id);
  const size = heading || id === 85 ? 9 : caption ? 8 : id === 83 ? 11 : 10;
  const face: Face = heading || [34, 48, 83].includes(id) ? 'bold' : caption ? 'italic' : 'regular';
  const align = [53, 54, 59].includes(id) ? 'justify' : id === 49 ? 'left' : id === 50 ? 'right' : 'center';
  const vertical = caption || [34, 63, 83].includes(id) ? 'top' :
    [20, 40, 43, 49, 50, 51, 54, 58, 59, 87].includes(id) ? 'bottom' : 'center';
  return { size, face, align, vertical, amount: [16, 17, 48].includes(id), white: [54, 56, 57].includes(id) };
}

function dateValues(iso: string) {
  let month = '';
  try { month = actDateLabel(iso, 'г.').split(' ')[1]; } catch { /* Still editing the date. */ }
  return { A: '"', C: month ? Number(iso.slice(8)) : '', G: '"', J: month, AA: month ? Number(iso.slice(0, 4)) : '', AH: 'г.' };
}

function subtotal(first: number, last: number, value: number): Formula {
  const range = (col: string) => col + first + ':' + col + last;
  // A deleted price must not turn a named item into a gift. Compare positions,
  // not just counts, even after editing the workbook outside the application.
  const names = range('E'), amounts = range('BR');
  const paired = 'SUMPRODUCT(--(' + names + '<>""),--ISNUMBER(' + amounts + '))';
  const complete = 'AND(COUNT(' + amounts + ')=COUNTA(' + names + '),' + paired + '=COUNTA(' + names + '))';
  return { formula: 'IF(' + complete + ',ROUND(SUM(' + amounts + '),2),"Уточнить")', value: rubles(value) };
}

export interface SheetRow {
  number: number;
  slot: number;
  height: number;
  cells: Record<string, Cell>;
  overflow: Record<string, 'wrap' | 'shrink'>;
  merges: { left: string; right: string; down: number }[];
}

// Only enlarge a populated row if its text cannot fit the source cell.
// Long monetary values must remain numeric and legible, never a row of #s.
function fitContent(row: SheetRow) {
  const variable = [1, 8, 10, 18, 21, 53, 59].includes(row.slot) || row.slot >= 27 && row.slot <= 32 ||
    row.slot >= 39 && row.slot <= 41 || row.slot >= 47 && row.slot <= 49;
  for (const { left, right } of row.merges) {
    const value = cellResult(row.cells[left] ?? '');
    if (value === '') continue;
    const col = columnIndex(left);
    const id = referenceRows[row.slot][2].find(([first, last]) => col >= first && col <= last)![2];
    const { face, size, amount } = format(id);
    const available = edges[columnIndex(right)] - edges[col - 1] - 2;
    if (typeof value === 'number') {
      const printed = amount ? value.toFixed(2) : String(value);
      if (measure(printed, size, face) > available - 1) row.overflow[left] = 'shrink';
    } else if (variable) {
      const lines = wrapped(value, available, size, face).length;
      if (lines > 1) {
        if (lines * 11.2 + 1 > row.height) row.height = lines * 14 + 4;
        if (id === 51 || id === 43) row.overflow[left] = 'wrap';
      }
    }
  }
}

// Keep the blank form intact for 6 jobs / 3 supplies / 3 customer parts.
// Additional lines duplicate an interior row, including its styles and merges.
// The row numbers below are source positions, never saved customer identities.
export function sheetContent(data: DocumentData, bill?: Bill) {
  const { draft: d, workshop: w, profile: c } = data;
  const slots = Array.from({ length: 66 }, (_, i) => i + 1);
  slots.splice(48, 0, ...Array(Math.max(0, d.parts.length - 3)).fill(48));
  slots.splice(40, 0, ...Array(Math.max(0, d.supplies.length - 3)).fill(40));
  slots.splice(31, 0, ...Array(Math.max(0, d.works.length - 6)).fill(29));
  const rows: SheetRow[] = slots.map((slot, i) => ({
    number: i + 1, slot, height: referenceRows[slot]?.[0] ?? 11.25, cells: {}, overflow: {}, merges: ranges.get(slot) ?? [],
  }));
  function put(slot: number, cells: Record<string, Cell>) {
    const row = rows[slots.indexOf(slot)];
    row.cells = cells;
    return row.number;
  }
  const site = w.name + ', ' + w.site;
  put(1, { A: site });
  put(2, { A: '(наименование и местонахождение исполнителя)' });
  put(4, { A: 'УНП', G: /^[1-9]\d{8}$/.test(w.taxId) ? Number(w.taxId) : w.taxId });
  put(6, dateValues(d.date));
  const title = 'ЗАКАЗ-НАРЯД' + (d.number.trim() ? ' № ' + d.number.trim() : '');
  put(8, { A: title });
  const client = c.name + ', ' + c.address;
  put(10, { A: 'Заказчик', K: client });
  put(11, { K: '(наименование и местонахождение юридического лица, фамилия, собственное имя, отчество' });
  put(14, { A: 'и место жительства физического лица, в том числе индивидуального предпринимателя)' });
  put(16, { A: '1. Общие сведения' });
  put(18, { A: 'Владелец автомобиля', U: d.carOwner.trim() });
  put(20, { A: 'Марка автомобиля', Q: 'Модель', AH: 'Регистрационный номер', BB: 'VIN либо номер кузова', BS: 'Год выпуска', CE: 'Пробег' });
  put(21, { A: d.brand.trim(), Q: d.model.trim(), AH: d.plate.trim(), BB: d.vin.trim(),
    BS: /^\d+$/.test(d.year) ? Number(d.year) : d.year, CE: /^\d+$/.test(d.mileage) ? Number(d.mileage) : d.mileage });
  put(23, { A: '2. Выполненные работы' });
  put(25, { A: '№ п/п', E: 'Наименование', BC: 'Количесво елементов', BR: 'Стоимость, руб.' });
  put(26, { A: 1, E: 2, BC: 3, BR: 4 });
  const charge = includedCustomerCharge(data, bill);
  const workTotal = put(33, { A: charge ? 'Итого · включая надбавку ' + price(charge) : 'Итого',
    BR: bill ? subtotal(27, slots.indexOf(33), bill.workKopeks) : '' });
  rows.slice(26, workTotal - 1).forEach((row, i) => {
    const item = bill?.works[i], raw = d.works[i];
    row.cells = { A: String(i + 1), E: item?.name ?? raw?.name ?? '',
      BC: item ? item.countHundredths / 100 : raw?.count ?? '', BR: item ? rubles(item.kopeks) : raw?.price ?? '' };
  });
  put(35, { A: '3. Запасные части и материалы исполнителя, оплачиваемые заказчиком' });
  put(37, { A: '№ п/п', E: 'Наименование', AC: 'Единица измерения', AO: 'Количество, кв.м.', BA: 'Цена, руб.', BR: 'Стоимость, руб.' });
  const supplyHeader = put(38, { A: 1, E: 2, AC: 3, AO: 4, BA: 5, BR: 6 });
  const supplyTotal = put(42, { A: 'Итого', BR: bill ? subtotal(supplyHeader + 1, slots.indexOf(42), bill.supplyKopeks) : '' });
  rows.slice(supplyHeader, supplyTotal - 1).forEach((row, i) => {
    const item = bill?.supplies[i], raw = d.supplies[i];
    const r = row.number;
    row.cells = {
      A: i === 1 ? '2.' : raw || !i ? String(i + 1) : '', E: item?.name ?? raw?.name ?? '', AC: item?.unit ?? raw?.unit ?? '',
      AO: item ? item.countHundredths / 100 : raw?.count ?? '', BA: item ? rubles(item.priceKopeks) : raw?.price ?? '',
      BR: { formula: 'IF(COUNT(AO' + r + ',BA' + r + ')=2,ROUND(AO' + r + '*BA' + r + ',2),"")', value: item ? rubles(item.kopeks) : '' },
    };
  });
  put(43, { A: '4. Запасные части и материалы заказчика' });
  put(45, { A: '№ п/п', E: 'Наименование', AO: 'Единица измерения', BC: 'Количество', BP: 'Состояние' });
  const partHeader = put(46, { A: 1, E: 2, AO: 3, BC: 4, BP: 5 });
  d.parts.forEach((item, i) => {
    const row = rows[partHeader + i];
    const count = hundredths(item.count);
    row.cells = { A: i + 1, E: item.name, AO: item.unit, BC: count === null ? item.count : count / 100, BP: item.condition };
  });
  put(51, { A: 'Стоимость заказа, руб.', BQ: 'Заказ оформил' });
  put(52, { A: 'Работ', L: 'Запчастей', W: 'Всего', AH: 'Ставка НДС, %', AS: 'Сумма НДС', BD: 'Стоимость с НДС' });
  put(53, { CB: d.preparedBy.trim() });
  put(54, { BQ: '(подпись)', CB: '(инициалы, фамилия)' });
  const total = slots.indexOf(55) + 1;
  put(55, {
    ...bill && {
      A: { formula: 'BR' + workTotal, value: rubles(bill.workKopeks) },
      L: { formula: 'BR' + supplyTotal, value: rubles(bill.supplyKopeks) },
      W: { formula: 'IF(COUNT(A' + total + ',L' + total + ')=2,ROUND(A' + total + '+L' + total + ',2),"Уточнить")', value: rubles(bill.total) },
      BD: { formula: 'W' + total, value: rubles(bill.total) },
    },
    AH: 'Без НДС', AS: '─',
    BQ: d.inspected ? workOrderNotes.control : '',
  });
  // The original has a separate currency label. For fractional totals keep
  // the full amount and kopeks together. Detect subsequent edits in Excel.
  const whole = bill && bill.total % 100 === 0;
  const words = !bill ? '' : whole ? amountInWords(bill.total).split(' белорусск')[0] : amountInWords(bill.total);
  put(59, {
    A: !bill ? '' : { formula: 'IF(ISNUMBER(BD' + total + '),IF(ROUND(BD' + total + '*100,0)=' + bill.total +
      ',"' + words + '","Сумма изменилась. Уточните сумму прописью."),"Проверьте цены и количество.")', value: words },
    BK: whole ? 'руб.' : '',
  });
  put(60, { A: '(общая стоимость прописью)', BQ: '(отметка исполнителя)' });
  put(62, { A: workOrderNotes.agreement, BF: workOrderNotes.parts });
  put(63, { A: 'автомобиль получил' });
  put(64, { U: '(подпись заказчика)', BF: '(подпись заказчика)' });
  put(66, dateValues(d.endDate));
  for (const row of rows) fitContent(row);
  if (rows.some(row => row.height > 405)) throw new DocumentIssue('Сократите длинную строку в заказе-наряде, чтобы текст поместился в ячейке.');

  // When the list grows, keep section labels with the next row and the
  // signature block together. Do not shrink the entire form onto one page.
  const breaks: number[] = [];
  let used = 0;
  for (const row of rows) {
    const groupEnd = ({ 34: 39, 43: 47, 50: 66 } as Record<number, number>)[row.slot] ?? row.slot;
    const block = groupEnd === row.slot ? row.height :
      rows.slice(row.number - 1, slots.indexOf(groupEnd) + 1).reduce((sum, r) => sum + r.height, 0);
    if (used && used + block > 839) {
      breaks.push(row.number - 1);
      used = 0;
    }
    used += row.height;
  }
  return { rows, breaks };
}
