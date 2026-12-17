type Visit = { order_id: string; custom: boolean; vehicle: string };
type Payout = Visit & { paid_on: string; amount_kopeks: number };

export type PersonalStatement = {
  accruals: (Visit & { accrued_kopeks: number | null })[];
  payouts: Payout[];
  unpaid: (Visit & { marked_on: string })[];
};

type VisitEntry = Visit & {
  key: string;
  accruedKopeks: number | null;
  payouts: Payout[];
  markedOn?: string;
};

export function statementByVisit({ accruals, payouts, unpaid }: PersonalStatement) {
  const visits = new Map<string, VisitEntry>();

  function visitFor({ order_id, custom, vehicle }: Visit) {
    // Standard and custom orders have independent IDs. Vehicle names can change.
    const key = (custom ? 'c-' : 's-') + order_id;
    let visit = visits.get(key);
    if (!visit) {
      visit = { key, order_id, custom, vehicle, accruedKopeks: null, payouts: [] };
      visits.set(key, visit);
    }
    return visit;
  }

  for (const accrual of accruals) visitFor(accrual).accruedKopeks = accrual.accrued_kopeks;
  for (const payout of payouts) visitFor(payout).payouts.push(payout);
  for (const mark of unpaid) visitFor(mark).markedOn = mark.marked_on;

  return [...visits.values()]
    .sort((a, b) => a.vehicle.localeCompare(b.vehicle, 'ru') || a.order_id.localeCompare(b.order_id))
    .map(visit => {
      // A pending mark can coexist with a later payout. Only dated payouts carry money.
      const paidKopeks = visit.payouts.length
        ? visit.payouts.reduce((sum, payout) => sum + payout.amount_kopeks, 0)
        : null;
      const balanceKopeks = visit.accruedKopeks === null || paidKopeks === null
        ? null : visit.accruedKopeks - paidKopeks;
      return { ...visit, paidKopeks, balanceKopeks };
    });
}
