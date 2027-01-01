export type Amount = number | null;
interface Person { mechanic_id: string; name: string }
interface Worker extends Person {
  automatic_kopeks: Amount; override_kopeks: Amount; kopeks: Amount;
  direct_kopeks?: Amount; stage_kopeks?: Amount; automatic_stage_kopeks?: Amount; rounding_kopeks?: Amount;
}
interface Line {
  task_id: string; work_date: string; basis_kopeks: Amount;
  rate_basis_kopeks?: Amount;
  manual_shares?: (Pick<Person, 'mechanic_id'> & { name?: string; kopeks?: Amount })[] | null;
  people: (Person & { rate_bp: Amount; payout_kopeks?: Amount; fixed_kopeks?: Amount })[];
}
export interface StageShare {
  task_id: string;
  stage: 'prep' | 'heat';
  mechanic_id: string;
  kopeks: Amount;
}
export interface Payroll {
  applicable: boolean; historical?: boolean; wrapping_steps?: boolean; confirmed_wrapping_steps?: boolean; closed: boolean; version: number; token: string;
  prep_ids: string[]; heat_ids: string[]; people: Worker[]; lines: Line[];
  stage_shares?: StageShare[];
  pending_stage_shares?: StageShare[];
  basis_kopeks: Amount; cap_kopeks: Amount; total_kopeks: Amount; excess_kopeks: Amount;
  formula_version?: number; budget_basis_kopeks?: Amount; stage_budget_kopeks?: Amount;
  wrapping_basis_kopeks?: Amount; reserve_basis_kopeks?: Amount; direct_kopeks?: Amount; rounding_kopeks?: Amount;
  reserve_kopeks: Amount; automatic_reserve_kopeks: Amount; override_reserve_kopeks: Amount;
  additional_kopeks: Amount; automatic_additional_kopeks: Amount; override_additional_kopeks: Amount;
  missing_rates: (Person & {work_date: string})[]; missing_prices?: string[];
  history: { version: number; actor_name: string; saved_at: string; operation: string; total_kopeks?: Amount;
    people?: Worker[]; reserve_kopeks?: Amount; additional_kopeks?: Amount }[];
}

export function usesSeparateStageBudget(payroll: Payroll) {
  return payroll.formula_version === 2;
}

export function payrollFund(payroll: Payroll) {
  // Only an open order needs a projection. Closed amounts belong to the saved revision.
  let automaticAdditionalKopeks = payroll.automatic_additional_kopeks;
  let additionalKopeks = payroll.additional_kopeks;
  if (!payroll.closed) {
    const countedKopeks = usesSeparateStageBudget(payroll) ? payroll.direct_kopeks : payroll.total_kopeks;
    automaticAdditionalKopeks = payroll.cap_kopeks == null || countedKopeks == null
      ? null : Math.max(0, payroll.cap_kopeks - countedKopeks);
    additionalKopeks = payroll.override_additional_kopeks ?? automaticAdditionalKopeks;
  }
  const totalKopeks = payroll.reserve_kopeks == null || additionalKopeks == null
    ? null : payroll.reserve_kopeks + additionalKopeks;
  return { automaticAdditionalKopeks, additionalKopeks, totalKopeks };
}

export function previewExcessKopeks(payroll: Payroll, mechanicId: string | undefined, proposedKopeks: Amount): Amount {
  if (!mechanicId || proposedKopeks === null || payroll.cap_kopeks == null) return null;
  const selected = payroll.people.find(person => person.mechanic_id === mechanicId);
  if (!selected) return null;

  if (!usesSeparateStageBudget(payroll)) {
    if (payroll.total_kopeks == null || selected.kopeks == null) return null;
    const otherKopeks = payroll.total_kopeks - selected.kopeks;
    return Math.max(0, otherKopeks + proposedKopeks - payroll.cap_kopeks);
  }

  // A prior manual amount can cap the displayed stage share. The new edit uses the original allowance.
  if (selected.automatic_stage_kopeks == null) return null;
  const proposedDirectKopeks = Math.max(0, proposedKopeks - selected.automatic_stage_kopeks);
  let otherDirectKopeks = 0;
  for (const person of payroll.people) {
    if (person === selected) continue;
    if (person.direct_kopeks == null) return null;
    otherDirectKopeks += person.direct_kopeks;
  }
  return Math.max(0, otherDirectKopeks + proposedDirectKopeks - payroll.cap_kopeks);
}
