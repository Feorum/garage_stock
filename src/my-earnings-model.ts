type Visit = {
  order_id: string;
  custom: boolean;
  vehicle: string;
  colour?: string | null;
  vin_suffix?: string | null;
  closed_on?: string | null;
};
type Payout = Visit & { paid_on: string; amount_kopeks: number };

export type PersonalStatement = {
  accruals: (Visit & { accrued_kopeks: number | null })[];
  payouts: Payout[];
  unpaid: (Visit & { marked_on: string })[];
};

type VisitEntry = Visit & {
  key: string;
  orderId: string;
  accruedKopeks: number | null;
  payouts: Payout[];
  markedOn?: string;
};

export function statementByVisit({ accruals, payouts, unpaid }: PersonalStatement) {
  const visits = new Map<string, VisitEntry>();

  function visitFor(row: Visit) {
    // Standard and custom orders have independent IDs. Vehicle names can change.
    const { order_id, custom, vehicle, colour, vin_suffix, closed_on } = row;
    const key = (custom ? 'c-' : 's-') + order_id;
    let visit = visits.get(key);
    if (!visit) {
      visit = { key, orderId: order_id, order_id, custom, vehicle, colour, vin_suffix, closed_on,
        accruedKopeks: null, payouts: [] };
      visits.set(key, visit);
    }
    return visit;
  }

  for (const accrual of accruals) visitFor(accrual).accruedKopeks = accrual.accrued_kopeks;
  for (const payout of payouts) visitFor(payout).payouts.push(payout);
  for (const mark of unpaid) {
    const visit = visitFor(mark);
    if (!visit.markedOn || mark.marked_on > visit.markedOn) visit.markedOn = mark.marked_on;
  }

  return [...visits.values()]
    .sort((a, b) => a.vehicle.localeCompare(b.vehicle, 'ru') || a.key.localeCompare(b.key))
    .map(visit => {
      // A pending mark can coexist with a later payout. Only dated payouts carry money.
      visit.payouts.sort((a, b) => b.paid_on.localeCompare(a.paid_on));
      const paidKopeks = visit.payouts.length
        ? visit.payouts.reduce((sum, payout) => sum + payout.amount_kopeks, 0)
        : null;
      const balanceKopeks = visit.accruedKopeks === null || paidKopeks === null
        ? null : visit.accruedKopeks - paidKopeks;
      return { ...visit, paidKopeks, balanceKopeks };
    });
}

export type StatementVisit = ReturnType<typeof statementByVisit>[number];

export function statementMonth(visits: StatementVisit[], month: string) {
  const orders = visits.filter(visit => visit.closed_on?.slice(0, 7) === month).sort((a, b) =>
    b.closed_on!.localeCompare(a.closed_on!) || a.vehicle.localeCompare(b.vehicle, 'ru') || a.key.localeCompare(b.key));
  const payouts = visits.flatMap(visit => visit.payouts.map((payout, index) => ({ visit, payout, index })))
    .filter(({ payout }) => payout.paid_on.slice(0, 7) === month)
    .sort((a, b) => b.payout.paid_on.localeCompare(a.payout.paid_on));
  const undated = visits.filter(visit => !visit.closed_on);
  const accruedKopeks = orders.some(visit => visit.accruedKopeks === null)
    ? null : orders.reduce((sum, visit) => sum + (visit.accruedKopeks ?? 0), 0);
  const receivedKopeks = payouts.length
    ? payouts.reduce((sum, { payout }) => sum + payout.amount_kopeks, 0) : null;
  return { orders, payouts, undated, accruedKopeks, receivedKopeks };
}

export function personalPaymentStatus(visit: StatementVisit) {
  if (visit.paidKopeks === null) {
    if (visit.markedOn) return { text: 'Выплата ожидается', tone: 'waiting' };
    return { text: 'Нет отметки', tone: 'neutral' };
  }
  if (visit.balanceKopeks === null) return { text: 'Сумма уточняется', tone: 'neutral' };
  if (visit.balanceKopeks > 0) return { text: 'Частично', tone: 'partial' };
  return { text: 'Выплачено', tone: 'paid' };
}
