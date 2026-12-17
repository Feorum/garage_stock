import { orderDay } from './order-calendar';
import { isAlfortConnection, REVIEW_MESSAGES } from './sheet-format.js';

export interface Source {
  id: string;
  source_id?: string;
  name: string;
  spreadsheet_id: string;
  sheet_gid: number;
  active: boolean;
  reader_only: boolean;
  version: number;
  review_count: number;
  last_success_at?: string;
  last_error_code?: string;
  summary?: {
    awaiting_stability?: number;
    feedback_confirmed?: number;
    feedback_pending?: number;
    alfort_read_only?: number;
    alfort_roundtrip?: number;
    alfort_progress?: number;
    alfort_reports_confirmed?: number;
    alfort_reports_waiting?: number;
  };
}
export interface Review {
  row_number: number;
  vehicle?: string;
  planned_date?: string | null;
  source_key?: string | null;
  reason_codes?: string[];
}
export interface Intake {
  id: string;
  order_id?: string;
  source_id: string;
  source_key?: string | null;
  row_numbers?: number[];
  status?: string;
  issues?: string[];
}

export const keyOf = (source: Source) => source.id || source.source_id!;
const reasons: Record<string, string> = REVIEW_MESSAGES;
const identityIssues = new Set([
  'DUPLICATE_SOURCE_KEY', 'DUPLICATE_SOURCE_IDENTITY', 'DUPLICATE_SOURCE_OBSERVATION',
  'INVALID_SOURCE_IDENTITY', 'INVALID_VIN', 'INVALID_PLANNED_DATE', 'SOURCE_IDENTITY_CHANGED',
  'ALFORT_HISTORY_CONFLICT', 'ALFORT_REPORT_IDENTITY_REVIEW',
]);
const unresolved = (codes?: string[]) => codes?.some(code => identityIssues.has(code.toUpperCase()));

// The parser emits a key only for a valid calendar day and a checked VIN.
function isVisitKey(key: string, plannedDate?: string | null) {
  const match = /^([1-9]\d{3}-\d{2}-\d{2})\|[A-HJ-NPR-Z0-9]{17}$/.exec(key);
  return !!match && (!plannedDate || plannedDate === match[1]) && orderDay({ planned_date: match[1] }) === match[1];
}

export function reviewRows(source: Source, rows: Review[], intakes: Intake[]) {
  const sourceId = keyOf(source);
  const alfort = isAlfortConnection(source);
  const targets = new Map<string, string | undefined>();
  for (const intake of intakes) {
    const key = intake.source_key;
    if (!sourceId || intake.source_id !== sourceId || !key) continue;
    const ambiguous = targets.has(key) || (alfort && (
      (intake.row_numbers?.length ?? 0) > 1 || intake.status === 'identity_review' || unresolved(intake.issues)
    ));
    targets.set(key, ambiguous ? undefined : intake.order_id || intake.id);
  }

  // Another car can occupy the old row between these two reads. Row numbers only locate the Sheet link.
  if (alfort) {
    const seen = new Set<string>();
    for (const row of rows) {
      const key = row.source_key;
      if (!key) continue;
      // The writer can detect another undated row for this VIN even when this row has a valid key.
      if (!isVisitKey(key, row.planned_date) || seen.has(key) || unresolved(row.reason_codes)) targets.delete(key);
      seen.add(key);
    }
  }

  return rows.map(row => {
    const target = row.source_key ? targets.get(row.source_key) : undefined;
    const messages = (row.reason_codes || []).map(code =>
      reasons[code] || reasons[code.toLowerCase()] || 'Проверьте запрос в рабочей копии.');
    return { ...row, target, messages: [...new Set(messages)] };
  });
}
