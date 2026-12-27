import { templateFields } from './document-text';
import { calculate, type DocumentData } from './model';
import { officeFile, xml } from './ooxml';
import { contractContent, invoiceContent, type Paragraph } from './word-content';
import {
  cellFormats, companyLayout, contractFonts, contractNumbering, contractSettings,
  invoiceFonts, invoiceLayout, invoiceSettings, paragraphFormats, personLayout, runFormats,
} from './word-format';

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const part = (name: string, value: string) => '<w:' + name + ' xmlns:w="' + ns + '">' + value + '</w:' + name + '>';

function run(text: string, style: number) {
  const contents = text.split(/(\t|\r?\n)/).map(s =>
    s === '\t' ? '<w:tab/>' : s.endsWith('\n') ? '<w:br/>' :
    s && '<w:t xml:space="preserve">' + xml(s) + '</w:t>').join('');
  return '<w:r>' + runFormats[style] + contents + '</w:r>';
}

function word(layout: typeof personLayout, content: ReturnType<typeof contractContent>, isInvoice = false) {
  const paragraph = ({ slot, runs }: Paragraph) => '<w:p>' + paragraphFormats[layout.paragraphs[slot]] +
    runs.map(r => run(r.text, r.format ?? layout.runs[slot])).join('') + '</w:p>';
  const table = '<w:tbl>' + layout.table + content.rows.map((row, i) => {
    // Extra invoice lines repeat the original body row with its exact grid.
    const ref = Math.min(i, layout.rows.length - 1);
    return '<w:tr>' + layout.rows[ref] + row.map((cell, j) =>
      '<w:tc>' + cellFormats[layout.cells[ref][j]] + cell.map(paragraph).join('') + '</w:tc>').join('') + '</w:tr>';
  }).join('') + '</w:tbl>';
  const body = content.before.map(paragraph).join('') + table + content.after.map(paragraph).join('') + layout.section;
  return officeFile('word', part('document', '<w:body>' + body + '</w:body>'), [
    { type: 'styles', path: 'styles.xml', body: part('styles', layout.styles) },
    { type: 'settings', path: 'settings.xml', body: part('settings', isInvoice ? invoiceSettings : contractSettings) },
    { type: 'fontTable', path: 'fontTable.xml', body: part('fonts', isInvoice ? invoiceFonts : contractFonts) },
    ...isInvoice ? [] : [{ type: 'numbering' as const, path: 'numbering.xml', body: part('numbering', contractNumbering) }],
  ]);
}

export function contract(data: DocumentData) {
  if (data.template) templateFields(data.template, data.profile.kind);
  return word(data.profile.kind === 'company' ? companyLayout : personLayout, contractContent(data));
}

export function invoice(data: DocumentData) {
  return word(invoiceLayout, invoiceContent(data, calculate(data.draft)), true);
}
