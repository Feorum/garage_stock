import type { ReceiptDraft } from './alfort-receipt-model';
import type { CashMovement, payoutRecipients } from './owner-cash-flow-model';
import { confirmedWrite, uncertainWrite } from './workspace-rpc';
import type { Client } from './workspace-types';

export type CashOrder = {
  id: string;
  custom: boolean;
  number: string | null;
  vehicle: string;
  order_day: string;
  customer_kopeks: number | null;
};
type Recipient = ReturnType<typeof payoutRecipients>[number];

type Movement = {
  p_kind: CashMovement['kind'];
  p_moved_on: string;
  p_amount_kopeks: number;
  p_method: CashMovement['method'];
  p_order_id: string | null;
  p_custom: boolean;
  p_mechanic_id: string | null;
  p_contractor: string | null;
  p_note: string;
  p_confirmed_from_source: boolean;
};
type CashEntry = {
  args: Readonly<Movement & { p_request_id: string }>;
  order: CashOrder | null;
  mechanic: Recipient | null;
  query: string;
};
type Submission<Entry> = Entry & (
  { state: 'sending' | 'unknown' | 'saved' } | { state: 'rejected'; code?: string }
);

export type CashSubmission = Submission<CashEntry>;

// Both RPCs acknowledge their own request UUID. Keep one independent command per form and owner session.
function financialSubmission<Entry extends { args: Readonly<{ p_request_id: string }> }>(
  client: Client, signal: AbortSignal, rpc: 'garage_add_cash_movement' | 'garage_save_alfort_receipt',
  settled?: () => void,
) {
  let current: Submission<Entry> | null = null;
  const listeners = new Set<() => void>();
  function publish(value: Submission<Entry> | null) {
    if (signal.aborted) return;
    current = value;
    listeners.forEach(fn => fn());
  }
  signal.addEventListener('abort', () => {
    current = null;
    listeners.clear();
  }, { once: true });
  async function send(entry: Entry) {
    publish({ ...entry, state: 'sending' });
    try {
      await confirmedWrite(client, rpc, entry.args, entry.args.p_request_id, signal);
      publish({ ...entry, state: 'saved' });
    } catch (error) {
      const problem = (error || {}) as { code?: string; status?: number; message?: string };
      publish(uncertainWrite(problem) ? { ...entry, state: 'unknown' }
        : { ...entry, state: 'rejected', code: problem.code });
    } finally {
      if (!signal.aborted) settled?.();
    }
  }
  return {
    get: () => current,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    submit(entry: Entry) {
      if (signal.aborted || (current && current.state !== 'rejected')) return false;
      void send(entry);
      return true;
    },
    retry(receipt: Submission<Entry>) {
      if (!signal.aborted && current === receipt && receipt.state === 'unknown') void send(receipt);
    },
    clear(receipt: Submission<Entry>) {
      if (current === receipt && (receipt.state === 'saved' || receipt.state === 'rejected')) publish(null);
    },
  };
}

export function createCashSubmission(client: Client, signal: AbortSignal) {
  const commands = financialSubmission<CashEntry>(client, signal, 'garage_add_cash_movement');
  return {
    ...commands,
    submit(args: Movement, context: Omit<CashEntry, 'args'>) {
      return commands.submit({ ...context, args: Object.freeze({ ...args, p_request_id: crypto.randomUUID() }) });
    },
  };
}

export function createReceiptSubmission(client: Client, signal: AbortSignal, settled: () => void) {
  const commands = financialSubmission<{ args: Readonly<ReceiptDraft> }>(client, signal, 'garage_save_alfort_receipt', settled);
  return {
    ...commands,
    submit(payment: Omit<ReceiptDraft, 'p_request_id'>) {
      const lines = Object.freeze(payment.p_lines.map(line => Object.freeze({ ...line })));
      return commands.submit({ args: Object.freeze({ ...payment, p_lines: lines, p_request_id: crypto.randomUUID() }) });
    },
  };
}
