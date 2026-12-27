import { actDateLabel, actPrice } from '../act-amounts.js';
import { baseTemplate } from './contract-base-v0';
import { DocumentIssue, type Bill, type DocumentData, type Draft } from './model';
import { invalidText, privateDocumentText, type ClientProfile, type Workshop } from './profiles';

export { baseTemplate };
export interface ContractTemplate { title: string; opening: string; terms: string }
export interface Revision { version: number; body: ContractTemplate }

const pattern = /\{[^{}\n]+\}/g;
export function templateFields(value: ContractTemplate, kind: ClientProfile['kind']) {
  const defaults = baseTemplate(kind);
  const fields = { title: value.title.trim(), opening: value.opening.trim(), terms: value.terms.trim() };
  for (const key of Object.keys(defaults) as (keyof ContractTemplate)[]) {
    const text = fields[key];
    const slots = defaults[key].match(pattern)!;
    if (text.length > ({ title: 160, opening: 4000, terms: 40000 })[key] ||
        invalidText.test(text) || (key !== 'terms' && text.includes('\n'))) {
      throw new DocumentIssue('Проверьте длину текста и переносы строк в шаблоне.');
    }
    const used: string[] = text.match(pattern) ?? [];
    if (used.length !== slots.length || slots.some(slot => !used.includes(slot)) || /[{}]/.test(text.replace(pattern, ''))) {
      throw new DocumentIssue('В этом разделе оставьте по одной переменной ' + slots.join(', ') + '.');
    }
    // The supplied prepayment clause names the contractor’s account generically.
    if (privateDocumentText(text.replace(/расчетный счет Исполнителя/gi, ''))) {
      throw new DocumentIssue('Не вставляйте паспортные или банковские реквизиты в постоянный текст.');
    }
  }
  return fields;
}

export type TextPiece = { value: string; origin?: 'customer' | 'workshop' | 'document'; field?: string };
export function contractText(data: DocumentData) {
  const { profile: c, workshop: w, draft: d } = data;
  const template = data.template ?? baseTemplate(c.kind);
  let expiry = 'Укажите дату';
  try { expiry = actDateLabel(d.endDate, 'г.').replace(/^«0?(\d+)»/, '$1'); } catch { /* Incomplete draft */ }
  const slots: Record<string, TextPiece> = {
    '{Номер}': { value: d.number.trim(), origin: 'document', field: 'number' },
    '{Заказчик}': { value: c.name, origin: 'customer', field: 'name' },
    '{Представитель}': { value: c.representative, origin: 'customer', field: 'representative' },
    '{Основание клиента}': { value: c.basis, origin: 'customer', field: 'basis' },
    '{Мастерская}': { value: w.fullName, origin: 'workshop', field: 'fullName' },
    '{Должность}': { value: w.title, origin: 'workshop', field: 'title' },
    '{Подписант}': { value: w.representative, origin: 'workshop', field: 'representative' },
    '{Основание мастерской}': { value: w.basis, origin: 'workshop', field: 'basis' },
    '{Срок}': { value: expiry, origin: 'document', field: 'endDate' },
  };
  // Resolve template slots once. A party name containing braces stays literal.
  function pieces(text: string): TextPiece[] {
    return text.split(/(\{[^{}\n]+\})/).filter(Boolean).map(part => Object.hasOwn(slots, part) ? slots[part] : { value: part });
  }
  return { title: pieces(template.title), opening: pieces(template.opening),
    terms: template.terms.split('\n').map(text => ({ pieces: pieces(text), heading: /^\d+\.\s/.test(text) })) };
}

export function workshopEntries(w: Workshop): [string, string][] {
  return [
    ['workshop.name', w.name], ['', 'Юридический адрес:'], ['workshop.address', w.address],
    ['workshop.taxId', 'УНП ' + w.taxId], ['workshop.account', 'р/с ' + w.account], ['workshop.bic', 'БИК ' + w.bic],
    ['workshop.bank', [w.bank, w.bankAddress].filter(Boolean).join(/^\d{6},/.test(w.bankAddress) ? '' : ', ')],
    ['workshop.phone', w.phone && 'тел: ' + w.phone], ['workshop.email', w.email && 'е-mail: ' + w.email],
  ];
}

export function customerEntries({ profile: c, once }: DocumentData): [string, string][] {
  return c.kind === 'company' ? [
    ['customer.name', c.name], ['customer.unp', 'УНП ' + c.unp], ['customer.address', 'Юрид. адрес ' + c.address],
    ['customer.postal', c.postal && 'Почтовый адрес: ' + c.postal],
    ...once.bankLines.trim().split(/\r?\n/).map((text): [string, string] => ['once.bankLines', text.trim()]),
  ] : [
    ['customer.name', c.name], ['once.passport', 'Паспорт: ' + once.passport.trim()],
    ['once.personalId', 'Инд. Номер: ' + once.personalId.trim()], ['customer.address', c.address],
  ];
}

export function price(value: number) {
  return actPrice(value).replace(/\B(?=(\d{3})+,)/g, ' ') + ' BYN';
}

export function invoiceItems(d: Draft, bill?: Bill) {
  if (!bill) {
    return d.works.map(item => ({
      name: item.name, count: item.count, unit: item.price, total: '',
    }));
  }
  const items = d.combineInvoice && bill.works.length > 1 ? [{
    name: bill.works.map(row => row.name + (row.countHundredths === 100 ? '' : ' × ' + row.countHundredths / 100)).join(', '),
    countHundredths: 100, priceKopeks: bill.total, kopeks: bill.total,
  }] : bill.works;
  return items.map(work => ({
    name: work.name, count: work.countHundredths === 100 ? '' : String(work.countHundredths / 100),
    unit: price(work.priceKopeks), total: price(work.kopeks),
  }));
}

export const workOrderNotes = {
  control: 'Контроль качества, комплектности и технического состояния автомобиля произведен',
  agreement: 'С объемом и стоимостью заказа согласен, с правилами оказания услуг СТО ознакомлен. Претензий по качеству выполненных работ не имею,',
  parts: 'Замененные за плату дефектные узлы, блоки, модули и другие детали получил/отказался получить (ненужное зачеркнуть)',
};
