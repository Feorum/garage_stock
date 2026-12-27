import { actPrice } from '../act-amounts.js';
import { hundredths } from '../pay-model';
import { readRpc } from '../workspace-rpc';
import type { Client } from '../workspace-types';
import { baseTemplate, templateFields, type ContractTemplate, type Revision } from './document-text';
import { DocumentIssue, initialDraft, type Draft, type WorkInput } from './model';
import type { DocumentKind, DocumentOrder } from './order';
import {
  invalidText, privateDocumentText, workshopBankField, workshopKeys, type ClientProfile, type Customer, type Directory, type Workshop,
} from './profiles';

export interface Context {
  order: DocumentOrder;
  customer: Customer;
  workshop: NonNullable<Directory['workshop']>;
  kind: DocumentKind;
}

export type Values = {
  draft: Draft;
  customer: ClientProfile;
  workshop: Workshop;
  template: Revision;
};
const fields = {
  contract: ['number', 'date', 'endDate'],
  invoice: ['number', 'date', 'vehicle', 'plate'],
  workOrder: ['number', 'date', 'endDate', 'plate', 'brand', 'model', 'vin', 'year', 'mileage', 'carOwner', 'preparedBy'],
} as const;
export function customerKeys(kind: DocumentKind, type: ClientProfile['kind']): Exclude<keyof ClientProfile, 'kind'>[] {
  if (kind === 'invoice') return ['name'];
  if (kind === 'workOrder') return ['name', 'address'];
  return type === 'person' ? ['name', 'address', 'signature']
    : ['name', 'unp', 'address', 'postal', 'representative', 'basis', 'signature'];
}
export function shopKeys(kind: DocumentKind): (keyof Workshop)[] {
  if (kind === 'workOrder') return ['name', 'site', 'taxId'];
  if (kind === 'invoice') return ['name', 'address', 'taxId', 'account', 'bic', 'bank', 'bankAddress', 'phone', 'email'];
  return workshopKeys.filter(key => key !== 'site');
}

function checked(text: string, limit = 400, bank = false) {
  if (typeof text !== 'string' || invalidText.test(text) || text.length > limit) {
    throw new DocumentIssue('Проверьте длину и символы в полях черновика.');
  }
  if (privateDocumentText(text, bank)) {
    throw new DocumentIssue('Уберите паспортные и банковские данные клиента из сохраняемых полей.');
  }
  return text;
}

function changes<T extends object>(original: T, current: T, keys: (keyof T)[], workshop = false) {
  const values: Record<string, string> = {};
  for (const key of keys) {
    if (original[key] === current[key]) continue;
    const bank = workshop && workshopBankField(String(key));
    values[String(key)] = checked(String(current[key]).trim(), 400, bank);
  }
  return values;
}

function priced(row: WorkInput) {
  const kopeks = hundredths(row.price);
  if (row.price.trim() && kopeks === null) throw new DocumentIssue('Исправьте цену или оставьте поле пустым.');
  return { name: checked(row.name, 24000), count: checked(row.count, 13), kopeks };
}

// Positive selection at every level. The one-use controls, confirmations,
// inspection, source notes and payout objects are never inputs to an RPC.
export function draftPayload(ctx: Context, values: Values, source: string) {
  const { kind, customer, workshop } = ctx;
  const d = values.draft;
  const text: Record<string, string> = {};
  for (const key of fields[kind]) text[key] = checked(d[key]);
  const xlsx = kind === 'workOrder';
  return {
    source, clientVersion: customer.version, shopVersion: workshop.version,
    templateVersion: kind === 'contract' ? values.template.version : 0,
    fields: text,
    customer: changes(customer.profile, values.customer, customerKeys(kind, customer.profile.kind)),
    shop: changes(workshop.details, values.workshop, shopKeys(kind), true),
    includePlanned: kind === 'invoice' && d.includePlanned,
    combineInvoice: kind === 'invoice' && d.combineInvoice,
    works: kind === 'contract' ? [] : d.works.map(priced),
    supplies: xlsx ? d.supplies.map(row => ({ ...priced(row), unit: checked(row.unit, 30) })) : [],
    parts: xlsx ? d.parts.map(row => ({
      name: checked(row.name, 240), unit: checked(row.unit, 30), count: checked(row.count, 13), condition: checked(row.condition, 240),
    })) : [],
  };
}

export type Payload = ReturnType<typeof draftPayload>;
export type SavedEditor = {
  version: number; source: string; payload: Payload | null; latest: Revision | null; pinned: Revision | null;
};
export function latestTemplate(ctx: Context, saved: SavedEditor): Revision {
  return saved.latest ?? { version: 0, body: baseTemplate(ctx.customer.profile.kind) };
}

function unprice(row: Payload['works'][number]): WorkInput {
  return { name: row.name, count: row.count, price: row.kopeks === null ? '' : actPrice(row.kopeks) };
}
export function restore(ctx: Context, saved: SavedEditor): Values {
  const p = saved.payload;
  const draft = initialDraft(ctx.order, ctx.kind);
  const original = { version: 0, body: baseTemplate(ctx.customer.profile.kind) };
  const template = !p ? latestTemplate(ctx, saved) : p.templateVersion ? saved.pinned : original;
  if (!template || (p && template.version !== p.templateVersion)) throw new Error('Missing template revision');
  if (p) {
    for (const key of fields[ctx.kind]) draft[key] = p.fields[key];
    draft.includePlanned = p.includePlanned;
    draft.combineInvoice = p.combineInvoice;
    draft.works = p.works.map(unprice);
    draft.supplies = p.supplies.map(row => ({ ...unprice(row), unit: row.unit }));
    draft.parts = p.parts;
  }
  return { draft, template, customer: { ...ctx.customer.profile, ...p?.customer }, workshop: { ...ctx.workshop.details, ...p?.shop } };
}

// Refresh unchanged fields from the new source, retaining only this
// document's edits. Never carry ephemeral consent into a different version.
export function refreshValues(before: Context, next: Context, current: Values, saved: SavedEditor): Values {
  function overlay<T extends object>(old: T, updated: T, edited: T) {
    const result = { ...updated };
    for (const key of Object.keys(old) as (keyof T)[]) {
      if (old[key] !== edited[key]) result[key] = edited[key];
    }
    return result;
  }
  const draft = { ...current.draft, confirmed: false, reviewed: undefined, inspected: false };
  for (const key of ['brand', 'model', 'vin', 'vehicle'] as const) {
    if (draft[key] === before.order[key]) draft[key] = next.order[key];
  }
  if (next.order.closed) draft.includePlanned = false;
  return {
    draft,
    customer: overlay(before.customer.profile, next.customer.profile, current.customer),
    workshop: overlay(before.workshop.details, next.workshop.details, current.workshop),
    template: current.template.version === saved.payload?.templateVersion ? current.template : latestTemplate(next, saved),
  };
}

function scope(ctx: Context) {
  return { p_order_id: ctx.order.id, p_custom: ctx.order.custom, p_id: ctx.customer.id, p_kind: ctx.kind };
}
export async function readEditor(client: Client, ctx: Context) {
  const saved = await readRpc<SavedEditor>(client, 'garage_document_editor', scope(ctx));
  if (!/^[a-f0-9]{64}$/.test(saved?.source) || !Number.isSafeInteger(saved?.version) || saved.version < 0 || (saved.version === 0) !== (saved.payload === null)) {
    throw new Error('Invalid editor revision');
  }
  return saved;
}
export async function saveDraft(client: Client, ctx: Context, values: Values, source: string, expected: number) {
  const payload = draftPayload(ctx, values, source);
  const version = await readRpc<number>(client, 'garage_save_document_draft', {
    ...scope(ctx), p_expected_version: expected, p_payload: payload,
  });
  if (version !== expected + 1) throw new Error('Unconfirmed draft');
  return { version, payload };
}

export async function saveTemplate(client: Client, kind: ClientProfile['kind'], current: number, draft: ContractTemplate) {
  const body = templateFields(draft, kind);
  const version = await readRpc<number>(client, 'garage_save_document_template', {
    p_kind: kind, p_expected_version: current, p_payload: body,
  });
  if (version !== current + 1) throw new Error('Unconfirmed template');
  return { version, body };
}
