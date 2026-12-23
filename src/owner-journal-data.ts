import type { Client } from './workspace-types';
import { readRpc, uncertainWrite } from './workspace-rpc';
import { accessDenied } from './workspace-resource';
import type { Draft, Preview, Cursor, Journal, Filter, HistoricData } from './owner-journal-model';
import { validatePage } from './owner-journal-model';

interface Parameters {
  p_action: Draft['action'];
  p_payload: Draft['payload'];
  p_token: string;
  p_reason: string | null;
  p_request_id: string;
}
interface Submission {
  input: Parameters;
  preview: Preview;
  status: 'sending' | 'unknown' | 'rejected' | 'saved';
  error?: string;
  code?: string;
  id?: string;
  current?: HistoricData;
}
export function conflictEntry(error: unknown): HistoricData {
  const details = (error as { details?: unknown })?.details;
  if (typeof details !== 'string') return null;
  try {
    const current = JSON.parse(details)?.current;
    return current && typeof current === 'object' && !Array.isArray(current) ? current : null;
  } catch {
    return null;
  }
}
export function journalError(error: unknown) {
  const err = error as { code?: string; message?: string };
  if (accessDenied(err))
    return 'Доступ к записи закрыт. Проверьте учётную запись.';
  if (err?.code === '40001') return 'Данные изменились в другом окне. Сверьте черновик с текущей записью.';
  if (err?.code === '23505') return 'Операция по этому заказу уже зарегистрирована. Обновите журнал.';
  if (err?.code === '55000' && err.message?.startsWith('Expense allocation'))
    return 'Проверьте месяц, статью и сумму распределённых долей по заказам.';
  if (err?.code === '55000') return 'Запись защищена. Сначала проверьте связанные платежи.';
  if (err?.code === '22023' && err.message?.startsWith('Confirm actual mechanics'))
    return 'У части работ не подтверждены исполнители. Проверьте состав кастомного заказа, включая подготовку и загрев.';
  if (err?.code === '22023' && err.message?.startsWith('No change'))
    return 'Суммы и источники совпадают с сохранёнными. Укажите изменение для повторной сверки.';
  if (err?.code === '22023' || err?.code === '22P02')
    return 'Проверьте сумму, дату и основание операции. Изменения не сохранены.';
  if (err?.code === 'PGRST202' || err?.code === '42883')
    return 'Новый журнал пока недоступен. Требуется обновление базы данных.';
  return 'Не удалось получить подтверждение от сервера. Проверьте подключение.';
}
export function fetchMonth(
  client: Client,
  month: string,
  search: string,
  filter: Filter,
  voided: boolean,
  signal: AbortSignal,
  cursor: Cursor | null = null,
  snapshot: string | null = null
) {
  return readRpc<Journal>(
    client,
    'garage_report_month',
    {
      p_month: month + '-01',
      p_search: search.trim(),
      p_kind: filter,
      p_voided: voided,
      p_cursor: cursor,
      p_snapshot: snapshot,
    },
    signal
  ).then(validatePage);
}
export function fetchDetail<T>(
  client: Client,
  month: string,
  scope: string,
  signal: AbortSignal,
  id?: string,
  custom = false,
  prior?: { occurred_at: string; id: string }
) {
  return readRpc<T>(
    client,
    'garage_report_detail',
    {
      p_month: month + '-01',
      p_scope: scope,
      p_id: id || null,
      p_custom: custom,
      p_before: prior?.occurred_at ?? null,
      p_before_id: prior?.id ?? null,
    },
    signal
  );
}
export async function inspectChange(client: Client, draft: Draft, signal: AbortSignal) {
  const data = await readRpc<Preview>(
    client,
    'garage_journal_preview',
    {
      p_action: draft.action,
      p_payload: draft.payload,
    },
    signal
  );
  if (!data?.token || !data.impact || typeof data.reason_required !== 'boolean') throw new Error('Invalid preview');
  return data;
}

// One pending command per authenticated workspace. Never derive a second key
// from a form that lost the first response, even after closing the drawer.
export function createJournalSubmission(client: Client, signal: AbortSignal, changed: (denied?: boolean) => void) {
  const listeners = new Set<() => void>();
  let current: Submission | null = null;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  function publish(value: Submission | null) {
    if (signal.aborted) return;
    current = value;
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', warn);
      if (value?.status === 'sending' || value?.status === 'unknown') window.addEventListener('beforeunload', warn);
    }
    listeners.forEach(fn => fn());
  }
  signal.addEventListener(
    'abort',
    () => {
      current = null;
      listeners.clear();
      if (typeof window !== 'undefined') window.removeEventListener('beforeunload', warn);
    },
    { once: true }
  );
  async function send(input: Parameters, preview: Preview, retrying = false) {
    publish({ input, preview, status: 'sending' });
    try {
      const result = await readRpc<{ request_id: string; id: string }>(
        client,
        'garage_journal_apply',
        { ...input },
        signal
      );
      if (result?.request_id !== input.p_request_id || !result.id) throw new Error('Unconfirmed operation');
      if (signal.aborted) return;
      publish({ input, preview, status: 'saved', id: result.id });
      changed();
    } catch (reason) {
      if (signal.aborted) return;
      const err = (reason || {}) as { code?: string; status?: number };
      if (accessDenied(err)) {
        // A denied retry does not establish whether the original command
        // committed. Keep its request ID until the server can reconcile it.
        publish(retrying ? { input, preview, status: 'unknown' } : null);
        changed(true);
        return;
      }
      publish({
        input,
        preview,
        status: uncertainWrite(err) ? 'unknown' : 'rejected',
        error: journalError(reason),
        code: err.code,
        current: err.code === '40001' ? conflictEntry(reason) : null,
      });
    }
  }
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    get: () => current,
    submit(draft: Draft, preview: Preview, reason: string) {
      if (signal.aborted || current) return;
      void send(
        {
          p_action: draft.action,
          p_payload: structuredClone(draft.payload),
          p_token: preview.token,
          p_reason: reason.trim() || null,
          p_request_id: crypto.randomUUID(),
        },
        preview
      );
    },
    retry() {
      if (current?.status === 'unknown') void send(current.input, current.preview, true);
    },
    clear() {
      if (current?.status === 'saved' || current?.status === 'rejected') publish(null);
    },
  };
}
