import type { ParsedSheet } from './parser.ts';

export const ALFORT_PROFILE = 'alfort_v1';
export type SheetProfile = 'legacy' | typeof ALFORT_PROFILE;

export function sheetProfile(gid: unknown): SheetProfile {
  return typeof gid === 'string' && /^0*1349432906$/.test(gid) ? ALFORT_PROFILE : 'legacy';
}

export type RawSource = {
  date: string; manager_label: string; vehicle: string; vin: string; colour: string;
  wrapping: string; tint: string; completion: string; notes: string;
  profile?: typeof ALFORT_PROFILE; day?: string; location?: string; handover?: string;
};

// Keep displayed Manager text separate from normalized operational selections.
export function rawSource(row: unknown[], profile: SheetProfile): RawSource {
  const cell = (column: number) => String(row[column] ?? '');
  return { date: cell(0), manager_label: cell(2), vehicle: cell(3), vin: cell(4),
    colour: cell(5), wrapping: cell(6), tint: cell(7), completion: cell(8),
    notes: cell(profile === ALFORT_PROFILE ? 11 : 9),
    ...(profile === ALFORT_PROFILE ? { profile, day: cell(1), location: cell(9), handover: cell(10) } : {}) };
}

export function intakeRows(parsed: ParsedSheet, cellNotes?: ReadonlyMap<number, readonly [string, string]>,
  dateDisplays?: ReadonlyMap<number, string>) {
  return parsed.rows.map(row => {
    const [wrapping_note, tint_note] = cellNotes?.get(row.row_number) ?? ['', ''];
    const display = dateDisplays?.get(row.row_number);
    return { row_number: row.row_number, source_key: row.source_key,
      raw: { ...row.raw, ...(cellNotes && { wrapping_note, tint_note }), ...(display !== undefined && { date_display: display }) },
      suggested_order: row.suggested_order, suggested_tasks: row.tasks, issues: row.issues };
  });
}

export function ownerBindings(value: any, expectedVersion: number, parsed: ParsedSheet) {
  const currentRows = new Set(parsed.rows.map(row => row.row_number));
  const validKeys = (keys: unknown) => Array.isArray(keys) && keys.every(key => typeof key === 'string'
    && /^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$/.test(key));
  const validRows = (rows: unknown) => Array.isArray(rows) && rows.every(row => Number.isInteger(row) && currentRows.has(row));
  if (!value || value.version !== expectedVersion || !validKeys(value.owner_managed_keys) || !validRows(value.owner_managed_rows)
      || (value.alfort_historical_keys !== undefined && !validKeys(value.alfort_historical_keys))
      || (value.alfort_historical_rows !== undefined && !validRows(value.alfort_historical_rows))) throw new Error('INVALID_INTAKE_BINDINGS');
  return { ownerManagedKeys: [...new Set<string>(value.owner_managed_keys)],
    ownerManagedRows: [...new Set<number>(value.owner_managed_rows)],
    ...(value.alfort_historical_keys !== undefined ? { alfortHistoricalKeys: [...new Set<string>(value.alfort_historical_keys)] } : {}),
    ...(value.alfort_historical_rows !== undefined ? { alfortHistoricalRows: [...new Set<number>(value.alfort_historical_rows)] } : {}) };
}
