import { useSyncExternalStore } from 'preact/compat';

export function accessDenied(error: unknown) {
  const err = error as { code?: string; status?: number };
  return err?.code === '42501' || String(err?.code).startsWith('PGRST30') || err?.status === 401 || err?.status === 403;
}

interface Snapshot<T> { data: T | null; failed: boolean; loaded: boolean }

// Each resource belongs to one authenticated workspace. Switching tabs only
// subscribes to its latest snapshot. A newer refresh wins over a late response.
export class Resource<T> {
  private listeners = new Set<() => void>();
  private readonly empty: Snapshot<T> = { data: null, failed: false, loaded: false };
  private snapshot = this.empty;
  private request?: Promise<T>;
  constructor(private fetch: () => Promise<T>, private signal: AbortSignal, private keepOnError = true) {}
  get = () => this.signal.aborted ? this.empty : this.snapshot;
  clear() {
    this.request = undefined;
    if (this.signal.aborted) {
      this.snapshot = this.empty;
      this.listeners.clear();
    } else this.publish(this.empty);
  }
  revoke() {
    this.request = undefined;
    this.publish({ data: null, failed: true, loaded: true });
  }
  // Periodic refreshes join an outstanding read. Explicit invalidations
  // (e.g. a completed write) must supersede any pre-write response.
  async refresh(invalidate = false) {
    if (this.signal.aborted) return;
    let pending: Promise<T> | undefined = !invalidate && this.request ? this.request : this.read(true);
    // A work acknowledgement may be followed immediately by the matching
    // realtime signal. Wait for whichever read will actually supply latest().
    while (pending && !this.signal.aborted) {
      try { await pending; } catch { /* Consumers receive the failed snapshot. */ }
      pending = this.request;
    }
  }
  get observed() { return this.listeners.size > 0; }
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
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    if (!force) {
      if (this.request) return this.request;
      if (this.snapshot.loaded && !this.snapshot.failed) return Promise.resolve(this.snapshot.data as T);
    }
    const request = this.fetch().then(data => {
      if (request === this.request) this.publish({ data, failed: false, loaded: true });
      return data;
    }, cause => {
      if (request === this.request) {
        const data = this.keepOnError && !accessDenied(cause) ? this.snapshot.data : null;
        this.publish({ data, failed: true, loaded: true });
      }
      throw cause;
    }).finally(() => { if (this.request === request) this.request = undefined; });
    this.request = request;
    return request;
  }
}

export function useResource<T>(resource: Resource<T>) {
  return useSyncExternalStore(resource.subscribe, resource.get);
}
