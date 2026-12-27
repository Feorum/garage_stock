import { calculate, type DocumentData } from './model';
import { officeFile, officeRel, xml } from './ooxml';
import { column, sheetContent, type Cell, type SheetRow } from './sheet-content';
import { cellFormats, columnBands, referenceRows, sheetStyles, sheetTheme } from './sheet-format';

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const start = '<worksheet xmlns="' + ns + '" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac">';
const columns = columnBands.map(([min, max, width, hidden, custom]) =>
  '<col min="' + min + '" max="' + max + '" width="' + width + '" style="1"' + (hidden ? ' hidden="1"' : '') +
  (custom ? ' customWidth="1"' : '') + '/>').join('');

function cellValue(value: Cell) {
  if (typeof value === 'string') {
    // Excel interprets literal _xNNNN_ escapes even in inline text. No user
    // input is ever parsed as a spreadsheet formula.
    const text = value.replace(/_(?=x[\da-f]{4}_)/gi, '_x005F_');
    return value ? ' t="inlineStr"><is><t xml:space="preserve">' + xml(text) + '</t></is></c>' : '/>';
  }
  if (typeof value === 'number') return '><v>' + value + '</v></c>';
  return (typeof value.value === 'string' ? ' t="str"' : '') + '><f>' + xml(value.formula) + '</f><v>' +
    xml(String(value.value)) + '</v></c>';
}

// Clone an original cell format only for an overflowing field. Preserve
// its font, border and number format. The untouched form has exactly 90 XFs.
function cellFormat(styles: string[], id: number, overflow?: 'shrink' | 'wrap') {
  if (!overflow) return id;
  const alignment = overflow === 'shrink' ? 'shrinkToFit' : 'wrapText';
  const base = cellFormats[id].replace(' applyAlignment="1"', '').replace('<xf ', '<xf applyAlignment="1" ');
  const style = base.replace(/<alignment [^>]+\/>/,
    '<alignment horizontal="center" vertical="center" ' + alignment + '="1"/>');
  const existing = styles.indexOf(style);
  return existing >= 0 ? existing : styles.push(style) - 1;
}

function sheetRow(row: SheetRow, styles: string[]) {
  const format = referenceRows[row.slot];
  if (!format) return ''; // The form leaves rows 7, 9 and 50 at the sheet default.
  const [, style, bands] = format;
  const cells: string[] = [];
  for (const [first, last, id] of bands) {
    for (let i = first; i <= last; ++i) {
      const col = column(i);
      const value = row.cells[col] ?? '';
      const ref = cellFormat(styles, id, row.overflow[col]);
      cells.push('<c r="' + col + row.number + '" s="' + ref + '"' + cellValue(value));
    }
  }
  return '<row r="' + row.number + '" ht="' + row.height + '" customHeight="1" spans="1:100"' +
    (style ? ' s="' + style + '" customFormat="1"' : '') + '>' + cells.join('') + '</row>';
}

export function workOrder(data: DocumentData) {
  const { rows, breaks } = sheetContent(data, calculate(data.draft));
  const last = rows.length;
  const formats = cellFormats.slice();
  const dataRows = rows.map(row => sheetRow(row, formats)).join('');
  const parts = sheetStyles.slice();
  parts[4] = '<cellXfs count="' + formats.length + '">' + formats.join('') + '</cellXfs>';
  const styles = '<styleSheet xmlns="' + ns + '">' + parts.join('') + '</styleSheet>';
  const merges = rows.flatMap(row => row.merges.map(({ left, right, down }) =>
    '<mergeCell ref="' + left + row.number + ':' + right + (row.number + down) + '"/>'));
  const pageBreaks = breaks.length ? '<rowBreaks count="' + breaks.length + '" manualBreakCount="' + breaks.length + '">' +
    breaks.map(row => '<brk id="' + row + '" max="16383" man="1"/>').join('') + '</rowBreaks>' : '';
  const sheet = start + '<sheetPr codeName="Лист1"/><dimension ref="A1:CV' + last + '"/>' +
    '<sheetViews><sheetView tabSelected="1" view="pageBreakPreview" zoomScaleNormal="100" zoomScaleSheetLayoutView="100" workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultColWidth="1" defaultRowHeight="11.25" customHeight="1" x14ac:dyDescent="0.25"/>' +
    '<cols>' + columns + '</cols><sheetData>' + dataRows + '</sheetData>' +
    '<mergeCells count="' + merges.length + '">' + merges.join('') + '</mergeCells><phoneticPr fontId="0" type="noConversion"/>' +
    '<pageMargins left="0.23622047244094491" right="0.23622047244094491" top="0" bottom="0" header="0.31496062992125984" footer="0.31496062992125984"/>' +
    '<pageSetup paperSize="9" orientation="portrait" horizontalDpi="200" verticalDpi="200"/>' +
    '<headerFooter alignWithMargins="0"><oddHeader>&amp;R&amp;7Подготовлено с использованием системы "КонсультантПлюс"</oddHeader></headerFooter>' +
    pageBreaks + '</worksheet>';
  const blank = start + '<sheetPr codeName="Лист2"/><dimension ref="A1"/><sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultColWidth="9" defaultRowHeight="13.2" x14ac:dyDescent="0.25"/><sheetData/>' +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    '<pageSetup paperSize="9" orientation="portrait"/></worksheet>';
  const book = '<workbook xmlns="' + ns + '" xmlns:r="' + officeRel + '">' +
    '<sheets><sheet name="стр. 1" sheetId="1" r:id="rId2"/><sheet name="Лист1" sheetId="2" r:id="rId3"/></sheets>' +
    '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">\'стр. 1\'!$A$1:$CY$' + last +
    '</definedName></definedNames><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>';
  return officeFile('xl', book, [
    { type: 'styles', path: 'styles.xml', body: styles },
    { type: 'worksheet', path: 'worksheets/sheet1.xml', body: sheet },
    { type: 'worksheet', path: 'worksheets/sheet2.xml', body: blank },
    { type: 'theme', path: 'theme/theme1.xml', body: sheetTheme },
  ]);
}
