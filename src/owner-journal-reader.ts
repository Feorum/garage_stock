import { fetchMonth } from './owner-journal-data';
import type { Filter, Journal } from './owner-journal-model';
import { accessDenied } from './workspace-resource';
import { workshopDay, type Client } from './workspace-types';

type View = { month?: string; search?: string; filter?: Filter; voided?: boolean; limit?: number };
type Page = { key: string; limit: number; data: Journal };
type Snapshot = { data: Journal | null; key?: string; loading: boolean; failure?: unknown; revision: number };

export function journalKey(month: string, search: string, filter: Filter, voided: boolean) {
  return JSON.stringify([month, search.trim(), filter, voided]);
}

// One selection per verified owner. Keep its exact cursor chain while moving
// between tabs, without accumulating prior searches, months or payment details.
export function createJournalReader(client: Client, signal: AbortSignal) {
  const view: View = {};
  const mode: { current?: 'legacy' | 'journal' } = {};
  const listeners = new Set<() => void>();
  let snapshot: Snapshot = { data: null, loading: true, revision: 0 };
  let saved: Page | undefined;
  let active: { key: string; limit: number; controller: AbortController; request: Promise<Journal> } | undefined;

  function publish(value: Omit<Snapshot, 'revision'>, changed = false) {
    snapshot = { ...value, revision: snapshot.revision + (changed ? 1 : 0) };
    listeners.forEach(fn => fn());
  }
  function forget() {
    active?.controller.abort();
    active = undefined;
    saved = undefined;
    for (const key of Object.keys(view)) delete view[key as keyof View];
  }
  signal.addEventListener('abort', () => {
    forget();
    listeners.clear();
    snapshot = { data: null, loading: false, revision: 0 };
  }, { once: true });

  function read(force = false, background = false): Promise<Journal> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const { month = workshopDay().slice(0, 7), search = '', filter = 'all', voided = false, limit = 1 } = view;
    const key = journalKey(month, search, filter, voided);
    const prior = saved?.key === key ? saved : undefined;
    if (!force && active?.key === key && active.limit === limit) return active.request;
    if (!force && !active && prior?.limit === limit) return Promise.resolve(prior.data);

    active?.controller.abort();
    const controller = new AbortController();
    const append = !force && prior && prior.limit + 1 === limit && prior.data.next;
    async function fetchSelection() {
      if (mode.current === 'legacy') throw { code: 'PGRST202' };
      const page = (cursor: Journal['next'] = null, version: string | null = null) =>
        fetchMonth(client, month, search, filter, voided, controller.signal, cursor, version);
      let result = append ? prior!.data : await page();
      if (result.month !== month + '-01') throw new Error('Unexpected reporting period');
      if (prior?.limit === limit && limit > 1 && prior.data.snapshot === result.snapshot)
        return { ...result, rows: prior.data.rows, next: prior.data.next };
      for (let i = append ? prior!.limit : 1; i < limit && result.next && !controller.signal.aborted; i++) {
        const more = await page(result.next, result.snapshot);
        if (more.month !== result.month || more.snapshot !== result.snapshot) throw { code: '40001' };
        result = { ...result, rows: [...result.rows, ...more.rows], next: more.next };
      }
      return result;
    }
    const request = fetchSelection().then(data => {
      if (controller.signal.aborted) throw controller.signal.reason;
      active = undefined;
      mode.current = 'journal';
      saved = { key, limit, data };
      // The cursor snapshot covers the journal, not every linked order
      // field. A film edit, for instance, need not change the monthly total.
      publish({ key, data, loading: false }, force);
      return data;
    }, failure => {
      if (!controller.signal.aborted) {
        active = undefined;
        saved = undefined;
        if (accessDenied(failure)) forget();
        publish({ data: null, loading: false, failure });
      }
      throw failure;
    });
    active = { key, limit, controller, request };
    if (!background || !prior || snapshot.failure)
      publish({ key: snapshot.key, data: snapshot.data?.month === month + '-01' ? snapshot.data : null, loading: true });
    return request;
  }

  // A journal write can emit several resource notifications synchronously.
  // Refresh once, superseding any pre-write response even if Reports is closed.
  let queued = false;
  function refresh() {
    if (signal.aborted || mode.current === 'legacy' || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!signal.aborted && !accessDenied(snapshot.failure)) void read(true, true).catch(() => {});
    });
  }
  return {
    view, mode, read, refresh,
    resume() {
      // Recheck access after reconnection or renewal. A denial itself
      // never retries the command that caused it.
      if (!accessDenied(snapshot.failure)) refresh();
      else if (!active && !signal.aborted) void read(true).catch(() => {});
    },
    deny() {
      forget();
      publish({ data: null, loading: false, failure: { code: '42501' } });
    },
    get: () => snapshot,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}
