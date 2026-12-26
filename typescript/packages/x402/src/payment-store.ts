/**
 * Where payments in use, payment identifiers and stored responses are kept.
 * The default is the process's memory; give several instances one shared store,
 * such as Redis.
 *
 * Values are strings and every entry expires after `ttlMs`.
 */
export type X402PaymentStore = {
  /**
   * Saves `value` unless `key` exists, and says whether it did. Must be atomic:
   * of several calls at once, one gets `true`. Redis: `SET key value PX ttl NX`.
   */
  add(key: string, value: string, ttlMs: number): Promise<boolean>;
  get(key: string): Promise<string | null | undefined>;
  /** Saves `value`, replacing what was there. */
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
};

/** Keys of stored responses: large, and the only entries that may be dropped early. */
export const RESPONSE_KEY_PREFIX = 'response:';

const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const PURGE_INTERVAL_MS = 60_000;

type Entry = { value: string; expiresAt: number };

/**
 * An {@link X402PaymentStore} in the process's memory. Above
 * `maxResponseBytes` it drops the oldest stored responses. It never drops a
 * payment or an identifier early: that could charge a buyer twice.
 */
export function createMemoryPaymentStore(
  options: { maxResponseBytes?: number } = {},
): X402PaymentStore {
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const records = new Map<string, Entry>();
  /** In the order they were saved. */
  const responses = new Map<string, Entry>();
  let responseBytes = 0;
  let nextPurgeAt = 0;

  const mapOf = (key: string) => (key.startsWith(RESPONSE_KEY_PREFIX) ? responses : records);

  function remove(key: string): void {
    const map = mapOf(key);
    const entry = map.get(key);
    if (!entry) return;
    map.delete(key);
    if (map === responses) responseBytes -= entry.value.length;
  }

  function read(key: string): string | undefined {
    const entry = mapOf(key).get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry.value;
    remove(key);
    return undefined;
  }

  function write(key: string, value: string, ttlMs: number): void {
    purge();
    remove(key);
    const map = mapOf(key);
    map.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (map !== responses) return;
    responseBytes += value.length;
    for (const oldest of responses.keys()) {
      if (responseBytes <= maxResponseBytes) break;
      remove(oldest);
    }
  }

  function purge(): void {
    const now = Date.now();
    if (now < nextPurgeAt) return;
    nextPurgeAt = now + PURGE_INTERVAL_MS;
    for (const map of [records, responses]) {
      for (const [key, entry] of map) if (entry.expiresAt <= now) remove(key);
    }
  }

  return {
    async add(key, value, ttlMs) {
      if (read(key) !== undefined) return false;
      write(key, value, ttlMs);
      return true;
    },
    get: async (key) => read(key),
    set: async (key, value, ttlMs) => write(key, value, ttlMs),
    delete: async (key) => remove(key),
  };
}
