import type { Client } from './workspace-types';
import type { CustomOrder } from './custom-order-model';
import type { ResultTerms } from './owner-order-results-model';
import type { Payroll } from './order-payroll-model';
import type { PayItem } from './pay-model';
import { readRpc } from './workspace-rpc';
import { fetchDetail } from './owner-journal-data';
import type { Act, Audit, ChargeDetail, Draft, Entry, HistoricData, VisitDetail } from './owner-journal-model';

export type Conflict = {
  draft: Draft;
  current: HistoricData;
  proposed: HistoricData;
  next?: Draft;
  source?: VisitDetail['result']['reference'];
  withSource?: Draft;
  terms?: { film: number | null; tint?: number | null; contractor?: string | null };
  withFilmRate?: Draft;
};

// Refresh the same record using its authorized key. A repeat preview is an
// explicit user action. No branch here applies a change or reuses an old token.
export async function compareDraft(
  client: Client,
  month: string,
  draft: Draft,
  signal: AbortSignal,
  current: HistoricData,
  proposed: HistoricData
): Promise<Conflict> {
  const { action, payload } = draft;
  const id = String(payload.id || '');
  const orderId = String(payload.order_id || '');
  const fields = payload.result as Record<string, unknown> | undefined;
  const compare: Conflict = { draft, current, proposed: proposed || fields || payload };
  const again = (changes: Record<string, unknown> = {}) => {
    compare.next = { action, payload: { ...payload, ...changes } };
  };
  if (action.startsWith('expense_') && id) {
    const { expense } = await fetchDetail<ChargeDetail>(client, month, 'expense', signal, id);
    compare.current = expense;
    if (!expense.voided_at) again({ expected_version: expense.version });
  } else if (action === 'act_mark' || action === 'bank_add' || action === 'bank_replace') {
    const { acts } = await fetchDetail<{ acts: Act[] }>(client, month, 'acts', signal);
    if (action === 'act_mark') {
      const act = acts.find(item => item.order_id === orderId);
      compare.current = act || null;
      if (act && !act.receipt_id) again({ expected_version: act.version });
    } else {
      const original = payload.lines as { order_id: string; amount_kopeks: number }[];
      const selected = acts.filter(act => original.some(item => item.order_id === act.order_id));
      compare.current = { lines: selected };
      if (
        selected.length === original.length &&
        selected.every(
          act =>
            (act.receipt_id === id ||
              (!act.receipt_id && act.status !== 'paid' && ['unknown', 'bank_byn'].includes(act.channel))) &&
            original.some(item => item.order_id === act.order_id && item.amount_kopeks === act.amount_kopeks)
        )
      ) {
        again({
          lines: selected.map(act => ({
            order_id: act.order_id,
            amount_kopeks: act.amount_kopeks,
            expected_version: act.version,
          })),
        });
      }
    }
  } else if ((action.startsWith('cash_') || action === 'bank_void') && id) {
    const scope = action === 'bank_void' ? 'bank' : 'cash';
    const { movement } = await fetchDetail<{ movement: Entry }>(client, month, scope, signal, id);
    compare.current = movement;
    if (movement.voided_at) {
      // Only offer the latest linked replacement. A cancelled operation
      // without a successor must never be recreated implicitly.
      const audit = await fetchDetail<Audit>(client, month, 'history', signal, id);
      const newest = audit.changes.find(change => change.replacement_id)?.replacement_id;
      if (newest) {
        const { movement: replacement } = await fetchDetail<{ movement: Entry }>(client, month, scope, signal, newest);
        compare.current = replacement;
        if (!replacement.voided_at && action === 'cash_replace') again({ id: newest });
      }
    } else again();
  } else if (action === 'result_save') {
    const { result } = await fetchDetail<VisitDetail>(client, month, 'visit', signal, orderId, !!payload.custom);
    compare.current = result.saved || result.reference;
    const updated: Draft['payload'] = {
      ...payload,
      expected_version: result.saved?.version || 0,
      source_token: result.source_token,
    };
    const newTint = !!fields?.tint_assigned && !result.saved?.tint_assigned;
    if (payload.expected_terms_version != null || newTint) {
      const terms = await readRpc<ResultTerms>(client, 'garage_order_result_terms', {}, signal);
      if (terms.version !== payload.expected_terms_version) {
        const film = payload.custom ? terms.custom_film_kopeks : terms.geely_film_kopeks;
        compare.terms = { film, ...(newTint ? { tint: terms.tint_kopeks, contractor: terms.tint_payee } : {}) };
        if (newTint && (terms.tint_kopeks == null || !terms.tint_payee)) return compare;
        updated.expected_terms_version = terms.version;
        if (film != null && film !== fields?.consumables_kopeks) {
          compare.withFilmRate = { action, payload: { ...updated, result: { ...fields, consumables_kopeks: film } } };
        }
      }
    }
    compare.next = { action, payload: updated };
    if (result.source_token !== payload.source_token) {
      compare.source = result.reference;
      const source = { ...fields };
      const { revenue_kopeks, film_kopeks, labor_kopeks, separate_custom_amounts } = result.reference;
      // Copy only known values. A separate contractor or stand-alone custom
      // payment cannot be merged into the labor amount by inference.
      if (revenue_kopeks != null) source.revenue_kopeks = revenue_kopeks;
      if (film_kopeks != null) source.consumables_kopeks = film_kopeks;
      if (labor_kopeks != null && !separate_custom_amounts && !source.tint_assigned) source.labor_kopeks = labor_kopeks;
      if (Object.keys(source).some(key => source[key] !== fields?.[key])) {
        compare.withSource = { action, payload: { ...updated, result: source } };
      }
    }
  } else if (action === 'film_save') {
    const film = await readRpc<{ version: number; price_token: string; mode: string; amount_kopeks: number | null }>(
      client,
      'garage_order_film',
      { p_order_id: orderId },
      signal
    );
    compare.current = film;
    if (film.price_token === payload.price_token) again({ expected_version: film.version });
  } else if (action === 'payroll_save') {
    const payroll = await readRpc<Payroll>(client, 'garage_order_payroll', { p_order_id: orderId }, signal);
    const worker = payroll.people.find(p => p.mechanic_id === payload.mechanic_id);
    compare.current = worker ? { payee: worker.name, amount_kopeks: worker.kopeks } : null;
    if (worker && payroll.closed) again({ expected_token: payroll.token });
  } else if (action === 'custom_pay') {
    const visit = await readRpc<CustomOrder>(client, 'garage_custom_orders', { p_order_id: orderId }, signal);
    const person =
      payload.field === 'works'
        ? visit.works?.find(w => w.id === payload.work_id)?.payments.find(p => p.mechanic_id === payload.mechanic_id)
        : (payload.field === 'payments' ? visit.payments : visit.allocations)[Number(payload.line)];
    compare.current = person ? { payee: person.name, amount_kopeks: person.kopeks } : null;
    // A numeric position in a free-text list is no longer a verified identity.
    if (person && payload.field === 'works') again({ expected_version: visit.version });
  } else if (action === 'legacy_pay') {
    const tasks = await readRpc<PayItem[]>(client, 'garage_pay_worklist', {}, signal);
    const task = tasks.find(t => t.task_id === payload.task_id && t.order_id === orderId);
    compare.current = task ? { work_name: task.work_name, shares: task.shares } : null;
    if (task) again({ expected_version: task.version });
  } else again();
  return compare;
}
