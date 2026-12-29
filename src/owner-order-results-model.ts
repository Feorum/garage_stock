import { decimal, hundredths } from './pay-model';

export const amounts = ['revenue_kopeks', 'consumables_kopeks', 'labor_kopeks', 'rent_kopeks', 'other_kopeks'] as const;
export type Amount = typeof amounts[number];
export const termAmounts = ['tint_kopeks', 'geely_film_kopeks', 'custom_film_kopeks'] as const;
export type TermAmount = typeof termAmounts[number];
export type TermsDraft = Record<TermAmount, string> & { tint_payee: string; version: number };

type Values = Record<Amount, number | null> & { work_date: string; tint_assigned: boolean };
export type ResultDraft = Record<Amount, string> & { work_date: string; tint_assigned: boolean };
export type SavedResult = Values & {
  version: number; after_consumables_kopeks: number | null; result_kopeks: number | null;
  tint_kopeks: number | null; tint_payee: string | null; total_labor_kopeks: number | null;
};
export type ResultChoice = {
  order_id: string; custom: boolean; vehicle: string; vin?: string | null; order_date?: string; archived: boolean;
};
type Reference = {
  work_date: string | null; revenue_kopeks: number | null; issued_act: boolean; film_kopeks: number | null;
  labor_kopeks: number | null; separate_custom_amounts: boolean;
  other_kopeks?: number | null; named_contractor_kopeks?: number | null;
};
export type ResultDetail = { saved: SavedResult | null; reference: Reference };
export type ResultTerms = Record<TermAmount, number | null> & { version: number; tint_payee: string | null };
export type MonthRow = ResultChoice & SavedResult;
export type Metric = 'after_consumables_kopeks' | 'result_kopeks';

export function enterAmount(value?: number | null) {
  return value == null ? '' : decimal(value);
}

export function resultDraft({ saved, reference }: ResultDetail): ResultDraft {
  // A saved blank belongs to the report. New order suggestions apply only to the initial draft.
  const source = saved ?? reference;
  return {
    work_date: source.work_date || '',
    tint_assigned: saved?.tint_assigned ?? false,
    revenue_kopeks: enterAmount(source.revenue_kopeks),
    consumables_kopeks: enterAmount(saved?.consumables_kopeks),
    labor_kopeks: !saved && reference.separate_custom_amounts ? '' : enterAmount(source.labor_kopeks),
    rent_kopeks: enterAmount(saved?.rent_kopeks),
    other_kopeks: enterAmount(saved ? saved.other_kopeks : reference.other_kopeks),
  };
}

// A blank field means an unknown amount. A malformed field invalidates the whole submission.
function parseAmounts<Field extends string>(keys: readonly Field[], draft: Record<Field, string>) {
  const values = {} as Record<Field, number | null>;
  for (const key of keys) {
    const text = draft[key].trim();
    const kopeks = text ? hundredths(text) : null;
    if (text && kopeks === null) return null;
    values[key] = kopeks;
  }
  return values;
}

export function prepareTerms(draft: TermsDraft): { input: Omit<ResultTerms, 'version'> } | { error: string } {
  const rates = parseAmounts(termAmounts, draft);
  if (!rates) return { error: 'Проверьте суммы. Можно указать до двух знаков после запятой.' };
  const payee = draft.tint_payee.trim() || null;
  if ((payee === null) !== (rates.tint_kopeks === null)) {
    return { error: 'Для тонировки укажите исполнителя и ставку.' };
  }
  return { input: { tint_payee: payee, ...rates } };
}

export function prepareResult(
  draft: ResultDraft, saved: SavedResult | null, tintTerms: ResultTerms | null, filmTermsVersion: number | null,
): { version: number; expectedTerms: number | null; values: Values } | { error: string } {
  const parsed = parseAmounts(amounts, draft);
  if (!parsed || !draft.work_date) {
    return { error: 'Проверьте дату и суммы. В сумме можно указать до двух знаков после запятой.' };
  }
  // An existing tint assignment retains its saved rate. Only a new assignment uses the current terms.
  const tintVersion = draft.tint_assigned && !saved?.tint_assigned ? tintTerms?.version : null;
  if (tintVersion != null && filmTermsVersion != null && tintVersion !== filmTermsVersion) {
    return { error: 'Плёнка и тонировка выбраны по разным версиям ставок. Проверьте подстановки.' };
  }
  return {
    version: saved?.version ?? 0,
    expectedTerms: tintVersion ?? filmTermsVersion,
    values: { work_date: draft.work_date, tint_assigned: draft.tint_assigned, ...parsed },
  };
}

export function metricTotal(rows: MonthRow[], field: Metric) {
  let total = 0n;
  let known = 0;
  for (const row of rows) {
    const value = row[field];
    if (value == null) continue;
    total += BigInt(value);
    known++;
  }
  return { known, total };
}
