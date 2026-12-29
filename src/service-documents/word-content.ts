import { actDateLabel, amountInWords } from '../act-amounts.js';
import {
  baseTemplate, contractText, customerEntries, invoiceItems, price, workshopEntries, type TextPiece,
} from './document-text';
import { includedCustomerCharge, type Bill, type DocumentData } from './model';
import type { PrintedField } from './paper-layout';

// Both the page preview and the DOCX consume these same paragraphs. A slot is
// the zero-based paragraph in the blank form, counting table cells in order.
export interface Paragraph {
  slot: number;
  runs: { text: string; format?: number }[];
  list?: string;
  fields?: PrintedField[];
}

const p = (slot: number, text = ''): Paragraph => ({ slot, runs: [{ text }] });
const substitutions = (parts: TextPiece[]) => parts.flatMap(part => part.origin ?
  [{ field: part.origin + '.' + part.field, value: part.value }] : []);
const plain = (pieces: TextPiece[]) => pieces.map(part => part.value).join('');
export const paragraphText = (paragraph: Paragraph) => paragraph.runs.map(run => run.text).join('');
const lists = new Map([[5, '1.'], [6, '1.1.'], [9, '2.'], [10, '2.1.'], [11, '2.2.'], [12, '2.3.']]);

export function contractContent(data: DocumentData) {
  const { profile: c, draft: d, workshop: w } = data;
  const company = c.kind === 'company';
  const base = baseTemplate(c.kind);
  const template = data.template ?? base;
  const text = contractText(data);
  const title = p(0, plain(text.title));
  if (company && template.title === base.title && /^\d\d\//.test(d.number.trim())) {
    // The second digit in the organisation form is regular weight.
    const value = paragraphText(title);
    title.runs = [{ text: value.slice(0, 11) }, { text: value[11], format: 2 }, { text: value.slice(12) }];
  }
  let date = '________';
  try { date = actDateLabel(d.date, 'г.'); } catch { /* An incomplete preview is allowed. */ }
  const place = p(2, w.city + '\t'.repeat(7) + ' '.repeat(company ? 52 : 51) + date + '  ');
  const opening = p(4, plain(text.opening));
  opening.fields = substitutions(text.opening);
  if (template.opening === base.opening) {
    const split = text.opening.findIndex(piece => piece.origin === 'workshop');
    const client = plain(text.opening.slice(1, split)).slice(1);
    opening.runs = [
      { text: c.name }, { text: ',', format: 4 },
      { text: company ? client.replace(/, и $/, ' ') : client },
      { text: (company ? '. и  ' : '') + plain(text.opening.slice(split)), format: 2 },
    ];
  }
  const original = base.terms.split('\n');
  const current = template.terms.split('\n');
  // Keep the original numbered paragraphs even if an owner adds free text
  // elsewhere. If the sequence itself changes, honour the literal numbers.
  const outline = [...lists].map(([slot, prefix]) => ({
    slot, indices: current.flatMap((line, i) => line.startsWith(prefix + '    ') ? [i] : []),
  }));
  const nativeLists = outline.every(({ indices }, i) => indices.length === 1 &&
    (!i || indices[0] > outline[i - 1].indices[0]));
  const terms = text.terms.map(({ pieces }, i) => {
    const listSlot = nativeLists && outline.find(item => item.indices[0] === i)?.slot;
    const match = original.indexOf(current[i]);
    const single = match >= 0 && !lists.has(match + 5) ? match + 5 : undefined;
    let value = plain(pieces);
    const slot = listSlot || single || (/^[4-7]\.\s*[А-ЯЁ]/.test(value) ? 21 : 8);
    const list = lists.get(slot);
    if (list) value = value.slice(list.length + 4);
    // Keep the stock form's punctuation and line endings out of stored drafts.
    if (match >= 0) {
      if (slot === 24 || slot === 26) value = value.replace('. ', '.');
      if (slot === 27) {
        const [prefix, expiry, suffix] = pieces;
        const end = p(slot);
        const printedDate = company ? expiry.value.replace(/\.$/, '') : expiry.value;
        end.fields = [{ field: 'document.endDate', value: printedDate }];
        end.runs = [
          { text: prefix.value + expiry.value.replace(/\.$/, '') + (company ? ' ' : '') },
          { text: company ? suffix.value.trimStart().replace(/\.$/, '') : '.', format: 3 },
          { text: ' '.repeat(39) },
        ];
        return end;
      }
      if ([6, 12, 28].includes(slot)) value += ' ';
    }
    return { ...p(slot, value), list, fields: substitutions(pieces) };
  });
  const supplier = [p(31, 'ИСПОЛНИТЕЛЬ'), p(32), ...workshopEntries(w).map(([, line], i) => p(33 + i, line))];
  const customer = [p(42, 'ЗАКАЗЧИК'), p(43), ...customerEntries(data).map(([, line], i) => p(Math.min(44 + i, 55), line))];
  if (company) customer.push(p(56));
  const end = company ? 57 : 48;
  const signatures = p(end + 1);
  signatures.runs = [
    { text: '\t______________________ / ' + w.signature + '/ \t' + ' '.repeat(23) + '\t     _________________________ /' },
    { text: ' ', format: 1 }, { text: c.signature + '/', format: 3 },
  ];
  const seals = p(end + 2);
  seals.runs = [{ text: '\t\t' }, { text: 'м.п.' + '\t'.repeat(8) + (company ? 'м.п.' : ''), format: 5 }];
  return {
    before: [title, p(1), place, p(3), opening, ...terms],
    rows: [[supplier, customer]], after: [p(end), signatures, seals],
  };
}

export function invoiceContent(data: DocumentData, bill?: Bill) {
  const { draft: d, profile, workshop: w } = data;
  const supplier = workshopEntries(w).map(([, value]) => value);
  // The issuer's narrow right-aligned block has two dedicated address lines.
  const split = w.address.lastIndexOf(', ') + 2;
  supplier.splice(2, 1, ...(split > 1 ? [w.address.slice(0, split), w.address.slice(split)] : [w.address, '']));
  const bank = /^(\d{6},)(.*)$/.exec(w.bankAddress);
  supplier.splice(7, 1, ...(bank ? [w.bank + bank[1], bank[2]] : [w.bank, w.bankAddress]));
  const title = p(13);
  title.runs = [{ text: 'Счет № ' }, ...d.number.trim().split(/(\/)/).map(text => ({ text, format: text === '/' ? 10 : 15 }))];
  const customer = p(14);
  customer.runs = [
    { text: profile.name }, { text: '\t'.repeat(9), format: 16 },
    { text: 'Дата', format: 10 }, { text: ': ' + d.date.split('-').reverse().join('.'), format: 16 },
  ];
  const header = ['№', 'Описание', 'Кол-во', 'НДС', 'Цена', 'Сумма'].map((value, i) => [p(16 + i, value)]);
  const rows = invoiceItems(d, bill).map(({ name, count, unit, total }, index) => {
    const contents = p(23);
    const vehicle = d.vehicle.trim() + (d.plate.trim() ? ' гос. номер: ' + d.plate.trim() : '');
    const label = ' на автомобиле ';
    contents.fields = [
      ...(d.combineInvoice ? d.works.map((work, i) => ({ field: 'works.' + i + '.name', value: work.name }))
        : [{ field: 'works.' + index + '.name', value: name }]),
      { field: 'document.vehicle', value: d.vehicle }, { field: 'document.plate', value: d.plate },
    ];
    contents.runs = [
      { text: name }, { text: label, format: 12 }, { text: vehicle },
    ];
    return [[p(22, (index + 1) + '.')], [contents, p(24)], [p(25, count)], [p(26, '0')], [p(27, unit)], [p(28, total), p(29), p(30)]];
  });
  const amount = p(34);
  const words = bill ? amountInWords(bill.total) : '';
  const currency = words.indexOf(' белорусск') + 1;
  const charge = includedCustomerCharge(data, bill);
  amount.runs = [
    { text: 'Сумма:  ' }, { text: words.slice(0, currency), format: 13 }, { text: bill ? words.slice(currency) + ' без НДС.' : '' },
    ...(charge ? [{ text: ' В стоимость работ включена надбавка ' + price(charge) + '.' }] : []),
  ];
  const signature = w.name.replace(/"([^"]+)"/g, '“$1”');
  return {
    before: [...supplier.map((value, i) => p(i, value)), p(11), p(12), title, customer, p(15)],
    rows: [header, ...rows],
    after: [p(31), p(32, 'ИТОГО: ' + (bill ? price(bill.total) : '')), p(33),
      amount, p(35), p(36), p(37), p(38),
      p(39, 'Испольнитель:  ' + '\t'.repeat(9) + signature + '\t'.repeat(8))],
  };
}
