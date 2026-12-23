import { createContext, type ComponentChildren } from 'preact';
import { useContext, useLayoutEffect, useState } from 'preact/hooks';
import { subscribeBoardUpdates } from './board-updates';
import type { BoardOrder } from './mechanic-board-model';
import {
  calendarStart, validPreference, type CalendarLayout, type CalendarPreference, type CalendarWeek,
} from './mechanic-calendar-model';
import { statementByVisit, type PersonalStatement } from './my-earnings-model';
import { Resource } from './workspace-resource';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

export function mechanicResources(client: Client, profileId: string, signal: AbortSignal) {
  function orderList(start?: string, id?: string) {
    return new Resource(async () => {
      const rows = start
        ? await readRpc<BoardOrder[]>(client, 'garage_mechanic_week_order', { p_start: start, p_order_id: id }, signal)
        : await readRpc<BoardOrder[]>(client, 'garage_list_orders', {}, signal);
      if (!Array.isArray(rows) || (start && rows.some(row => row.id !== id))) throw new Error('Invalid orders');
      return rows;
    }, signal);
  }
  const orders = orderList();
  const statement = new Resource(async () =>
    statementByVisit(await readRpc<PersonalStatement>(client, 'garage_my_statement', {}, signal)), signal, false);
  const weeks = new Map<string, Resource<CalendarWeek>>();
  let activeWeek: string | undefined;
  let activeVisit: Resource<BoardOrder[]> | undefined;
  let recheckLayout = false;

  // Layout belongs to the mechanic, including while a save is in flight
  // and a different tab or week is visible.
  type Choice = { saved?: CalendarPreference; pending?: CalendarLayout; warning?: string };
  let choice: Choice = {};
  const listeners = new Set<() => void>();
  function updateChoice(values: Choice) {
    if (signal.aborted) return;
    choice = { ...choice, ...values };
    listeners.forEach(fn => fn());
  }
  function acceptPreference({ layout, version }: CalendarPreference) {
    if (!choice.saved || version > choice.saved.version) updateChoice({ saved: { layout, version } });
  }
  function week(start: string) {
    const cached = weeks.get(start);
    if (cached) return cached;
    const source = new Resource(async () => {
      const data = await readRpc<CalendarWeek>(client, 'garage_mechanic_week', { p_start: start }, signal);
      if (!validPreference(data) || !Array.isArray(data.visits)) throw new Error('Invalid calendar response');
      return data;
    }, signal);
    source.subscribe(() => {
      const data = source.get().data;
      if (data && weeks.get(start) === source) acceptPreference(data);
    });
    // Retain a small window for going back and forth. Never enumerate the
    // calendar, and never evict the current or displayed week.
    if (weeks.size >= 4) {
      const oldest = [...weeks.keys()].find(key => key !== activeWeek && key !== calendarStart());
      if (oldest) weeks.delete(oldest);
    }
    weeks.set(start, source);
    return source;
  }
  function showWeek(start: string, inOrder = false) {
    activeWeek = start;
    if (recheckLayout && !inOrder) {
      recheckLayout = false;
      void week(start).refresh(true);
    } else void week(start).read().catch(() => {});
    return () => { if (activeWeek === start) activeWeek = undefined; };
  }
  // An order opened from the calendar always needs its own fresh server
  // check. The preloaded work list cannot establish eligibility for a visit.
  function showVisit(source: Resource<BoardOrder[]>) {
    activeVisit = source;
    void source.read().catch(() => {});
    return () => {
      if (source === activeVisit) activeVisit = undefined;
      source.clear();
    };
  }
  async function choose(layout: CalendarLayout) {
    const { saved, pending } = choice;
    if (!saved || pending || saved.layout === layout || signal.aborted) return;
    updateChoice({ pending: layout, warning: '' });
    try {
      const result = await readRpc<CalendarPreference>(client, 'garage_save_mechanic_calendar', {
        p_mechanic_id: profileId, p_layout: layout, p_expected_version: saved.version,
      });
      if (!validPreference(result) || result.layout !== layout || result.version !== saved.version + 1)
        throw new Error('Unconfirmed preference');
      acceptPreference(result);
    } catch (e) {
      if (signal.aborted) return;
      updateChoice({ warning: (e as { code?: string })?.code === '40001'
        ? 'Вид изменён на другом устройстве. Проверьте текущий выбор.'
        : 'Не удалось подтвердить сохранение вида. Проверьте подключение и выберите вид ещё раз.' });
      // Read back a lost reply instead of re-sending a possibly committed save.
      if (activeVisit) recheckLayout = true;
      else await week(activeWeek ?? calendarStart()).refresh(true);
    } finally {
      updateChoice({ pending: undefined });
    }
  }

  function preload() {
    void orders.read().catch(() => {});
    void week(calendarStart()).read().catch(() => {});
    void statement.read().catch(() => {});
  }
  function refreshOrders(invalidate: boolean) {
    const list = orders.refresh(invalidate);
    return activeVisit ? activeVisit.refresh(invalidate) : list;
  }
  function pollVisibleOrders() {
    if (activeVisit) void activeVisit.refresh();
    else if (orders.observed) void orders.refresh();
  }
  // Reads prompted by a write must start after its acknowledgement. Don't
  // block the work card on loading unrelated tabs or an inactive week.
  function refresh(invalidate = false, includeStatement = true) {
    if (signal.aborted) return Promise.resolve();
    const visibleOrders = refreshOrders(invalidate);
    const current = calendarStart();
    void week(current).refresh(invalidate);
    if (activeWeek && current !== activeWeek) void week(activeWeek).refresh(invalidate);
    for (const key of weeks.keys()) {
      if (key !== current && key !== activeWeek) weeks.delete(key);
    }
    if (includeStatement) void statement.refresh(invalidate);
    return visibleOrders;
  }
  // A handoff or closure in another session can precede its notification.
  // Reconcile after navigation settles, at most once per 15 seconds, with
  // no blocking transition and no request per tap.
  let lastCheck = -Infinity;
  function revisit(section: string) {
    const timer = window.setTimeout(() => {
      if (signal.aborted || document.hidden || !navigator.onLine || Date.now() - lastCheck < 15000) return;
      lastCheck = Date.now();
      if (section === 'my-work' || section === 'history') void orders.refresh();
      if (section === 'my-pay' || section === 'history') void statement.refresh();
      if (section === 'calendar' && activeWeek && !activeVisit) void week(activeWeek).refresh();
    }, 1200);
    return () => window.clearTimeout(timer);
  }
  signal.addEventListener('abort', () => {
    orders.clear();
    statement.clear();
    activeVisit?.clear();
    for (const cached of weeks.values()) cached.clear();
    weeks.clear();
    activeVisit = undefined;
    choice = {};
    listeners.clear();
  }, { once: true });
  return {
    orders, statement, week, showWeek, orderList, showVisit, preload, refresh, pollVisibleOrders, choose, revisit,
    getChoice: () => choice,
    dismissWarning: () => updateChoice({ warning: '' }),
    subscribeChoice(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

const Context = createContext<ReturnType<typeof mechanicResources> | null>(null);
export const useMechanicData = () => useContext(Context)!;

export function MechanicData({ client, profileId, children }: { client: Client; profileId: string; children: ComponentChildren }) {
  const [scope] = useState(() => new AbortController());
  const [store] = useState(() => mechanicResources(client, profileId, scope.signal));
  useLayoutEffect(() => {
    store.preload();
    let connected = false;
    let last = Date.now();
    const visible = () => !document.hidden && navigator.onLine;
    function resume() {
      if (!visible()) return;
      last = Date.now();
      void store.refresh(true);
    }
    const stop = subscribeBoardUpdates(client, profileId, resume, ready => { connected = ready; }, 'board', false);
    const timer = window.setInterval(() => {
      if (!visible()) return;
      if (Date.now() - last >= 30000) {
        last = Date.now();
        void store.refresh();
      } else if (!connected) store.pollVisibleOrders();
    }, 3000);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      scope.abort();
      stop();
      window.clearInterval(timer);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [store]);
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
