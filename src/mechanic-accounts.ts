import type { Client } from './workspace-types';

type AccountRequest = { action: 'list' }
  | { action: 'create'; name: string; email?: string; password: string }
  | { action: 'register'; name: string; password: string }
  | { action: 'update'; id: string; email?: string; password?: string }
  | { action: 'approve' | 'reject' | 'delete'; id: string };

export async function accountRequest<T>(client: Client, body: AccountRequest): Promise<T> {
  const { data, error } = await client.functions.invoke<T>('garage-accounts', { body });
  if (!error && data) return data;
  if (error?.context instanceof Response) {
    const response = await error.context.json().catch(() => null);
    if (typeof response?.error === 'string' && typeof response?.code === 'string')
      throw Object.assign(new Error(response.error), { status: error.context.status });
    if (error.context.status === 401 || error.context.status === 403)
      throw Object.assign(new Error('Доступ к учётным записям закрыт.'), { status: error.context.status });
  }
  throw new Error('Не удалось связаться с сервисом учётных записей. Проверьте подключение и повторите попытку.');
}
