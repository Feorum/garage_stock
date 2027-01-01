import { actDateLabel } from '../act-amounts.js';
import { hundredths, money } from '../pay-model';
import { workshopDay } from '../workspace-types';
import { customerQuote, orderPrice, type DocumentKind, type DocumentOrder } from './order';
import type { ClientProfile, Once, Workshop } from './profiles';
import type { ContractTemplate } from './document-text';

export interface WorkInput { name: string; count: string; price: string }
export interface SupplyInput extends WorkInput { unit: string }
export interface CustomerPart { name: string; unit: string; count: string; condition: string }
export interface Draft {
  kind: DocumentKind;
  date: string;
  number: string;
  endDate: string;
  vehicle: string;
  plate: string;
  vin: string;
  brand: string;
  model: string;
  year: string;
  mileage: string;
  carOwner: string;
  preparedBy: string;
  inspected: boolean;
  combineInvoice: boolean;
  includePlanned: boolean;
  reviewed?: string;
  works: WorkInput[];
  supplies: SupplyInput[];
  parts: CustomerPart[];
  confirmed: boolean;
}
export interface Line {
  name: string; countHundredths: number; priceKopeks: number; kopeks: number;
}
export interface Bill {
  works: Line[];
  supplies: (Line & { unit: string })[];
  workKopeks: number;
  supplyKopeks: number;
  total: number;
}

export function defaultNumber(iso: string) {
  return iso.slice(8) + '/' + iso.slice(5, 7) + '/' + iso.slice(2, 4);
}

export function initialDraft(order: DocumentOrder, kind: DocumentKind, today = workshopDay()): Draft {
  return {
    kind, date: today, number: kind === 'contract' ? defaultNumber(today) : '',
    endDate: kind === 'contract' ? today.slice(0, 4) + '-12-31' : today,
    vehicle: order.vehicle, brand: order.brand, model: order.model, vin: order.vin,
    plate: '', year: '', mileage: '', carOwner: '', preparedBy: '', inspected: false, combineInvoice: false, includePlanned: false,
    works: kind === 'contract' ? [] : customerQuote(order, kind).lines, supplies: [], parts: [], confirmed: false,
  };
}

export class DocumentIssue extends Error {}

function required(text: string, reason: string) {
  if (!text.trim()) throw new DocumentIssue(reason);
}

export function line(row: WorkInput, type: 'work' | 'unit' | 'material'): Line {
  const count = hundredths(row.count), price = hundredths(row.price);
  if (!count || (type !== 'material' && count % 100 !== 0)) {
    throw new DocumentIssue('Укажите положительное количество. Для работ нужны целые числа.');
  }
  if (price == null) throw new DocumentIssue('Укажите все цены в BYN с точностью до копейки. Для подарка введите 0.');
  // The work order lists an element count and the cost of the entire job.
  // An invoice and workshop materials instead list a price per unit.
  const kopeks = type === 'work' ? price : Number((BigInt(price) * BigInt(count) + 50n) / 100n);
  return { name: row.name.trim(), countHundredths: count, priceKopeks: price, kopeks };
}

export function calculate(draft: Draft): Bill {
  if (!draft.works.length) throw new DocumentIssue('Нет работ для этого документа.');
  const works = draft.works.map(item => line(item, draft.kind === 'invoice' ? 'unit' : 'work'));
  const supplies = draft.kind === 'workOrder' ? draft.supplies.map(item => ({
    ...line(item, 'material'), unit: item.unit.trim(),
  })) : [];
  const sum = (rows: Line[]) => rows.reduce((value, row) => value + row.kopeks, 0);
  const workKopeks = sum(works), supplyKopeks = sum(supplies);
  const total = workKopeks + supplyKopeks;
  if (!Number.isSafeInteger(total) || total > 999_999_999_999) throw new DocumentIssue('Сумма превышает 9 999 999 999,99 BYN.');
  return { works, supplies, workKopeks, supplyKopeks, total };
}

// Consent belongs only to the reviewed values. No review or inspection flag
// crosses the draft storage boundary.
export function reviewKey(order: DocumentOrder, draft: Draft) {
  const { confirmed, reviewed, ...values } = draft;
  return JSON.stringify([order, values]);
}

export function reconciliation(order: DocumentOrder, draft: Draft, bill: Bill) {
  if (draft.kind === 'contract') throw new DocumentIssue('В договоре нет суммы заказа.');
  const { lines, partial, target } = customerQuote(order, draft.kind, draft.includePlanned);
  const original = orderPrice(order);
  const delta = original === null ? null : bill.total - original;
  const changed = lines.length !== draft.works.length || lines.some((row, i) =>
    row.name !== draft.works[i].name || hundredths(row.price) !== hundredths(draft.works[i].price) ||
    hundredths(row.count) !== hundredths(draft.works[i].count));
  // An unknown manual price is not the sum of list prices. Allow initial
  // pricing of blank rows, never compare a partial sum as if it were the order.
  const unverifiedChange = original === null && (lines.length !== draft.works.length || bill.supplyKopeks > 0 ||
    lines.some((row, i) => row.price !== '' && (hundredths(row.price) !== bill.works[i].priceKopeks ||
      hundredths(row.count) !== bill.works[i].countHundredths)));
  const issue = unverifiedChange ? 'Цена всего заказа неизвестна. Уточните её в заказе, чтобы сверить изменённую сумму.' : '';
  const mismatch = (delta !== null && delta !== 0) || (target !== null && target !== bill.total);
  return { required: partial || changed || target === null || bill.supplies.length > 0 || mismatch,
    issue, original, target, delta, partial, mismatch };
}

export interface DocumentData {
  draft: Draft; order: DocumentOrder; workshop: Workshop; profile: ClientProfile; once: Once;
  template?: ContractTemplate;
}

export function includedCustomerCharge({ order, draft }: DocumentData, bill?: Bill) {
  if (!bill || draft.kind === 'contract') return null;
  const { target, partial } = customerQuote(order, draft.kind, draft.includePlanned);
  if (target !== bill.workKopeks) return null;
  if (!partial) return order.customerCharge || null;
  const charge = order.jobs.filter(job => job.completed)
    .reduce<number | null>((sum, job) => sum == null || job.charge == null ? null : sum + job.charge, 0);
  return charge || null;
}

export function validateDocument({ draft, order, profile, once, workshop }: DocumentData) {
  const { kind } = draft;
  required(workshop.name, 'Укажите краткое название мастерской.');
  if (!/^[0-9A-Za-zА-Яа-я]{9}$/.test(workshop.taxId)) throw new DocumentIssue('Проверьте УНП мастерской. Нужно 9 символов.');
  if (kind === 'workOrder') required(workshop.site, 'Укажите адрес мастерской.');
  else if ([workshop.address, workshop.account, workshop.bank, workshop.bic].some(text => !text.trim())) {
    throw new DocumentIssue('Проверьте юридический адрес и банковские реквизиты мастерской.');
  }
  if (kind === 'contract' && [workshop.fullName, workshop.city, workshop.title, workshop.representative,
    workshop.basis, workshop.signature].some(text => !text.trim())) {
    throw new DocumentIssue('Уточните реквизиты мастерской и подписанта.');
  }
  required(profile.name, 'Укажите имя или название заказчика.');
  try {
    actDateLabel(draft.date, 'г.');
    if (kind !== 'invoice') actDateLabel(draft.endDate, 'г.');
  } catch { throw new DocumentIssue('Проверьте даты документа.'); }
  if (kind !== 'workOrder') required(draft.number, 'Укажите номер документа.');
  if (kind !== 'invoice') {
    required(profile.address, 'Укажите адрес заказчика.');
    if (draft.date > draft.endDate) throw new DocumentIssue('Конечная дата не может быть раньше даты документа.');
  }
  if (kind === 'contract') {
    required(profile.signature, 'Укажите фамилию и инициалы заказчика для подписи.');
    if (profile.kind === 'person') {
      required(once.passport, 'Укажите серию, номер, дату выдачи и кем выдан паспорт.');
      required(once.personalId, 'Укажите личный номер клиента.');
    } else {
      if (!/^[0-9A-Za-zА-Яа-я]{9}$/.test(profile.unp.trim()) || !profile.representative.trim() || !profile.basis.trim()) {
        throw new DocumentIssue('Заполните УНП, представителя и основание полномочий в реквизитах заказчика.');
      }
      required(once.bankLines, 'Укажите банковские реквизиты организации для этого договора.');
    }
    return;
  }
  const quote = customerQuote(order, kind, draft.includePlanned);
  if (!quote.lines.length) throw new DocumentIssue('В заказе нет подходящих работ.');
  if (kind === 'invoice') required(draft.vehicle, 'Укажите автомобиль для счёта.');
  if (kind === 'workOrder') {
    required(draft.vin, 'Укажите VIN или номер кузова.');
    required(draft.brand, 'Укажите марку автомобиля.');
    required(draft.model, 'Укажите модель автомобиля.');
    if (draft.year && !/^[1-9]\d{3}$/.test(draft.year)) throw new DocumentIssue('Укажите год выпуска четырьмя цифрами.');
    if (draft.mileage && !/^\d{1,9}$/.test(draft.mileage)) throw new DocumentIssue('Укажите пробег целым числом.');
    for (const part of draft.parts) {
      if (!part.name.trim() || !part.unit.trim() || !hundredths(part.count) || !part.condition.trim()) {
        throw new DocumentIssue('Укажите название, единицу, количество и состояние материала заказчика.');
      }
    }
  }
  const bill = calculate(draft);
  if (bill.works.some(row => !row.name) || bill.supplies.some(row => !row.name || !row.unit)) {
    throw new DocumentIssue('Заполните названия работ и материалов, укажите единицы измерения.');
  }
  const check = reconciliation(order, draft, bill);
  if (check.issue) throw new DocumentIssue(check.issue);
  if (check.required && (!draft.confirmed || draft.reviewed !== reviewKey(order, draft))) {
    throw new DocumentIssue(check.mismatch ? 'Сверьте итог и подтвердите разницу перед скачиванием.'
      : 'Подтвердите проверку состава работ и итоговой суммы.');
  }
}
