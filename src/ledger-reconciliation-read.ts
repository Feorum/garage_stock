import { createLedgerCalculator } from './ledger-calculations.js';
import type { Calc, LedgerData } from './ledger-types';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

export type LedgerCalculation = { id: string; revision: number; calculator: NonNullable<Calc> };

export async function readLedgerSheetVersion(
  client: Client,
  sheetId: string,
  signal: AbortSignal,
  latestRevision: (bookId: string) => number,
  reuse?: LedgerCalculation | null,
) {
  for (let tries = 0; tries < 3; tries++) {
    signal.throwIfAborted();
    const data = await readRpc<LedgerData>(client, 'garage_ledger_sheet', { p_sheet_id: sheetId }, signal);
    if (data?.sheet?.id !== sheetId || !data.import || !Array.isArray(data.rows)) throw new Error();
    const { id, revision } = data.import;
    if (revision < latestRevision(id)) continue;
    if (reuse?.id === id && reuse.revision === revision) {
      return { data, calculation: reuse };
    }
    signal.throwIfAborted();
    const context = await readRpc<{ revision: number }>(
      client, 'garage_ledger_context', { p_import_id: id }, signal,
    );
    // Both replies may agree with each other while a newer workbook list has already arrived.
    if (context?.revision !== revision || revision < latestRevision(id)) continue;
    return { data, calculation: { id, revision, calculator: createLedgerCalculator(context) } };
  }
  throw { code: '40001' };
}
