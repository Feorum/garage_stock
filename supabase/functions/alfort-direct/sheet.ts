import { invokeOwnerGuard, type OwnerGuard } from './owner-guard.ts';

const PRIMARY = '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
const GID = '1349432906';
const TITLE = 'Оклейка';
const MARKER = 'Garage ALFORT direct temporary write ';
const LEGACY_MARKER = 'Garage ALFORT temporary write ';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
const KEY = /^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEADER = ['Столбец 1', 'День', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет',
  'Оклейка', 'Тонировка', 'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'];
const PROPERTIES = 'properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))';
const PROTECTIONS = 'protectedRanges(protectedRangeId,range,namedRangeId,tableId,description,warningOnly,editors,requestingUserCanEdit,unprotectedRanges)';
const GRID = 'data(startRow,startColumn,rowData(values(formattedValue,effectiveValue,userEnteredValue,note,effectiveFormat(numberFormat),dataValidation,textFormatRuns,chipRuns,hyperlink)))';

// Google API records are validated at the points where their shapes matter.
type Json = Record<string, any>;
type Job = { book: string; gid: string; owner_email: string; service_email: string; kind: string; journal: unknown; ownerGuard?: OwnerGuard };
type Rpc = (action: string, data: Record<string, unknown>) => Promise<any>;
type Observation = { row_number: number; vin: string; source_key: string | null; notes: string; checked: boolean | null; blocked: boolean };
type Command = {
  row_number: number; source_key: string; order_number: string; block: string;
  previous_block: string | null; complete: boolean; generation: string; remove_separator?: boolean;
};
type Evidence = { row_number: number; generation: string; before_hash: string; after_hash: string };
type Journal = { nonce: string; id: number; phase: 'adding' | 'protected' | 'dispatched' | 'settled' | 'releasing';
  identity_hash?: string; rows?: Evidence[] };
type Row = { observation: Observation; cells: Json[] };
type Snapshot = { rows: Row[]; identity: string; protections: Json[] };
type Dimensions = { rows: number; columns: number };

function object(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function list(value: unknown): any[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('sheet_invalid_response');
  return value;
}

function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!object(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

async function hash(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function display(cell: Json): string {
  return typeof cell.formattedValue === 'string' ? cell.formattedValue : '';
}

function nativeDate(cell: Json): string | null {
  const serial = cell.effectiveValue?.numberValue;
  if (cell.effectiveFormat?.numberFormat?.type !== 'DATE' || !Number.isFinite(serial)) return null;
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000);
  const year = date.getUTCFullYear();
  return year >= 1000 && year <= 9999 ? date.toISOString().slice(0, 10) : null;
}

function day(cell: Json): string | null {
  if (cell.effectiveFormat?.numberFormat?.type === 'DATE' && typeof cell.effectiveValue?.numberValue === 'number') {
    return nativeDate(cell);
  }
  const input = display(cell).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  const dot = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(input);
  if (!iso && !dot) return null;
  const y = Number(iso?.[1] ?? dot?.[3]), m = Number(iso?.[2] ?? dot?.[2]), d = Number(iso?.[3] ?? dot?.[1]);
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 1000 && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? date.toISOString().slice(0, 10) : null;
}

function possibleVin(text: unknown): string {
  if (typeof text !== 'string') return '';
  const vin = text.toUpperCase().normalize('NFKC').replace(/[\s\-‐‑‒–—−]/g, '');
  return VIN.test(vin) ? vin : '';
}

function stableIdentity(cell: Json): boolean {
  const input = cell.userEnteredValue ?? {}, result = cell.effectiveValue ?? {};
  const literal = typeof input.stringValue === 'string' || Number.isFinite(input.numberValue) || typeof input.boolValue === 'boolean';
  return ((literal && Object.keys(input).length === 1) || (!Object.keys(input).length && !display(cell))) &&
    canonical(input) === canonical(result);
}

function occupied(cell: Json, beyond: boolean): boolean {
  if (beyond && !display(cell).trim() && [cell.userEnteredValue, cell.effectiveValue].every(value =>
    !value || !Object.keys(value).length || (typeof value.stringValue === 'string' && !value.stringValue.trim()))) return false;
  return !!(Object.keys(cell.userEnteredValue ?? {}).length || Object.keys(cell.effectiveValue ?? {}).length || display(cell));
}

function dimensions(sheet: Json, job: Job): Dimensions {
  const p = sheet.properties, g = p?.gridProperties;
  if (p?.sheetId !== Number(job.gid) || p?.title !== TITLE || p?.sheetType !== 'GRID' || !g ||
    !Number.isInteger(g.rowCount) || g.rowCount < 2 || g.rowCount > 5000 ||
    !Number.isInteger(g.columnCount) || g.columnCount < 12 || g.columnCount > 26) throw new Error('sheet_invalid_layout');
  return { rows: g.rowCount, columns: g.columnCount };
}

function overlapsIdentityOutput(merge: Json, index: number, grid: Dimensions): boolean {
  return index >= (merge.startRowIndex ?? 0) && index < (merge.endRowIndex ?? grid.rows) &&
    [0, 4, 8, 11].some(col => col >= (merge.startColumnIndex ?? 0) && col < (merge.endColumnIndex ?? grid.columns));
}

function writable(cells: Json[]): boolean {
  const [a, e, i, l] = [cells[0], cells[4], cells[8], cells[11]];
  const checkbox = i.dataValidation?.condition;
  const note = l.userEnteredValue ?? {};
  const noteValue = l.effectiveValue ?? {};
  const literalText = (cell: Json) => typeof cell.userEnteredValue?.stringValue === 'string' &&
    cell.userEnteredValue.stringValue === display(cell) && stableIdentity(cell);
  return (literalText(a) || (Number.isInteger(a.userEnteredValue?.numberValue) && stableIdentity(a) && !!nativeDate(a))) &&
    literalText(e) && checkbox?.type === 'BOOLEAN' && !list(checkbox.values).length &&
    typeof i.userEnteredValue?.boolValue === 'boolean' && stableIdentity(i) &&
    !l.dataValidation && !list(l.textFormatRuns).length && !list(l.chipRuns).length && !l.hyperlink &&
    (literalText(l) || (!Object.keys(note).length && !Object.keys(noteValue).length && !display(l)));
}

function parseSnapshot(sheet: Json, grid: Dimensions, job: Job): Snapshot {
  if (canonical(dimensions(sheet, job)) !== canonical(grid)) throw new Error('sheet_invalid_layout');
  const blocks = list(sheet.data);
  if (blocks.length !== 1 || (blocks[0].startRow ?? 0) !== 0 || (blocks[0].startColumn ?? 0) !== 0) {
    throw new Error('sheet_incomplete_grid');
  }
  const result = list(blocks[0].rowData);
  if (result.length < 2 || result.length > grid.rows) throw new Error('sheet_incomplete_grid');
  const merges = list(sheet.merges);
  const rows: Row[] = [];
  const identities: Json[][] = [];
  const counts = new Map<string, number>();
  const ambiguous = new Set<string>();
  let allLiteral = true;
  let usedRows = 2;
  for (const [index, raw] of result.entries()) {
    if (!object(raw)) throw new Error('sheet_invalid_response');
    const values = list(raw.values);
    if (values.length > grid.columns || values.some(cell => !object(cell))) throw new Error('sheet_invalid_layout');
    if (values.slice(12).some(cell => occupied(cell, true))) throw new Error('sheet_invalid_layout');
    const cells = Array.from({ length: 12 }, (_, column) => values[column] ?? {});
    if (index < 2) {
      const match = HEADER.every((header, col) => display(cells[col]).normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
        === (index === 0 ? 'столбец ' + (col + 1) : header.toLowerCase()));
      if (!match) throw new Error('sheet_invalid_layout');
      continue;
    }
    const a = cells[0], e = cells[4], i = cells[8], l = cells[11];
    if ([a, e].some(cell => cell.effectiveValue?.errorValue ||
      /^#(?:REF!|N\/A|VALUE!|ERROR!|NAME\?|DIV\/0!|NUM!|NULL!)/i.test(display(cell).trim()))) {
      throw new Error('sheet_incomplete_grid');
    }
    for (const cell of [cells[6], cells[7]]) {
      if (cell.note !== undefined && typeof cell.note !== 'string') throw new Error('sheet_invalid_response');
    }
    identities.push([a, e]);
    allLiteral &&= stableIdentity(a) && stableIdentity(e);
    const vinText = display(e).trim().toUpperCase();
    const vin = possibleVin(vinText) || possibleVin(e.effectiveValue?.stringValue) || possibleVin(e.userEnteredValue?.stringValue);
    const date = day(a);
    const sourceKey = VIN.test(vinText) && date ? date + '|' + vinText : null;
    const alternatives = [possibleVin(e.effectiveValue?.stringValue), possibleVin(e.userEnteredValue?.stringValue)];
    for (const alternative of alternatives) if (alternative && (!sourceKey || alternative !== vin)) ambiguous.add(alternative);
    if (!sourceKey && vin) ambiguous.add(vin);
    if (sourceKey) counts.set(sourceKey, (counts.get(sourceKey) ?? 0) + 1);
    if (cells.some(cell => occupied(cell, false)) || cells[6].note || cells[7].note) usedRows = index + 1;
    rows.push({ cells, observation: {
      row_number: index + 1, vin, source_key: sourceKey, notes: display(l),
      checked: typeof i.effectiveValue?.boolValue === 'boolean' ? i.effectiveValue.boolValue : null,
      blocked: !writable(cells) || merges.some(merge => overlapsIdentityOutput(merge, index, grid)),
    } });
  }
  while (identities.length && identities.at(-1)?.every(cell => !Object.keys(cell).length)) identities.pop();
  rows.length = usedRows - 2;
  for (const { observation: item } of rows) {
    item.blocked ||= !allLiteral || ambiguous.has(item.vin) || (!!item.source_key && counts.get(item.source_key) !== 1);
  }
  return { rows, identity: canonical([grid, identities]), protections: list(sheet.protectedRanges) };
}

function blockValid(block: unknown, orderNumber: string): block is string {
  if (typeof block !== 'string' || block.length > 20000) return false;
  if (!block.startsWith('[Garage ALFORT ' + orderNumber + ']\n') || !block.endsWith('\n[/Garage ALFORT]')) {
    return block.includes(' - ') && block.trim() === block && !/[\[\]\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(block);
  }
  return !/\[\/?Garage ALFORT/.test(block.split('\n').slice(1, -1).join('\n'));
}

function parseCommands(result: unknown): Command[] {
  if (!object(result) || !Array.isArray(result.commands) || result.commands.length > 20) throw new Error('alfort_invalid_commands');
  const rows = new Set<number>(), keys = new Set<string>(), generations = new Set<string>();
  for (const item of result.commands) {
    if (!object(item) || !Number.isInteger(item.row_number) || item.row_number < 3 || item.row_number > 5000 ||
      typeof item.source_key !== 'string' || !KEY.test(item.source_key) ||
      typeof item.order_number !== 'string' || !/^G-\d{6,}$/.test(item.order_number) ||
      typeof item.complete !== 'boolean' || typeof item.generation !== 'string' || !UUID.test(item.generation) ||
      !(item.previous_block === null || blockValid(item.previous_block, item.order_number)) ||
      Object.keys(item).some(key => !['row_number', 'source_key', 'order_number', 'block', 'previous_block',
        'complete', 'generation', 'remove_separator'].includes(key)) ||
      rows.has(item.row_number) || keys.has(item.source_key) || generations.has(item.generation)) {
      throw new Error('alfort_invalid_commands');
    }
    const undo = item.block === '' && !item.complete && item.previous_block !== null;
    if (undo ? typeof item.remove_separator !== 'boolean'
      : !blockValid(item.block, item.order_number) || ![false, undefined].includes(item.remove_separator)) {
      throw new Error('alfort_invalid_commands');
    }
    rows.add(item.row_number);
    keys.add(item.source_key);
    generations.add(item.generation);
  }
  return result.commands;
}

function nextNote(note: string, command: Command): string | null {
  const marker = /\[\/?Garage ALFORT/;
  const previous = command.previous_block;
  const plain = command.block !== '' && !command.block.startsWith('[Garage ALFORT ');
  if (previous === null) {
    const next = (note ? note + (plain ? ', ' : '\n\n') : '') + command.block;
    return !marker.test(note) && !(plain && note.includes(command.block)) && next.length <= 50000 ? next : null;
  }
  const start = note.indexOf(previous), end = start + previous.length;
  if (start < 0 || note.indexOf(previous, start + 1) !== -1) return null;
  let prefix = note.slice(0, start);
  const suffix = note.slice(end);
  const priorPlain = !previous.startsWith('[Garage ALFORT ');
  if ((prefix && !prefix.endsWith('\n') && !(priorPlain && prefix.endsWith(', '))) ||
      (suffix && !suffix.startsWith('\n') && !(priorPlain && suffix.startsWith(', '))) ||
      marker.test(prefix + suffix) ||
      (plain && (prefix.includes(command.block) || suffix.includes(command.block)))) return null;
  if (command.remove_separator) {
    if (!prefix.endsWith('\n\n') && !(priorPlain && prefix.endsWith(', '))) return null;
    prefix = prefix.slice(0, -2);
  }
  const next = prefix + command.block + suffix;
  return next.length <= 50000 ? next : null;
}

function rowFor(snapshot: Snapshot, command: Command) {
  const row = snapshot.rows[command.row_number - 3];
  return row && !row.observation.blocked && row.observation.source_key === command.source_key &&
    !(command.previous_block === null && row.observation.checked) ? row : null;
}

function rowImage(row: Row, checked = row.observation.checked, notes = row.observation.notes): string {
  return canonical([row.observation.source_key, row.cells.map((cell, index) => {
    if (index !== 8 && index !== 11) return cell;
    const { userEnteredValue, effectiveValue, formattedValue, ...format } = cell;
    return [format, index === 8 ? checked : notes];
  })]);
}

function readJournal(input: unknown): Journal | null {
  if (input === null || input === undefined) return null;
  if (!object(input) || !UUID.test(input.nonce) || !Number.isInteger(input.id) || input.id < 1 ||
    input.id > 2147483647 || !['adding', 'protected', 'dispatched', 'settled', 'releasing'].includes(input.phase)) {
    throw new Error('alfort_invalid_journal');
  }
  if (input.phase === 'dispatched' || input.rows !== undefined || input.identity_hash !== undefined) {
    if (!HEX.test(input.identity_hash) || !Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > 20 ||
      new Set(input.rows.map((row: Json) => row?.row_number)).size !== input.rows.length ||
      input.rows.some((row: Json) => !object(row) || !Number.isInteger(row.row_number) || row.row_number < 3 ||
        row.row_number > 5000 || !UUID.test(row.generation) || !HEX.test(row.before_hash) ||
        !HEX.test(row.after_hash) || row.before_hash === row.after_hash)) throw new Error('alfort_invalid_journal');
  }
  return input as Journal;
}

class DefinitiveGoogleRejection extends Error {
  constructor() { super('google_sheets_rejected'); }
}

async function boundedJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('google_invalid_response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > 32 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('google_invalid_response');
    }
    chunks.push(decoder.decode(part.value, { stream: true }));
  }
  return JSON.parse(chunks.join('') + decoder.decode());
}

function google(job: Job, token: string, fetchImpl: typeof fetch) {
  const sheetUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(job.book);
  const driveUrl = 'https://www.googleapis.com/drive/v3/';
  async function request(url: string, body?: unknown): Promise<Json> {
    try {
      const response = await fetchImpl(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        redirect: 'error', signal: AbortSignal.timeout(12000), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await boundedJson(response);
      const rejected = new Map([[400, 'INVALID_ARGUMENT'], [401, 'UNAUTHENTICATED'], [403, 'PERMISSION_DENIED'],
        [404, 'NOT_FOUND'], [429, 'RESOURCE_EXHAUSTED']]);
      if (body !== undefined && rejected.has(response.status) && value?.error?.code === response.status &&
        value.error.status === rejected.get(response.status) && typeof value.error.message === 'string') {
        throw new DefinitiveGoogleRejection();
      }
      if (response.status !== 200 || !object(value)) throw new Error();
      return value;
    } catch (error) {
      if (error instanceof DefinitiveGoogleRejection) throw error;
      throw new Error(body === undefined ? 'google_read_failed' : 'google_mutation_uncertain');
    }
  }

  return {
    async owner() {
      const fields = 'id,mimeType,trashed,ownedByMe,driveId,owners(emailAddress),capabilities(canEdit)';
      const query = new URLSearchParams({ fields, supportsAllDrives: 'true' });
      const info = await request(driveUrl + 'files/' + encodeURIComponent(job.book) + '?' + query);
      if (info.id !== job.book || info.mimeType !== 'application/vnd.google-apps.spreadsheet' || info.trashed !== false ||
        info.ownedByMe !== false || info.driveId || info.capabilities?.canEdit !== true || !Array.isArray(info.owners) ||
        info.owners.length !== 1 || info.owners[0]?.emailAddress?.toLowerCase() !== job.owner_email) {
        throw new Error('google_ownership_unconfirmed');
      }
    },
    async principal() {
      const info = await request(driveUrl + 'about?' + new URLSearchParams({ fields: 'user(emailAddress)' }));
      if (info.user?.emailAddress?.toLowerCase() !== job.service_email) throw new Error('google_principal_unconfirmed');
    },
    async metadata() {
      const value = await request(sheetUrl + '?' + new URLSearchParams({ fields: 'spreadsheetId,sheets(' + PROPERTIES + ',' + PROTECTIONS + ')' }));
      const sheets = list(value.sheets);
      const matches = sheets.filter(sheet => sheet.properties?.sheetId === Number(job.gid));
      if (value.spreadsheetId !== job.book || matches.length !== 1) throw new Error('sheet_invalid_layout');
      return { grid: dimensions(matches[0], job), protections: list(matches[0].protectedRanges),
        otherProtections: sheets.filter(sheet => sheet !== matches[0]).flatMap(sheet => list(sheet.protectedRanges)) };
    },
    async snapshot(grid: Dimensions) {
      const query = new URLSearchParams({
        ranges: "'" + TITLE + "'!A1:" + String.fromCharCode(64 + grid.columns) + grid.rows,
        fields: 'spreadsheetId,sheets(' + PROPERTIES + ',' + PROTECTIONS + ',merges,' + GRID + ')',
      });
      const value = await request(sheetUrl + '?' + query);
      if (value.spreadsheetId !== job.book || !Array.isArray(value.sheets) || value.sheets.length !== 1) {
        throw new Error('sheet_incomplete_grid');
      }
      return parseSnapshot(value.sheets[0], grid, job);
    },
    async batch(requests: Json[]) {
      const result = await request(sheetUrl + ':batchUpdate', { requests });
      if (result.spreadsheetId !== job.book || !Array.isArray(result.replies) || result.replies.length !== requests.length) {
        throw new Error('google_mutation_uncertain');
      }
      return result.replies;
    },
  };
}

function description(journal: Journal) {
  return MARKER + journal.nonce;
}

function matchingMarker(item: Json, journal: Journal) {
  return item.protectedRangeId === journal.id || item.description === description(journal);
}

function ownProtection(protections: Json[], job: Job, journal: Journal): Json | null {
  const candidates = protections.filter(item => matchingMarker(item, journal));
  if (!candidates.length) return null;
  const item = candidates[0];
  const editors = item.editors;
  const users = list(editors?.users);
  if (candidates.length !== 1 || item.protectedRangeId !== journal.id || item.description !== description(journal) ||
    !object(item.range) || item.range.sheetId !== Number(job.gid) || Object.keys(item.range).length !== 1 ||
    item.requestingUserCanEdit !== true || (item.warningOnly !== false && item.warningOnly !== undefined) ||
    item.namedRangeId || item.tableId || list(item.unprotectedRanges).length ||
    !object(editors) || (editors.domainUsersCanEdit !== false && editors.domainUsersCanEdit !== undefined) ||
    list(editors.groups).length || users.some(user => typeof user !== 'string' ||
      ![job.owner_email, job.service_email].includes(user.toLowerCase())) ||
    (job.ownerGuard && !users.some(user => user.toLowerCase() === job.service_email))) throw new Error('alfort_protection_uncertain');
  return item;
}

function unrelatedWindow(item: Json, journal?: Journal): boolean {
  if (journal && matchingMarker(item, journal)) return false;
  return (object(item.range) && Object.keys(item.range).length === 1) ||
    (typeof item.description === 'string' && (item.description.startsWith(LEGACY_MARKER) || item.description.startsWith(MARKER)));
}

function requireProtection(snapshot: Snapshot, job: Job, journal: Journal) {
  if (!ownProtection(snapshot.protections, job, journal) || snapshot.protections.some(item => unrelatedWindow(item, journal))) {
    throw new Error('alfort_protection_uncertain');
  }
}

function observations(snapshot: Snapshot) {
  return snapshot.rows.map(row => row.observation);
}

function updateCell(job: Job, row: number, columnIndex: number, value?: Json) {
  return { updateCells: {
    start: { sheetId: Number(job.gid), rowIndex: row - 1, columnIndex },
    rows: [{ values: [value ? { userEnteredValue: value } : {}] }],
    fields: 'userEnteredValue',
  } };
}

async function run(job: Job, accessToken: string, rpc: Rpc, fetchImpl: typeof fetch): Promise<number> {
  const api = google(job, accessToken, fetchImpl);
  const protectAsOwner = async (action: 'protect' | 'release', journal: Journal) => {
    if (!job.ownerGuard) throw new Error('alfort_guard_config_invalid');
    if (!await invokeOwnerGuard(job.ownerGuard, {
      action, book: job.book, gid: job.gid, nonce: journal.nonce, id: journal.id,
    }, fetchImpl)) throw new DefinitiveGoogleRejection();
  };
  const call = async (action: string, data: Record<string, unknown>) => {
    try { return await rpc(action, data); }
    catch { throw new Error('alfort_database_uncertain'); }
  };
  const save = async (journal: Journal | null) => {
    if (await call('journal', { journal }) !== true) throw new Error('alfort_journal_unconfirmed');
  };
  const currentMarker = async (journal: Journal) => {
    const { protections, otherProtections } = await api.metadata();
    if (otherProtections.some(item => matchingMarker(item, journal))) throw new Error('alfort_protection_uncertain');
    return ownProtection(protections, job, journal);
  };

  const release = async (journal: Journal) => {
    const own = await currentMarker(journal);
    const releasing: Journal = { ...journal, phase: 'releasing' };
    if (job.ownerGuard) {
      if (journal.phase !== 'releasing') await save(releasing);
      // Reconcile both the Google protection and the owner's durable journal.
      // A repeated signed release can adopt an already absent protection.
      await protectAsOwner('release', releasing);
      if (await currentMarker(releasing)) throw new Error('alfort_release_uncertain');
      await save(null);
      return;
    }
    if (!own) {
      if (journal.phase !== 'releasing') await save(releasing);
      await save(null);
      return;
    }
    if (journal.phase === 'releasing') throw new Error('alfort_release_uncertain');
    await save(releasing);
    try {
      await api.batch([{ deleteProtectedRange: { protectedRangeId: journal.id } }]);
    } catch (error) {
      if (await currentMarker(journal)) throw new Error(error instanceof DefinitiveGoogleRejection
        ? 'alfort_release_rejected' : 'alfort_release_uncertain');
      await save(null);
      return;
    }
    if (await currentMarker(journal)) throw new Error('alfort_release_uncertain');
    await save(null);
  };

  const settleWrite = async (snapshot: Snapshot, journal: Journal) => {
    requireProtection(snapshot, job, journal);
    if (!journal.rows || journal.identity_hash !== await hash(snapshot.identity) ||
      !(await Promise.all(journal.rows.map(async entry => {
        const row = snapshot.rows[entry.row_number - 3];
        return row && !row.observation.blocked && await hash(rowImage(row)) === entry.after_hash;
      }))).every(Boolean)) throw new Error('alfort_write_uncertain');
    const settled: Journal = { ...journal, phase: 'settled' };
    if (await call('ack', { rows: observations(snapshot), journal: settled }) !== true) throw new Error('alfort_ack_unconfirmed');
    await release(settled);
    return journal.rows.length;
  };

  await api.principal();
  await api.owner();
  const previous = readJournal(job.journal);
  if (previous) {
    if (previous.phase === 'dispatched') {
      const { grid } = await api.metadata();
      return await settleWrite(await api.snapshot(grid), previous);
    }
    if (previous.phase === 'adding') {
      if (job.ownerGuard && !await currentMarker(previous)) {
        try { await protectAsOwner('protect', previous); }
        catch (error) {
          if (!(error instanceof DefinitiveGoogleRejection) || await currentMarker(previous)) throw error;
          await save(null);
          return 0;
        }
      }
      if (!await currentMarker(previous)) throw new Error('alfort_add_uncertain');
      const held: Journal = { ...previous, phase: 'protected' };
      await save(held);
      await release(held);
    } else await release(previous);
    return 0;
  }

  const metadata = await api.metadata();
  const initial = await api.snapshot(metadata.grid);
  const commands = parseCommands(await call('prepare', { rows: observations(initial) }));
  if (!commands.some(command => {
    const row = rowFor(initial, command);
    if (!row) return false;
    const note = nextNote(row.observation.notes, command);
    return note !== null && (note !== row.observation.notes || (command.complete && !row.observation.checked));
  })) return 0;
  if (initial.protections.some(item => unrelatedWindow(item))) throw new Error('alfort_other_protection');

  const nonce = crypto.randomUUID();
  const adding: Journal = { phase: 'adding', nonce, id: 1 + parseInt(nonce.slice(0, 8), 16) % 2147483647 };
  if ([...metadata.protections, ...metadata.otherProtections].some(item => matchingMarker(item, adding))) {
    throw new Error('alfort_protection_collision');
  }
  await save(adding);
  try {
    if (job.ownerGuard) await protectAsOwner('protect', adding);
    else {
      const replies = await api.batch([{ addProtectedRange: { protectedRange: {
        protectedRangeId: adding.id, range: { sheetId: Number(job.gid) }, description: description(adding),
        warningOnly: false, editors: { users: [job.service_email, job.owner_email], domainUsersCanEdit: false },
      } } }]);
      if (replies[0]?.addProtectedRange?.protectedRange?.protectedRangeId !== adding.id) throw new Error('alfort_add_uncertain');
    }
  } catch (error) {
    if (error instanceof DefinitiveGoogleRejection) {
      if (job.ownerGuard && await currentMarker(adding)) throw new Error('alfort_add_uncertain');
      await save(null);
      throw error;
    }
    if (!await currentMarker(adding)) throw new Error('alfort_add_uncertain');
  }

  const held: Journal = { ...adding, phase: 'protected' };
  await save(held);
  // A failure after beginning dispatch leaves the journal for recovery. A
  // transport failure cannot distinguish an unissued command from a commit.
  let canRelease = true;
  let updateCount = 0;
  try {
    const first = await api.snapshot(metadata.grid);
    requireProtection(first, job, held);
    await api.owner();
    const second = await api.snapshot(metadata.grid);
    requireProtection(second, job, held);
    if (initial.identity !== first.identity || first.identity !== second.identity) throw new Error('alfort_identity_changed');

    const changes: Command[] = [], writes: Json[] = [], evidence: Evidence[] = [];
    for (const command of commands) {
      const before = rowFor(initial, command), middle = rowFor(first, command), current = rowFor(second, command);
      if (!before || !middle || !current || canonical(before.cells) !== canonical(middle.cells) ||
        canonical(middle.cells) !== canonical(current.cells)) continue;
      const { notes, checked } = current.observation;
      const next = nextNote(notes, command);
      if (next === null || checked === null || (next === notes && (checked || !command.complete))) continue;
      changes.push(command);
      if (command.complete && !checked) writes.push(updateCell(job, command.row_number, 8, { boolValue: true }));
      if (next !== notes) writes.push(updateCell(job, command.row_number, 11, next ? { stringValue: next } : undefined));
      evidence.push({ row_number: command.row_number, generation: command.generation,
        before_hash: await hash(rowImage(current)), after_hash: await hash(rowImage(current, checked || command.complete, next)) });
    }
    if (!changes.length) return 0;
    const dispatched: Journal = { ...held, phase: 'dispatched', identity_hash: await hash(second.identity), rows: evidence };
    canRelease = false;
    const authorized = await call('dispatch', { commands: changes, journal: dispatched });
    if (authorized !== true) {
      canRelease = authorized === false;
      throw new Error('alfort_dispatch_unconfirmed');
    }
    try { await api.batch(writes); }
    catch (error) {
      if (error instanceof DefinitiveGoogleRejection) {
        const settled: Journal = { ...dispatched, phase: 'settled' };
        if (await call('reject', { journal: settled }) !== true) throw new Error('alfort_reject_unconfirmed');
        await release(settled);
        throw error;
      }
      // The exact protected postimage below may prove that Google accepted a
      // request despite the missing response. A preimage never proves failure.
    }
    updateCount = await settleWrite(await api.snapshot(metadata.grid), dispatched);
  } finally {
    if (canRelease) await release(held);
  }
  return updateCount;
}

export async function syncSheet(input: Job, accessToken: string, rpc: Rpc, fetchImpl = fetch): Promise<number> {
  if (!input || input.gid !== GID || !/^[A-Za-z0-9_-]{10,128}$/.test(input.book) ||
    (input.kind === 'sync' ? input.book !== PRIMARY : input.kind !== 'probe' || input.book === PRIMARY) ||
    !EMAIL.test(input.owner_email) || !EMAIL.test(input.service_email) ||
    input.owner_email.toLowerCase() === input.service_email.toLowerCase() || !accessToken) throw new Error('alfort_invalid_target');
  const job = { ...input, owner_email: input.owner_email.toLowerCase(), service_email: input.service_email.toLowerCase() };
  try { return await run(job, accessToken, rpc, fetchImpl); }
  catch (error) {
    if (error instanceof Error && /^(?:google|sheet|alfort)_[a-z0-9_]+$/.test(error.message)) throw error;
    throw new Error('alfort_worker_failed');
  }
}
