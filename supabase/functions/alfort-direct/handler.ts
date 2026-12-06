import { generateCredential, googleAccessToken, isGoogleServiceAccountEmail } from './auth.ts';
import { syncSheet } from './sheet.ts';
import { ownerGuardConfig } from './owner-guard.ts';

const primary = '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
const service = 'garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bookId = /^[A-Za-z0-9_-]{10,128}$/;
const safeCode = /^(?:google|sheet|alfort|direct|probe)_[a-z0-9_]{1,63}$/;
const probeKey = '2026-12-06|TEST0000000000011';
const probeBase = 'Оставить ключи';
const probeReport = '[Garage ALFORT G-000011]\nАндрей - Зона маникюра\n[/Garage ALFORT]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Synthetic acceptance write. The target must be an operator-pinned copy and
 * the row must carry its exact fixture identity. It has no application order.
 */
function probeCommand(rows: unknown) {
  if (!Array.isArray(rows)) throw new Error('probe_missing_rows');
  const found = rows.filter(r => r?.source_key === probeKey);
  if (found.length !== 1 || found[0].blocked || found[0].row_number !== 11) throw new Error('probe_wrong_fixture');
  const row = found[0];
  const withReport = probeBase + '\n\n' + probeReport;
  if (row.checked === true && row.notes === withReport) return { commands: [] };
  if (row.checked !== false || (row.notes !== probeBase && row.notes !== withReport)) throw new Error('probe_wrong_fixture');
  return { commands: [{
    row_number: 11,
    source_key: probeKey,
    order_number: 'G-000011',
    block: probeReport,
    previous_block: row.notes === withReport ? probeReport : null,
    complete: row.notes === withReport,
    remove_separator: false,
    generation: crypto.randomUUID(),
  }] };
}

export function createDirectHandler({ supabaseUrl, serviceRoleKey, fetchImpl = fetch }: {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}) {
  const base = new URL(supabaseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
      base.search || base.hash || !serviceRoleKey) throw new Error('direct_invalid_config');
  const response = (status: number) => new Response(null, {
    status, headers: { 'Cache-Control': 'no-store' },
  });
  async function requestRpc(endpoint: 'garage_alfort_direct' | 'garage_alfort_direct_owner_guard', payload: Record<string, unknown>) {
    const result = await fetchImpl(base.origin + '/rest/v1/rpc/' + endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + serviceRoleKey,
        apikey: serviceRoleKey,
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(payload),
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new Error('direct_database_error');
    }
    return await result.json();
  }
  const rpc = (action: string, token: string, data: Record<string, unknown> = {}) =>
    requestRpc('garage_alfort_direct', { p_action: action, p_token: token, p_data: data });
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST' || !request.body) return response(405);
    let ticket: string;
    try {
      const reader = request.body.getReader();
      let raw = '';
      let bytes = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 120) {
          await reader.cancel();
          return response(400);
        }
        raw += decoder.decode(part.value, { stream: true });
      }
      const body = JSON.parse(raw + decoder.decode());
      if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body.ticket !== 'string' ||
          !uuid.test(body.ticket)) return response(400);
      ticket = body.ticket;
    } catch { return response(400); }
    let worker: string | undefined;
    try {
      const job = await rpc('claim', ticket);
      if (job === null) return response(204);
      if (!isRecord(job) || typeof job.worker !== 'string' || !uuid.test(job.worker) ||
          job.worker === ticket) throw new Error('direct_invalid_claim');
      worker = job.worker;
      const call = (action: string, data: Record<string, unknown> = {}) => rpc(action, job.worker as string, data);
      if (!isGoogleServiceAccountEmail(job.service_email) || job.service_email !== service ||
          typeof job.owner_email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(job.owner_email) ||
          job.gid !== '1349432906' || typeof job.book !== 'string' || !bookId.test(job.book) ||
          !['provision', 'probe', 'sync'].includes(String(job.kind)) ||
          (job.kind === 'probe' ? job.book === primary : job.book !== primary)) throw new Error('direct_invalid_target');

      let updated = 0;
      if (job.kind === 'provision') {
        if (await call('provision', await generateCredential()) !== true) throw new Error('direct_provision_failed');
      } else {
        const credential = await call('credential');
        if (!isRecord(credential) || typeof credential.private_key !== 'string') throw new Error('direct_missing_credential');
        const token = await googleAccessToken(job.service_email, credential.private_key, fetchImpl);
        const ownerGuard = job.kind === 'sync' ? ownerGuardConfig(await requestRpc('garage_alfort_direct_owner_guard', {
          p_worker: worker,
        })) : undefined;
        updated = await syncSheet({
          kind: job.kind as 'probe' | 'sync', book: job.book, gid: job.gid,
          owner_email: job.owner_email, service_email: job.service_email, journal: job.journal, ownerGuard,
        }, token, job.kind === 'probe' ? (action, data) => {
          if (action === 'prepare') return Promise.resolve(probeCommand(data.rows));
          // Server-side journaling remains active on the isolated copy. The
          // synthetic fixture has no corresponding Supabase order.
          if (['dispatch', 'ack', 'reject'].includes(action)) return call('journal', { journal: data.journal });
          return call(action, data);
        } : call, fetchImpl);
      }
      if (await call('finish', { ok: true, updated, code: 'direct_ok' }) !== true) throw new Error('direct_finish_failed');
      return response(204);
    } catch (error) {
      if (worker) {
        const message = error instanceof Error ? error.message : '';
        const code = safeCode.test(message) ? message : 'direct_worker_failed';
        try { await rpc('finish', worker, { ok: false, updated: 0, code }); } catch { /* Retain the database fence. */ }
      }
      return response(503);
    }
  };
}
