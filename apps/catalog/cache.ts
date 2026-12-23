import { log } from '../../libs/common/logger';

interface Entry<T> {
  value: T;
  loadedAt: number;
  stale: boolean;
}

/**
 * One load per key at a time, however many callers are waiting. A stale value is served
 * while it refreshes, and invalidations within `minRefreshMs` share one refresh, so a
 * hot product cannot empty the cache thousands of times a second.
 */
export class Cache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly loading = new Map<string, Promise<T>>();
  /** Keys invalidated while a load was in flight: that load may have missed the change. */
  private readonly dirtied = new Set<string>();

  constructor(
    private readonly load: (key: string) => Promise<T>,
    private readonly ttlMs = 2000,
    private readonly minRefreshMs = 200,
    private readonly maxStaleMs = 2000,
    private readonly maxEntries = 5000,
  ) {}

  async get(key: string): Promise<T> {
    const entry = this.entries.get(key);
    if (!entry) return this.refresh(key);
    const age = Date.now() - entry.loadedAt;
    if (!entry.stale && age < this.ttlMs) return entry.value;
    if (age < this.minRefreshMs) return entry.value;
    const next = this.refresh(key).catch((err) => {
      log.warn({ err: (err as Error).message, key }, 'refresh failed, serving the old list');
      return entry.value;
    });
    return age > this.maxStaleMs ? next : entry.value;
  }

  invalidate(key: string): void {
    if (this.loading.has(key)) this.dirtied.add(key);
    const entry = this.entries.get(key);
    if (entry) entry.stale = true;
  }

  private refresh(key: string): Promise<T> {
    let pending = this.loading.get(key);
    if (!pending) {
      pending = this.load(key)
        .then((value) => {
          if (this.entries.size >= this.maxEntries && !this.entries.has(key)) this.entries.clear();
          this.entries.set(key, { value, loadedAt: Date.now(), stale: this.dirtied.delete(key) });
          return value;
        })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }
}
