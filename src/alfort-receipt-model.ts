import type { ActPayment } from './act-payment-model.js';
import { hundredths } from './pay-model';

export type AlfortReceipt = {
  id: string;
  received_on: string;
  amount_kopeks: number;
  cancelled: boolean;
  lines: { order_id: string; number: string; vehicle: string; amount_kopeks: number }[];
};

export type SelectedAct = { order_id: string; expected_version: number; amount_kopeks: number };
export type ReceiptDraft = {
  p_request_id: string;
  p_received_on: string;
  p_amount_kopeks: number;
  p_lines: readonly SelectedAct[];
  p_confirm_alfort: boolean;
};

function eligibleAct(act: ActPayment): act is ActPayment & { amount_kopeks: number } {
  return act.amount_kopeks !== null && Number.isSafeInteger(act.amount_kopeks) && act.amount_kopeks > 0
    && (act.channel === 'unknown' || act.channel === 'bank_byn') && act.status !== 'paid';
}

export function matchReceipt(
  rows: ActPayment[], selected: Record<string, SelectedAct>, receivedOn: string, amount: string, today: string,
) {
  const candidates = rows.filter(eligibleAct);
  const current = new Map(candidates.map(row => [row.order_id, row]));
  const lines = Object.values(selected);
  const changed = lines.some(line => {
    const act = current.get(line.order_id);
    return act?.version !== line.expected_version || act?.amount_kopeks !== line.amount_kopeks;
  });
  // Compare exact integer totals. Only the original JSON-safe act lines go to the server.
  const totalKopeks = lines.reduce((sum, line) => sum + BigInt(line.amount_kopeks), 0n);
  const received = hundredths(amount);
  const differenceKopeks = received === null ? null : BigInt(received) - totalKopeks;
  const payment = receivedOn && receivedOn <= today && received && lines.length && differenceKopeks === 0n && !changed
    ? { p_received_on: receivedOn, p_amount_kopeks: received, p_lines: lines, p_confirm_alfort: true } : null;
  return { candidates, lines, changed, totalKopeks, differenceKopeks, payment };
}
