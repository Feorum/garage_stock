import type { AlfortReceipt } from './alfort-receipt-model';

export type CashMovement = {
  id: string;
  moved_on: string;
  kind: 'customer_cash' | 'mechanic' | 'contractor' | 'materials' | 'rent' | 'other' | 'mechanic_unpaid';
  amount_kopeks: number;
  method: 'cash' | 'bank_byn' | 'none';
  order_id: string | null;
  custom: boolean;
  order_number: string | null;
  vehicle: string | null;
  order_available: boolean;
  payee: string | null;
  note: string;
  voided_at: string | null;
  void_reason: string | null;
};

type CashRow = { key: string; day: string } & ({ movement: CashMovement } | { receipt: AlfortReceipt });

// garage_cash_movements is already scoped to the month. garage_alfort_receipts returns all months.
export function cashFlowForMonth(month: string, monthlyMovements: CashMovement[], allReceipts: AlfortReceipt[]) {
  const rows: CashRow[] = [];
  let inflowKopeks = 0n;
  let outflowKopeks = 0n;

  for (const movement of monthlyMovements) {
    rows.push({ key: 'manual:' + movement.id, day: movement.moved_on, movement });
    if (movement.voided_at || movement.kind === 'mechanic_unpaid') continue;
    if (movement.kind === 'customer_cash') inflowKopeks += BigInt(movement.amount_kopeks);
    else outflowKopeks += BigInt(movement.amount_kopeks);
  }
  for (const receipt of allReceipts) {
    if (!receipt.received_on.startsWith(month + '-')) continue;
    rows.push({ key: 'bank:' + receipt.id, day: receipt.received_on, receipt });
    // One bank receipt can settle several acts. Its lines do not add more cash.
    if (!receipt.cancelled) inflowKopeks += BigInt(receipt.amount_kopeks);
  }
  rows.sort((a, b) => b.day.localeCompare(a.day));
  return { month, rows, inflowKopeks, outflowKopeks, netKopeks: inflowKopeks - outflowKopeks };
}

export type PayoutAccount = { id: string; name: string; active: boolean; email?: string | null };

// Cash movements identify an active account independently of who accrued pay on the order.
export function payoutRecipients(accounts: readonly PayoutAccount[]) {
  const active = accounts.filter(account => account.active);
  return active.map(({ id, name, email }) => {
    const hasNamesake = active.some(other => other.name === name && other.id !== id);
    return { id, label: hasNamesake ? name + ' · ' + (email || id.slice(0, 8)) : name };
  });
}
