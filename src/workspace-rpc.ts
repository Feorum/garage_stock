import type { Client } from './workspace-types';

export function uncertainWrite(error: { code?: string; status?: number; message?: string }) {
  // PostgREST can return HTTP 500 for a transaction rejected by PostgreSQL.
  // Keep the receipt for transport errors, not for a known serialization failure.
  if (error.code === 'NETWORK' || error.code === '40003' || error.code?.startsWith('08')) return true;
  if (/^[0-9A-Z]{5}$/.test(error.code || '')) return false;
  return !error.code || (error.status ?? 0) >= 500 || /network|fetch|timeout|connection|lost/i.test(error.message || '');
}

export async function readRpc<T>(
  client: Client,
  name: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<T> {
  let query = client.rpc(name, params);
  if (signal && typeof query.abortSignal === 'function') query = query.abortSignal(signal);
  const { data, error, status } = await query;
  if (status === 401 || status === 403) throw { ...error, status };
  if (error) throw error;
  return data as T;
}

// These financial writes replay the supplied UUID after a lost response.
// An empty success payload does not acknowledge the command.
export async function confirmedWrite(client: Client, name: string, params: Record<string, unknown>, id: string, signal?: AbortSignal) {
  const acknowledgement = await readRpc<unknown>(client, name, params, signal);
  if (acknowledgement !== id) throw new Error('Unconfirmed operation');
}
