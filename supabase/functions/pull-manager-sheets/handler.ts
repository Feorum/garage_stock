import { managerVehicleChoices, parseCsv, parseExistingSheetCsv, parseExistingSheetRows, type ParsedSheet } from './parser.ts';
import { runFeed } from './engine.ts';
import { ALFORT_PROFILE, intakeRows, ownerBindings, sheetProfile } from './intake.ts';
import { feedbackRows, feedbackSummary, managerComments, normalizeFeedbackCsv, publicFeedback, unchangedScopeKeys } from './feedback.ts';

type Dependencies = {
  supabaseUrl: string;
  serviceRoleKey: string;
  schedulerSecret: string;
  fetchImpl?: typeof fetch;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CSV_BYTES = 2 * 1024 * 1024;
const MAX_SAVED_REVIEWS = 2000;
const MAX_CELL_NOTES_BYTES = 512 * 1024;
const MAX_CELL_NOTES_ROWS = 4998; // The 5000-row grid includes two header rows.
const ALFORT_COMPLETE = 'alfort_complete_v1';
const ALFORT_ROUNDTRIP = 'alfort_roundtrip_v1';
const ALFORT_PROGRESS = 'alfort_progress_v1';
const ALFORT_PROGRESS_DISPATCH = 'alfort_progress_dispatch_v1';
const ALFORT_WRITE_PROTOCOLS = [ALFORT_ROUNDTRIP, ALFORT_PROGRESS];
const READER_PROTOCOLS = ['feedback_v1', ALFORT_PROFILE, ALFORT_COMPLETE, ...ALFORT_WRITE_PROTOCOLS];
const READER_KEYS = ['spreadsheet_id', 'sheet_gid', 'csv', 'protocol', 'cell_notes', 'notes_read_at', 'date_displays', 'blocked_rows', 'grid_rows', 'csv_rows'];
const ALFORT_DISPATCH_KEYS = ['spreadsheet_id', 'sheet_gid', 'protocol', 'commands'];
const ALFORT_PROGRESS_COMMAND_KEYS = ['row_number', 'source_key', 'order_number', 'block', 'previous_block', 'complete', 'generation', 'remove_separator'];

function validAlfortProgressCommands(commands: unknown) {
  if (!Array.isArray(commands) || commands.length > 20) return false;
  const rows = new Set<number>();
  const keys = new Set<string>();
  return commands.every(command => {
    if (!command || typeof command !== 'object' || Array.isArray(command)
        || Object.keys(command).some(key => !ALFORT_PROGRESS_COMMAND_KEYS.includes(key))
        || !Number.isInteger(command.row_number) || command.row_number < 3 || command.row_number > 5000
        || typeof command.source_key !== 'string' || !/^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$/.test(command.source_key)
        || typeof command.order_number !== 'string' || !/^G-\d{6,}$/.test(command.order_number)
        || typeof command.complete !== 'boolean' || typeof command.generation !== 'string' || !UUID.test(command.generation)
        || rows.has(command.row_number) || keys.has(command.source_key)) return false;
    const validBlock = (block: unknown) => typeof block === 'string' && block.length <= 20000
      && block.startsWith('[Garage ALFORT ' + command.order_number + ']\n') && block.endsWith('\n[/Garage ALFORT]');
    if (command.previous_block !== null && !validBlock(command.previous_block)) return false;
    if (command.block === '' && !command.complete && command.previous_block !== null) {
      if (typeof command.remove_separator !== 'boolean') return false;
    } else if (!validBlock(command.block) || ('remove_separator' in command && command.remove_separator !== false)) return false;
    rows.add(command.row_number);
    keys.add(command.source_key);
    return true;
  });
}

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  } });
}

function authorized(header: string, secret: string) {
  // Fixed work for all plausible same-length credentials; no credentials enter URLs.
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  let difference = supplied.length ^ secret.length;
  for (let index = 0; index < secret.length; index++) difference |= secret.charCodeAt(index) ^ (supplied.charCodeAt(index) || 0);
  return difference === 0;
}

function readAlfortCellNotes(input: { csv: string; cell_notes?: unknown; notes_read_at?: unknown }) {
  const { cell_notes: notes, notes_read_at: readAt } = input;
  if (!Array.isArray(notes) || notes.length > MAX_CELL_NOTES_ROWS
      || typeof readAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(readAt)
      || new Date(readAt).toISOString() !== readAt
      || new TextEncoder().encode(JSON.stringify(notes)).length > MAX_CELL_NOTES_BYTES) {
    throw new Error('INVALID_CELL_NOTES');
  }
  const grid = parseCsv(input.csv);
  const byRow = new Map<number, [string, string]>();
  const isNote = (value: unknown) => typeof value === 'string' && !/[\u0000\uD800-\uDFFF]/u.test(value);
  for (const note of notes) {
    if (!Array.isArray(note) || note.length !== 3 || !Number.isInteger(note[0])
        || note[0] < 3 || note[0] > grid.length || byRow.has(note[0]) || !isNote(note[1]) || !isNote(note[2])) {
      throw new Error('INVALID_CELL_NOTES');
    }
    byRow.set(note[0], [note[1], note[2]]);
  }
  return { grid, byRow, readAt };
}

function readAlfortComplete(input: any, grid: string[][]) {
  const identityError = /^#(?:REF!|N\/A|VALUE!|ERROR!|NAME\?|DIV\/0!|NUM!|NULL!)/i;
  if (!Number.isInteger(input.grid_rows) || input.grid_rows < 2 || input.grid_rows > 5000
      || input.csv_rows !== grid.length || grid.length < 2 || grid.length > input.grid_rows
      || grid.slice(2).some(row => [0, 4].some(column => identityError.test((row[column] || '').trim())))) {
    throw new Error('INCOMPLETE_ALFORT_GRID');
  }
  if (!Array.isArray(input.date_displays) || input.date_displays.length > MAX_CELL_NOTES_ROWS) throw new Error('INVALID_DATES');
  const dateDisplays = new Map<number, string>();
  for (const date of input.date_displays) {
    if (!Array.isArray(date) || date.length !== 2 || !Number.isInteger(date[0]) || date[0] < 3 || date[0] > grid.length
        || dateDisplays.has(date[0]) || typeof date[1] !== 'string' || date[1].length > 256
        || /[\u0000\uD800-\uDFFF]/u.test(date[1]) || !/^\d{4}-\d{2}-\d{2}$/.test(grid[date[0] - 1][0])) {
      throw new Error('INVALID_DATES');
    }
    dateDisplays.set(date[0], date[1]);
  }
  const blockedRows = new Set<number>();
  if (ALFORT_WRITE_PROTOCOLS.includes(input.protocol)) {
    if (!Array.isArray(input.blocked_rows) || input.blocked_rows.length > MAX_CELL_NOTES_ROWS) throw new Error('INVALID_WRITE_ROWS');
    for (const row of input.blocked_rows) {
      if (!Number.isInteger(row) || row < 3 || row > grid.length || blockedRows.has(row)) throw new Error('INVALID_WRITE_ROWS');
      blockedRows.add(row);
    }
  } else if ('blocked_rows' in input) throw new Error('INVALID_WRITE_ROWS');
  return { dateDisplays, blockedRows };
}

function mergedReviews(previous: any[], current: any[]) {
  const rows = new Map<string, any>();
  for (const item of [...previous, ...current]) {
    const key = JSON.stringify([item.row_number, item.source_key ?? null]);
    const old = rows.get(key);
    rows.set(key, old ? { ...old, ...item, reason_codes: [...new Set([...old.reason_codes, ...item.reason_codes])] } : item);
  }
  return [...rows.values()];
}

function googleExportUrl(spreadsheetId: string, gid: string) {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(spreadsheetId) || !/^\d{1,20}$/.test(gid)) throw new Error('Invalid source');
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
}

function permittedRedirect(url: URL) {
  return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
    && (url.hostname === 'docs.google.com' || url.hostname.endsWith('.googleusercontent.com'));
}

export async function readGoogleCsv(spreadsheetId: string, gid: string, fetchImpl: typeof fetch = fetch) {
  let target = new URL(googleExportUrl(spreadsheetId, gid));
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetchImpl(target.href, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(25000),
      headers: { Accept: 'text/csv' }
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (!location || hop === 3) throw new Error('Export unavailable');
      target = new URL(location, target);
      if (!permittedRedirect(target)) throw new Error('Export unavailable');
      continue;
    }
    if (!response.ok || !/^text\/csv(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '')
        || Number(response.headers.get('Content-Length') || 0) > MAX_CSV_BYTES || !response.body) {
      await response.body?.cancel();
      throw new Error('Export unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_CSV_BYTES) { await reader.cancel(); throw new Error('Export too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const data = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  throw new Error('Export unavailable');
}

export function createPullHandler({ supabaseUrl, serviceRoleKey, schedulerSecret, fetchImpl = fetch }: Dependencies) {
  const url = new URL(supabaseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (url.pathname !== '/' && url.pathname !== '') || !serviceRoleKey
      || !/^[A-Za-z0-9_-]{32,256}$/.test(schedulerSecret)) throw new Error('Invalid server configuration');
  const base = url.origin;

  async function rpc(name: string, args: Record<string, unknown> = {}) {
    const response = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
      method: 'POST', signal: AbortSignal.timeout(30000), headers: {
        'Content-Type': 'application/json', apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`
      }, body: JSON.stringify(args)
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Service unavailable'); }
    return await response.json();
  }

  return async (request: Request) => {
    const target = new URL(request.url);
    const readerRoute = target.pathname.endsWith('/pull-manager-sheets/source');
    if (target.search || (!readerRoute && !target.pathname.endsWith('/pull-manager-sheets') && target.pathname !== '/')) return reply({ status: 'unavailable' }, 404);
    if (request.method !== 'POST') return reply({ status: 'unavailable' }, 405);
    const credential = readerRoute ? (request.headers.get('Authorization') || '').match(/^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{32,256})$/i) : null;
    if (readerRoute ? !credential || !UUID.test(credential[1]) : !authorized(request.headers.get('Authorization') || '', schedulerSecret)) return reply({ status: 'unauthorized' }, 401);
    // The schedule accepts no controls. An authenticated reader supplies only
    // its bound workbook and snapshot, never an endpoint.
    let body = '';
    let input: any = {};
    let cellNotes: ReturnType<typeof readAlfortCellNotes> | undefined;
    let completeSnapshot: ReturnType<typeof readAlfortComplete> | undefined;
    const bodyLimit = readerRoute ? MAX_CSV_BYTES + MAX_CELL_NOTES_BYTES + 256 * 1024 : 1024;
    try {
      if (Number(request.headers.get('Content-Length') || 0) > bodyLimit) return reply({ status: 'invalid_request' }, 400);
      const reader = request.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let size = 0;
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > bodyLimit) { await reader.cancel(); return reply({ status: 'invalid_request' }, 400); }
            body += decoder.decode(part.value, { stream: true });
          }
          body += decoder.decode();
        } finally { reader.releaseLock(); }
      }
      input = body.trim() ? JSON.parse(body) : {};
      if (typeof input !== 'object' || input === null || Array.isArray(input)) return reply({ status: 'invalid_request' }, 400);
      if (readerRoute && input.protocol === ALFORT_PROGRESS_DISPATCH) {
        if (Object.keys(input).some(key => !ALFORT_DISPATCH_KEYS.includes(key))
            || typeof input.spreadsheet_id !== 'string' || !/^[A-Za-z0-9_-]{10,200}$/.test(input.spreadsheet_id)
            || typeof input.sheet_gid !== 'string' || !/^\d{1,20}$/.test(input.sheet_gid)
            || sheetProfile(input.sheet_gid) !== ALFORT_PROFILE
            || !validAlfortProgressCommands(input.commands) || !input.commands.length) {
          return reply({ status: 'invalid_request' }, 400);
        }
        try {
          const valid = await rpc('garage_alfort_progress_dispatch', {
            p_source_id: credential![1], p_secret: credential![2], p_spreadsheet_id: input.spreadsheet_id,
            p_sheet_gid: input.sheet_gid, p_commands: input.commands
          });
          if (typeof valid !== 'boolean') throw new Error('Unconfirmed ALFORT dispatch');
          return reply({ valid });
        } catch { return reply({ status: 'source_unavailable' }, 401); }
      }
      if (readerRoute ? Object.keys(input).some(key => !READER_KEYS.includes(key))
            || ('protocol' in input && !READER_PROTOCOLS.includes(input.protocol))
            || typeof input.spreadsheet_id !== 'string' || !/^[A-Za-z0-9_-]{10,200}$/.test(input.spreadsheet_id)
            || typeof input.csv !== 'string'
            || typeof input.sheet_gid !== 'string' || !/^\d{1,20}$/.test(input.sheet_gid)
            || new TextEncoder().encode(input.csv).length > MAX_CSV_BYTES : Object.keys(input).length !== 0) {
        return reply({ status: 'invalid_request' }, 400);
      }
      const complete = input.protocol === ALFORT_COMPLETE || ALFORT_WRITE_PROTOCOLS.includes(input.protocol);
      if (complete || 'cell_notes' in input || 'notes_read_at' in input) {
        if ((!complete && input.protocol !== ALFORT_PROFILE) || sheetProfile(input.sheet_gid) !== ALFORT_PROFILE) {
          return reply({ status: 'invalid_request' }, 400);
        }
        cellNotes = readAlfortCellNotes(input);
      }
      if (complete) completeSnapshot = readAlfortComplete(input, cellNotes!.grid);
      else if (['date_displays', 'blocked_rows', 'grid_rows', 'csv_rows'].some(field => field in input)) return reply({ status: 'invalid_request' }, 400);
    } catch { return reply({ status: 'invalid_request' }, 400); }

    let feeds: any[];
    try {
      const acquired = readerRoute ? await rpc('garage_acquire_sheet_reader', {
        p_source_id: credential![1], p_secret: credential![2], p_spreadsheet_id: input.spreadsheet_id, p_sheet_gid: input.sheet_gid
      }) : await rpc('garage_acquire_sheet_pulls');
      if (readerRoute && acquired === null) return reply({ status: 'busy', checked: 0, failed: 0 });
      if (readerRoute) feeds = [acquired];
      else feeds = acquired;
      if (!Array.isArray(feeds) || feeds.length > 5) throw new Error('Invalid feeds');
    } catch { return reply({ status: readerRoute ? 'source_unavailable' : 'retry' }, readerRoute ? 401 : 503); }

    let checked = 0, failed = 0;
    let feedback: Awaited<ReturnType<typeof publicFeedback>> = [];
    let alfortCommands: unknown[] = [];
    const alfortWriteRequested = readerRoute && ALFORT_WRITE_PROTOCOLS.includes(input.protocol);
    const alfortProgress = readerRoute && input.protocol === ALFORT_PROGRESS;
    const feedbackRequested = readerRoute && input.protocol === 'feedback_v1';
    let readerDiagnostic: string | null = null;
    let readerProfileError: string | null = null;
    let readerAlfort = false;
    for (const feed of feeds) {
      if (!feed || !UUID.test(feed.source_id) || !UUID.test(feed.lease_token)
          || !Number.isInteger(feed.version) || feed.version < 1 || feed.adapter !== 'alfort_v1'
          || (readerRoute && (feed.source_id.toLowerCase() !== credential![1].toLowerCase()
            || feed.spreadsheet_id !== input.spreadsheet_id || feed.sheet_gid !== input.sheet_gid))
          || !/^[A-Za-z0-9_-]{32,256}$/.test(feed.credential)) { failed++; continue; }
      let parsed: ParsedSheet | null = null;
      let errorCode: string | null = null;
      let durableState = feed.state;
      let version = feed.version;
      const profile = sheetProfile(feed.sheet_gid);
      const alfort = profile === ALFORT_PROFILE;
      const feedbackEnabled = !alfort && feedbackRequested;
      let profileError = !alfort && input.protocol === ALFORT_PROFILE ? 'SHEET_PROFILE_MISMATCH' : null;
      // Installed feedback_v1 readers already send the full grid. Admit only
      // the exact ALFORT layout and never enable either feedback RPC for it.
      if (alfort && feedbackRequested) {
        try { parsed = parseExistingSheetCsv(input.csv, ALFORT_PROFILE); }
        catch { profileError = 'ALFORT_FEEDBACK_DISABLED'; }
      }
      const alfortWrite = alfort && alfortWriteRequested && completeSnapshot;
      const modeSummary = alfort ? { alfort_read_only: alfortWrite ? 0 : 1,
        ...(completeSnapshot ? { alfort_roundtrip: alfortWrite ? 1 : 0, alfort_progress: alfortProgress ? 1 : 0 } : {}) } : {};
      const previousSummary = { ...(feed.summary || {}), ...modeSummary };
      if (alfort) {
        delete previousSummary.feedback_confirmed;
        delete previousSummary.feedback_pending;
      }
      if (readerRoute) { readerAlfort = alfort; readerProfileError = profileError; }
      try {
        if (profileError) {
          await rpc('garage_commit_sheet_pull', {
            p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version,
            p_state: durableState, p_summary: previousSummary, p_review: feed.review || [], p_error_code: profileError
          });
          failed++;
          continue;
        }
        let csv: string | null = null;
        let feedbackHealth: Record<string, number> = {};
        try { csv = readerRoute ? input.csv : await readGoogleCsv(feed.spreadsheet_id, feed.sheet_gid, fetchImpl); }
        catch { errorCode = 'SHEET_FETCH_UNAVAILABLE'; }
        const issued = feedbackEnabled ? feedbackRows(await rpc('garage_sheet_feedback', {
          p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version
        }), version) : [];
        if (!parsed && csv !== null) {
          try {
            parsed = cellNotes ? parseExistingSheetRows(cellNotes.grid, profile, completeSnapshot && new Set(cellNotes.byRow.keys()))
              : feedbackEnabled ? normalizeFeedbackCsv(csv, issued) : parseExistingSheetCsv(csv, profile);
          } catch { errorCode = 'SHEET_FORMAT_CHANGED'; }
        }
        // Capture free writing privately before any new or replayed delivery.
        // These row bindings apply only to this exact parsed observation.
        const capture = completeSnapshot ? 'garage_capture_alfort_complete'
          : cellNotes ? 'garage_capture_alfort_notes' : 'garage_capture_manager_rows';
        const bindings = parsed ? ownerBindings(await rpc(capture, {
          p_source_id: feed.source_id, p_lease_token: feed.lease_token,
          p_expected_version: version, p_rows: intakeRows(parsed, cellNotes?.byRow, completeSnapshot?.dateDisplays),
          ...(cellNotes && { p_notes_read_at: cellNotes.readAt }),
        }), version, parsed) : {};
        const result = await runFeed(feed, parsed, {
          ...bindings,
          unchangedScopeKeys: parsed && feedbackEnabled ? unchangedScopeKeys(parsed, issued) : [],
          checkpoint: async (state: unknown, expectedVersion: number) => {
            const saved = await rpc('garage_checkpoint_sheet_pull', {
              p_source_id: feed.source_id, p_lease_token: feed.lease_token,
              p_expected_version: expectedVersion, p_state: state
            });
            if (!Number.isInteger(saved?.version) || saved.version <= expectedVersion) throw new Error('Unconfirmed checkpoint');
            version = saved.version;
            durableState = state;
            return saved.version;
          },
          ingest: async (payload: unknown) => rpc('garage_ingest_sheet', {
            p_source_id: feed.source_id, p_secret: feed.credential, p_payload: payload
          })
        });
        version = result.version;
        durableState = result.state;
        if (parsed && feedbackEnabled) {
          const synced = await rpc('garage_sync_manager_comments', {
            p_source_id: feed.source_id, p_lease_token: feed.lease_token,
            p_expected_version: version, p_comments: managerComments(parsed, issued)
          });
          if (synced?.version !== version) throw new Error('Unconfirmed Manager comments');
          const latest = feedbackRows(await rpc('garage_sheet_feedback', {
            p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version
          }), version);
          feedback = await publicFeedback(csv!, latest);
          feedbackHealth = feedbackSummary(csv!, feedback);
        }
        if (readerRoute && alfort) readerDiagnostic = errorCode;
        let review = parsed ? result.review : mergedReviews(feed.review || [], result.review);
        const reportRows = new Set<number>();
        if (parsed && alfortWrite) {
          const issued = await rpc(alfortProgress ? 'garage_alfort_progress_commands' : 'garage_alfort_completion_commands', {
            p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version,
            p_rows: parsed.rows.map(row => ({ row_number: row.row_number, source_key: row.source_key,
              vin: row.source_key ? row.source.vin : row.source.vin.normalize('NFKC').replace(/[\s\-‐‑‒–—−]/g, ''),
              notes: row.raw.notes, checked: row.source.completed,
              blocked: alfortWrite.blockedRows.has(row.row_number) })),
          });
          if (issued?.version !== version || !Array.isArray(issued.commands) || issued.commands.length > 20
              || (alfortProgress ? !validAlfortProgressCommands(issued.commands) : issued.commands.some((command: any) =>
                !command || typeof command !== 'object' || ['complete', 'generation', 'remove_separator'].some(field => field in command)))
              || !Array.isArray(issued.review) || !Array.isArray(issued.confirmed_rows)
              || issued.confirmed_rows.length !== issued.confirmed || !Number.isSafeInteger(issued.waiting) || issued.waiting < 0
              || new Set(issued.confirmed_rows).size !== issued.confirmed
              || issued.confirmed_rows.some((row: number) => !parsed!.rows.some(item => item.row_number === row
                && (item.source.completed === true || (alfortProgress && item.source.completed === false))))) {
            throw new Error('Unconfirmed ALFORT feedback');
          }
          alfortCommands = issued.commands;
          for (const row of issued.confirmed_rows) reportRows.add(row);
          feedbackHealth = { alfort_reports_confirmed: issued.confirmed, alfort_reports_waiting: issued.waiting };
          review = mergedReviews(issued.review, review);
        } else if (parsed && alfort) {
          // Day-to-day Manager access can resume after the exclusive window.
          // Keep the most recent report review available during read-only polls.
          const pendingReview = (feed.review || []).flatMap((item: any) => {
            const codes = item.reason_codes.filter((code: string) => code.startsWith('ALFORT_REPORT_'));
            const matching = item.source_key && parsed!.rows.filter(row => row.source_key === item.source_key);
            return codes.length && matching?.length === 1
              ? [{ ...item, row_number: matching[0].row_number, reason_codes: codes }] : [];
          });
          review = mergedReviews(pendingReview, review);
          for (const key of ['alfort_reports_confirmed', 'alfort_reports_waiting']) {
            if (Number.isSafeInteger(feed.summary?.[key])) feedbackHealth[key] = feed.summary[key];
          }
        }
        if (reportRows.size) review = review.map(item => reportRows.has(item.row_number)
          ? { ...item, reason_codes: item.reason_codes.filter((code: string) => code !== 'SOURCE_MARKED_COMPLETED') } : item)
          .filter(item => item.reason_codes.length);
        const committed = await rpc('garage_commit_sheet_pull', {
          p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version,
          p_state: durableState, p_summary: parsed ? { ...result.summary, ...feedbackHealth, ...modeSummary } : { ...previousSummary, ...result.summary },
          p_review: review.slice(0, MAX_SAVED_REVIEWS), p_error_code: errorCode
        });
        if (!Number.isInteger(committed?.version) || committed.version <= version) throw new Error('Unconfirmed result');
        if (errorCode) failed++; else checked++;
      } catch {
        // A checkpoint already preserves exact pending UUIDs/payloads across failure.
        // Best-effort release uses only the latest confirmed durable state.
        try { await rpc('garage_commit_sheet_pull', {
          p_source_id: feed.source_id, p_lease_token: feed.lease_token, p_expected_version: version,
          p_state: durableState, p_summary: previousSummary, p_review: feed.review || [], p_error_code: 'SHEET_SYNC_UNAVAILABLE'
        }); } catch { /* Lease expires; next run resumes only persisted state. */ }
        if (readerRoute && alfort) readerDiagnostic = 'SHEET_SYNC_UNAVAILABLE';
        failed++;
      }
    }
    return reply({ status: failed ? 'attention' : 'checked', checked, failed,
      ...(readerAlfort ? {
        // An empty array short-circuits the installed writer. Never attach
        // vehicle choices or derive this literal from database feedback.
        ...(alfortWriteRequested && !failed ? { protocol: input.protocol, mode: 'read_write',
          diagnostic: 'ALFORT_WRITE_WINDOW', alfort_commands: alfortCommands } : {
          ...(feedbackRequested && !failed ? { protocol: 'feedback_v1', feedback: [] }
            : { protocol: completeSnapshot ? input.protocol : ALFORT_PROFILE }),
          mode: 'read_only', diagnostic: readerProfileError || readerDiagnostic || 'ALFORT_READ_ONLY',
        }) }
        : readerProfileError ? { diagnostic: readerProfileError }
        : feedbackRequested && !failed ? { protocol: 'feedback_v1', feedback,
          vehicle_choices: managerVehicleChoices.map(model => model.label) } : {}) },
    readerProfileError ? 409 : failed && !checked ? 503 : 200);
  };
}
