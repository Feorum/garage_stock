import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useMemo, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import { createCashSubmission, createReceiptSubmission } from './finance-submission';
import type { Filter } from './owner-journal-model';
import { createJournalSubmission } from './owner-journal-data';
import { subscribeBoardUpdates } from './board-updates';
import { accountRequest } from './mechanic-accounts';
import { dashboardOrders, type CustomOrderSummary } from './dashboard-model';
import { readRpc } from './workspace-rpc';
import type { AlfortMirrorData } from './owner-alfort-mirror';
import type { Client } from './workspace-types';
import type { OwnerOrder, OwnerIntake, Staff } from './owner-model';
import type { GiftOffer } from './owner-gift';
import type { ReviewRate } from './owner-review-model';
import type { Account } from './mechanic-settings';
import type { Rate } from './mechanic-rates';
import type { PayItem } from './pay-model';
import type { Source } from './sheet-review';
import type { Workbook } from './ledger-types';
import { readLedgerSheetVersion, type LedgerCalculation } from './ledger-reconciliation-read';

interface Snapshot<T> { data: T | null; failed: boolean; loaded: boolean }

// Each resource belongs to one authenticated workspace. Switching tabs only
// subscribes to its latest snapshot. A newer refresh wins over a late response.
class Resource<T> {
  private listeners = new Set<() => void>();
  private snapshot: Snapshot<T> = { data: null, failed: false, loaded: false };
  private request?: Promise<T>;
  constructor(private fetch: () => Promise<T>, private signal: AbortSignal) {}
  get = () => this.snapshot;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  set(data: T) {
    this.request = undefined;
    this.publish({ data, failed: false, loaded: true });
  }
  private publish(value: Snapshot<T>) {
    if (this.signal.aborted) return;
    this.snapshot = value;
    this.listeners.forEach(notify => notify());
  }
  read(force = false): Promise<T> {
    if (!force) {
      if (this.request) return this.request;
      if (this.snapshot.loaded && !this.snapshot.failed) return Promise.resolve(this.snapshot.data as T);
    }
    const request = this.fetch().then(data => {
      if (request === this.request) this.publish({ data, failed: false, loaded: true });
      return data;
    }, cause => {
      if (request === this.request) {
        const denied = cause?.code === '42501' || String(cause?.code).startsWith('PGRST30');
        this.publish({ data: denied ? null : this.snapshot.data, failed: true, loaded: true });
      }
      throw cause;
    }).finally(() => { if (this.request === request) this.request = undefined; });
    this.request = request;
    return request;
  }
}

export interface PriceRow { order_id: string; tasks: ReviewRate[] }
export type Prices = Map<string, PriceRow>;

export function newestSheet(book: Workbook) {
  const period = (s: Workbook['sheets'][number]) => {
    const p = s.metadata?.source_period;
    return p?.year && p?.month ? p.year * 12 + p.month : 0;
  };
  return [...book.sheets].sort((a, b) => period(b) - period(a))[0]?.id;
}

export function ownerResources(client: Client, signal: AbortSignal) {
  const resource = <T,>(fetch: () => Promise<T>) => new Resource(fetch, signal);
  const rpc = <T,>(name: string) => readRpc<T>(client, name, {}, signal);
  const list = <T,>(name: string) => resource(async () => {
    const rows = await rpc<T[]>(name);
    if (!Array.isArray(rows)) throw new Error('Invalid list: ' + name);
    return rows;
  });
  const orders = list<OwnerOrder>('garage_list_orders');
  const mirror = resource(async () => {
    const data = await rpc<AlfortMirrorData | null>('garage_alfort_mirror');
    return data && Array.isArray(data.rows) ? data : null;
  });
  const intakes = list<OwnerIntake>('garage_manager_intakes');
  const custom = list<CustomOrderSummary>('garage_custom_orders');
  const staff = list<Staff>('garage_staff');
  const gift = resource(() => rpc<GiftOffer | null>('garage_owner_gift_offer'));
  const prices = resource(async () => {
    const rows = await orders.read();
    const ids = rows.filter(o => o.status !== 'cancelled').map(o => o.id);
    const result: Prices = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = await readRpc<PriceRow[]>(client, 'garage_owner_review_prices', { p_order_ids: ids.slice(i, i + 100) }, signal);
      if (!Array.isArray(batch)) throw new Error('Invalid price list');
      for (const row of batch) result.set(row.order_id, row);
    }
    return result;
  });
  const accounts = resource(async () => {
    const result = await accountRequest<{ accounts: Account[] }>(client, { action: 'list' });
    if (!Array.isArray(result.accounts)) throw new Error('Сервис вернул некорректный список механиков.');
    return result.accounts.filter(account => account.role === 'mechanic');
  });
  const rates = list<Rate>('garage_mechanic_rates');
  const pay = list<PayItem>('garage_pay_worklist');
  const sources = list<Source>('garage_sheet_pull_sources');
  const books = list<Workbook>('garage_ledger_imports');
  const sheets = new Map<string, Resource<Awaited<ReturnType<typeof readLedgerSheetVersion>>>>();
  let calculation: LedgerCalculation | null = null;
  function latestLedgerRevision(bookId: string) {
    const listed = books.get().data?.find(book => book.id === bookId)?.revision ?? 0;
    return calculation?.id === bookId ? Math.max(listed, calculation.revision) : listed;
  }
  function sheet(id: string) {
    let item = sheets.get(id);
    if (!item) {
      item = resource(async () => {
        const result = await readLedgerSheetVersion(client, id, signal, latestLedgerRevision, calculation);
        if (sheets.get(id) === item) {
          const { id: bookId, revision } = result.calculation;
          for (const [cachedId, cached] of sheets) {
            const book = cached.get().data?.data.import;
            if (cachedId !== id && book?.id === bookId && book.revision < revision) sheets.delete(cachedId);
          }
          if (calculation?.id !== bookId || calculation.revision <= revision) calculation = result.calculation;
        }
        return result;
      });
      sheets.set(id, item);
    }
    return item;
  }
  function invalidateLedgerBook(bookId: string, currentSheet: string) {
    sheets.delete(currentSheet);
    const book = books.get().data?.find(item => item.id === bookId);
    for (const tab of book?.sheets ?? []) sheets.delete(tab.id);
    if (calculation?.id === bookId) calculation = null;
  }

  async function preloadLedger(force: boolean) {
    const latest = await books.read(force);
    // A superseded request still resolves for its caller. Only the published list may change the sheet cache.
    if (signal.aborted || books.get().data !== latest) return;
    for (const book of latest) {
      for (const tab of book.sheets) {
        const cached = sheets.get(tab.id)?.get().data;
        if (cached && cached.data.import.revision < book.revision) sheets.delete(tab.id);
      }
    }
    const id = latest[0] && newestSheet(latest[0]);
    if (id) await sheet(id).read();
  }

  let updating: Promise<void> | null = null;
  let repeat = false;
  // Raw A:L is large and private. Fetch it only while All orders is open.
  let mirrorViewers = 0;
  function watchMirror() {
    mirrorViewers++;
    void mirror.read(true).catch(() => {});
    return () => { mirrorViewers--; };
  }
  function refreshBoard(force = true): Promise<void> {
    if (updating) {
      repeat ||= force;
      return updating;
    }
    updating = (async () => {
      do {
        repeat = false;
        await Promise.allSettled([orders.read(force), intakes.read(force), custom.read(force), prices.read(force), ...(mirrorViewers ? [mirror.read(force)] : [])]);
        force = true;
      } while (repeat && !signal.aborted);
    })().finally(() => { updating = null; });
    return updating;
  }
  function orderChanged() {
    void refreshBoard();
    void pay.read(true).catch(() => {});
    // Removing a linked order also updates the affected settlement workbook.
    sheets.clear();
    calculation = null;
  }
  function refreshTools(force: boolean) {
    return Promise.allSettled([
      accounts.read(force), rates.read(force), staff.read(force), gift.read(force),
      pay.read(force), sources.read(force), preloadLedger(force),
    ]);
  }
  function preload() {
    void refreshBoard(false);
    void refreshTools(false);
  }
  // A financial dialog can close while its RPC is still pending. Notify just
  // the visible book in this workspace, without sharing any amounts or IDs.
  const financeChanges = new EventTarget();
  // Keep the entry point fixed for the lifetime of this authorized profile.
  // An old open client can finish its pending request across a schema upgrade.
  const journalMode: { current?: 'legacy' | 'journal' } = {};
  const journalView: { month?:string; search?:string; filter?:Filter; voided?:boolean; limit?:number } = {};
  signal.addEventListener('abort',()=>{ for(const k of Object.keys(journalView))delete journalView[k as keyof typeof journalView]; },{once:true});
  const cashSubmission = createCashSubmission(client, signal);
  const receiptSubmission = createReceiptSubmission(client, signal, () => financeChanges.dispatchEvent(new Event('receipts')));
  const journalSubmission = createJournalSubmission(client, signal, denied => {
    if(denied)financeChanges.dispatchEvent(new Event('journal-denied'));
    financeChanges.dispatchEvent(new Event('journal'));
    financeChanges.dispatchEvent(new Event('receipts'));
    financeChanges.dispatchEvent(new Event('payment'));
    orderChanged();
  });
  return { cashSubmission, receiptSubmission, journalSubmission, journalMode, journalView, financeChanges, orders, intakes, mirror, watchMirror,
    custom, staff, gift, prices, accounts, rates, pay, sources, books, sheet, latestLedgerRevision, invalidateLedgerBook, preload,
    refreshTools, refreshBoard, orderChanged };
}

const Context = createContext<ReturnType<typeof ownerResources> | null>(null);
export function OwnerData({ client, ownerId, children }: { client: Client; ownerId: string; children: ComponentChildren }) {
  const [scope] = useState(() => new AbortController());
  const [store] = useState(() => ownerResources(client, scope.signal));
  useEffect(() => {
    store.preload();
    const refresh = () => { if (!document.hidden && navigator.onLine) void store.refreshBoard(); };
    const unsubscribe = subscribeBoardUpdates(client, ownerId, refresh, undefined, 'owner', false);
    let lastToolsRead = Date.now();
    const backgroundRefresh = () => {
      if (document.hidden || !navigator.onLine) return;
      refresh();
      if (Date.now() - lastToolsRead >= 60000) {
        lastToolsRead = Date.now();
        void store.refreshTools(true);
      }
    };
    const timer = window.setInterval(backgroundRefresh, 30000);
    window.addEventListener('focus', backgroundRefresh);
    window.addEventListener('online', backgroundRefresh);
    document.addEventListener('visibilitychange', backgroundRefresh);
    window.addEventListener('garage-order-drawer-closed', refresh);
    window.addEventListener('garage-orders-changed', store.orderChanged);
    return () => {
      scope.abort(); unsubscribe(); clearInterval(timer);
      window.removeEventListener('focus', backgroundRefresh);
      window.removeEventListener('online', backgroundRefresh);
      document.removeEventListener('visibilitychange', backgroundRefresh);
      window.removeEventListener('garage-order-drawer-closed', refresh);
      window.removeEventListener('garage-orders-changed', store.orderChanged);
    };
  }, [store]);
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
export function useOwnerData() { return useContext(Context)!; }
export function useResource<T>(resource: Resource<T>) {
  return useSyncExternalStore(resource.subscribe, resource.get);
}
export function useDashboardRows() {
  const store = useOwnerData();
  const { data: orders } = useResource(store.orders);
  const { data: custom } = useResource(store.custom);
  const { data: prices } = useResource(store.prices);
  return useMemo(() => dashboardOrders(orders || [], custom || [], prices), [orders, custom, prices]);
}
