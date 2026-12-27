import { readRpc } from '../workspace-rpc';
import type { Client } from '../workspace-types';

export const workshopLabels = {
  name: 'Краткое название', fullName: 'Полное название', city: 'Город заключения договора',
  address: 'Юридический адрес', site: 'Адрес мастерской', taxId: 'УНП мастерской',
  account: 'Расчётный счёт', bic: 'БИК', bank: 'Название банка', bankAddress: 'Адрес банка',
  phone: 'Телефон', email: 'Электронная почта', title: 'Должность в родительном падеже',
  representative: 'ФИО в родительном падеже', basis: 'На основании чего действует',
  signature: 'Инициалы и фамилия для подписи',
};
export type Workshop = Record<keyof typeof workshopLabels, string>;
export type ClientProfile = {
  kind: 'person' | 'company';
  name: string;
  address: string;
  signature: string;
  unp: string;
  postal: string;
  representative: string;
  basis: string;
};
export interface Customer { id: string; version: number; profile: ClientProfile }
export interface Directory {
  workshop: { version: number; details: Workshop } | null;
  clients: Customer[];
}

// Intentionally separate from both persistent shapes. Never spread a document
// or a form into an RPC, even if a future version adds more input controls.
export type Once = { passport: string; personalId: string; bankLines: string };
export const workshopKeys = Object.keys(workshopLabels) as (keyof Workshop)[];
export const emptyWorkshop = Object.fromEntries(workshopKeys.map(key => [key, ''])) as Workshop;
export const blankProfile: ClientProfile = {
  kind: 'person', name: '', address: '', signature: '', unp: '', postal: '', representative: '', basis: '',
};
export const invalidText = /[\u0000-\u0008\u000b-\u001f\ud800-\udfff\ufffe\uffff]/u;

export function profileFields(value: ClientProfile): ClientProfile {
  const company = value.kind === 'company';
  return {
    kind: value.kind, name: value.name.trim(), address: value.address.trim(), signature: value.signature.trim(),
    unp: company ? value.unp.trim() : '', postal: company ? value.postal.trim() : '',
    representative: company ? value.representative.trim() : '', basis: company ? value.basis.trim() : '',
  };
}

export function workshopFields(value: unknown): Workshop {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== workshopKeys.length) throw new Error();
  const result = { ...emptyWorkshop };
  for (const key of workshopKeys) {
    const field = (value as Workshop)[key];
    if (typeof field !== 'string' || field.length > 400 || /[\r\n\t]/.test(field) || invalidText.test(field)) throw new Error();
    if (privateDocumentText(field, workshopBankField(key))) throw { code: 'PRIVATE_INPUT' };
    result[key] = field.trim();
  }
  return result;
}

export async function readDirectory(client: Client) {
  const data = await readRpc<Directory>(client, 'garage_document_directory');
  if (!Array.isArray(data?.clients) || data.workshop === undefined) throw new Error();
  return data;
}

// Catch common accidental pastes locally, before issuing any network request.
// A bank name alone can be a legitimate organization name.
export function privateClientText(profile: ClientProfile) {
  return Object.entries(profile).some(([key, text]) => {
    if (key === 'kind' || key === 'unp') return false;
    return privateDocumentText(text);
  });
}

export function workshopBankField(key: string) {
  return ['account', 'bic', 'bank', 'bankAddress'].includes(key);
}

export function privateDocumentText(text: string, workshopBank = false) {
  const compact = text.replace(/[\s-]/gu, '');
  return /паспорт|личный\s+номер|идентификационный\s+номер|инд\.\s*номер/iu.test(text)
    || /\d{7}[А-ЯA-Z]\d{3}[А-ЯA-Z]{2}\d/iu.test(compact)
    || /(?:^|[^\p{L}\p{N}])[А-ЯA-Z]{2}[ -]?\d{7}(?!\d)/iu.test(text)
    || (!workshopBank && (/р\s*\/\s*с|расч[её]тный\s+сч[её]т|(?:^|[^\p{L}\p{N}_])(?:swift|iban|бик)(?:[^\p{L}\p{N}_]|$)/iu.test(text)
      || /BY\d{2}[A-Z0-9]{24}/iu.test(compact)));
}

export function writeProfile(client: Client, customer: Customer) {
  const profile = profileFields(customer.profile);
  if (privateClientText(profile)) throw { code: 'PRIVATE_INPUT' };
  return readRpc<number>(client, 'garage_save_document_client', {
    p_id: customer.id, p_expected_version: customer.version, p_profile: profile,
  });
}

export function writeWorkshop(client: Client, version: number, workshop: Workshop) {
  return readRpc<number>(client, 'garage_save_document_workshop', {
    p_expected_version: version, p_details: workshopFields(workshop),
  });
}
