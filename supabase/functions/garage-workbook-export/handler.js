const month = '2026-12';
const tokenHeader = 'x-garage-export-token';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const projectHost = /^([a-z0-9]{20})\.supabase\.co$/;
const responseHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
};

function send(body, status, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...responseHeaders, ...extra } });
}

function tokenShape(token) {
  let invalid = token.length ^ 64;
  for (let index = 0; index < 64; index++) {
    const code = token.charCodeAt(index);
    invalid |= 1 ^ ((Number(code >= 48) & Number(code <= 57)) | (Number(code >= 97) & Number(code <= 102)));
  }
  return invalid === 0;
}

async function digest(token) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function projectConfig(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const host = projectHost.exec(url.hostname);
    if (!host || url.protocol !== 'https:' || url.port || url.username || url.password || url.pathname !== '/'
      || url.search || url.hash) return null;
    return { projectRef: host[1], rpcUrl: `${url.origin}/rest/v1/rpc/garage_xlsx_december_snapshot` };
  } catch {
    return null;
  }
}

function isBoundSnapshot(value, projectRef) {
  return value?.project_ref === projectRef && value.month === month
    && typeof value.installation_id === 'string' && uuid.test(value.installation_id)
    && typeof value.owner_uuid === 'string' && uuid.test(value.owner_uuid)
    && value.snapshot?.month === month
    && ['visits', 'acts', 'receipts', 'payouts'].every(key => Array.isArray(value.snapshot[key]));
}

async function emptyBody(request) {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && contentLength !== '0') return false;
  if (request.body === null) return true;
  const reader = request.body.getReader();
  let expired = false;
  const deadline = setTimeout(() => { expired = true; void reader.cancel().catch(() => {}); }, 1000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return !expired;
      if (value.byteLength) return false;
    }
  } catch {
    return false;
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createWorkbookExport({ supabaseUrl, serviceRoleKey, fetchImpl = fetch }) {
  const project = projectConfig(supabaseUrl);
  return async request => {
    if (request.method !== 'POST') return send({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const token = request.headers.get(tokenHeader) ?? '';
    if (!tokenShape(token)) return send({ error: 'unauthorized' }, 401);
    if (new URL(request.url).search || !(await emptyBody(request))) return send({ error: 'invalid_request' }, 400);
    if (!project || !serviceRoleKey) return send({ error: 'export_unavailable' }, 503);

    try {
      const response = await fetchImpl(project.rpcUrl, {
        method: 'POST',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_token_hash: await digest(token) }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        if ((response.status === 401 || response.status === 403) && result?.code === '42501') {
          return send({ error: 'unauthorized' }, 401);
        }
        return send({ error: 'export_unavailable' }, 502);
      }
      const value = await response.json();
      if (!isBoundSnapshot(value, project.projectRef)) return send({ error: 'export_unavailable' }, 502);
      const { project_ref, installation_id, owner_uuid, snapshot } = value;
      return send({ project_ref, installation_id, month, owner_uuid, snapshot }, 200);
    } catch {
      return send({ error: 'export_unavailable' }, 502);
    }
  };
}
