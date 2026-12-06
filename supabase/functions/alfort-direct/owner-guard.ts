const deployment = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,200}\/exec$/;
const hexKey = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

export type OwnerGuard = { url: string; key: string };
type GuardOperation = {
  action: 'protect' | 'release';
  book: string;
  gid: string;
  nonce: string;
  id: number;
};

export function ownerGuardConfig(value: unknown): OwnerGuard | undefined {
  if (value === null) return undefined;
  const config = value as Partial<OwnerGuard> | undefined;
  if (typeof config?.url !== 'string' || !deployment.test(config.url) ||
      typeof config.key !== 'string' || !hexKey.test(config.key)) throw new Error('alfort_guard_config_invalid');
  return { url: config.url, key: config.key };
}

async function guardResponse(response: Response) {
  const reader = response.body?.getReader();
  if (response.status !== 200 || !reader) throw new Error();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > 1024) {
      await reader.cancel();
      throw new Error();
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export async function invokeOwnerGuard(guard: OwnerGuard, request: GuardOperation, fetchImpl: typeof fetch = fetch) {
  try {
    const issued = Date.now();
    const canonical = ['garage-alfort-owner-guard/v1', request.action, request.book, request.gid,
      request.nonce, request.id, issued].join('\n');
    const bytes = Uint8Array.from(guard.key.match(/../g)!, pair => parseInt(pair, 16));
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(canonical));
    const signature = Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, '0')).join('');
    let response = await fetchImpl(guard.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(14000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, issued, signature }),
    });
    // Apps Script ContentService redirects to a one-use Google response URL.
    // The signed body is sent only to the configured deployment.
    if (response.status === 302 || response.status === 303) {
      const location = new URL(response.headers.get('Location') || '');
      if (location.origin !== 'https://script.googleusercontent.com' || location.pathname !== '/macros/echo'
          || location.username || location.password || location.hash) throw new Error();
      await response.body?.cancel();
      response = await fetchImpl(location.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000) });
    }
    const result = await guardResponse(response);
    if (result?.nonce !== request.nonce || result.id !== request.id || result.action !== request.action ||
        !['ok', 'refused'].includes(result.status)) throw new Error();
    return result.status === 'ok';
  } catch {
    throw new Error('alfort_owner_guard_uncertain');
  }
}
