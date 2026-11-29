/**
 * Inbound debounce: customers often send several short messages in a row. The buffer collects them per
 * contact and flushes once after `windowMs` of silence, so the agent answers one combined message.
 * Storage is pluggable: in-memory by default, Redis through an injected client (no hard dependency).
 */

export interface BufferStore {
  append(key: string, text: string): Promise<void>;
  /** Returns the buffered messages in order and empties the buffer. */
  drain(key: string): Promise<string[]>;
}

export class MemoryBufferStore implements BufferStore {
  private data = new Map<string, string[]>();
  async append(key: string, text: string) {
    const l = this.data.get(key) ?? [];
    l.push(text);
    this.data.set(key, l);
  }
  async drain(key: string) {
    const l = this.data.get(key) ?? [];
    this.data.delete(key);
    return l;
  }
}

/** The subset of a node-redis v4 client that the adapter needs. */
export interface RedisLike {
  rPush(key: string, value: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  multi(): {
    lRange(key: string, start: number, stop: number): unknown;
    del(key: string): unknown;
    exec(): Promise<unknown[]>;
  };
}

export class RedisBufferStore implements BufferStore {
  private prefix: string;
  private ttl: number;
  constructor(private redis: RedisLike, opts: { prefix?: string; ttlSeconds?: number } = {}) {
    this.prefix = opts.prefix ?? "loovo:inbound:";
    this.ttl = opts.ttlSeconds ?? 300;
  }
  async append(key: string, text: string) {
    await this.redis.rPush(this.prefix + key, text);
    await this.redis.expire(this.prefix + key, this.ttl); // orphaned buffers expire on their own
  }
  async drain(key: string) {
    const k = this.prefix + key;
    const tx = this.redis.multi();
    tx.lRange(k, 0, -1);
    tx.del(k);
    const [list] = await tx.exec(); // LRANGE + DEL in one transaction: no message is lost or read twice
    return Array.isArray(list) ? (list as string[]) : [];
  }
}

export interface InboundBuffer {
  add(key: string, text: string): Promise<void>;
  flushNow(key: string): Promise<void>;
}

export function createInboundBuffer(opts: {
  store: BufferStore;
  windowMs: number;
  onFlush: (key: string, messages: string[]) => Promise<void> | void;
  onError?: (err: unknown) => void;
}): InboundBuffer {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  async function flush(key: string) {
    const t = timers.get(key);
    if (t) clearTimeout(t);
    timers.delete(key);
    const messages = await opts.store.drain(key);
    if (messages.length) await opts.onFlush(key, messages);
  }

  return {
    async add(key, text) {
      if (!text.trim()) return;
      await opts.store.append(key, text);
      const prev = timers.get(key);
      if (prev) clearTimeout(prev);
      timers.set(key, setTimeout(() => void flush(key).catch(opts.onError ?? (() => {})), opts.windowMs));
    },
    flushNow: flush,
  };
}

/** Debounce window from INBOUND_BUFFER_MS: default 6000 ms, "0" or "off" disables it, capped at 60 s. A typo keeps the default. */
export function bufferWindowFromEnv(env: Record<string, string | undefined>): number {
  const raw = (env.INBOUND_BUFFER_MS ?? "").trim().toLowerCase();
  if (!raw) return 6000;
  if (raw === "off" || raw === "0") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.warn("[inbound-buffer] invalid INBOUND_BUFFER_MS, using 6000:", raw);
    return 6000;
  }
  return Math.min(Math.round(n), 60_000);
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });

/**
 * Fails open: a slow or broken store must never cost a reply. The AI turn reads the pending messages from the
 * message history, so the buffer only has to fire; a failed drain still reports one entry so the flush runs.
 */
export class FailOpenStore implements BufferStore {
  constructor(private inner: BufferStore, private timeoutMs = 1500) {}
  async append(key: string, text: string) {
    try {
      await withTimeout(this.inner.append(key, text), this.timeoutMs);
    } catch (e) {
      console.error("[inbound-buffer] append failed:", (e as Error).message);
    }
  }
  async drain(key: string) {
    try {
      return await withTimeout(this.inner.drain(key), this.timeoutMs);
    } catch (e) {
      console.error("[inbound-buffer] drain failed:", (e as Error).message);
      return ["(store unavailable)"];
    }
  }
}

/**
 * Redis store when REDIS_URL is set and the optional `redis` (node-redis v4+) package is installed; otherwise memory.
 * The package is loaded at runtime, so it is not a dependency of this project. The debounce timers live in this
 * process either way: Redis shares the pending list, it does not make a restart inside the window lossless.
 */
export async function bufferStoreFromEnv(env: Record<string, string | undefined>): Promise<{ store: BufferStore; kind: "redis" | "memory" }> {
  const url = env.REDIS_URL?.trim();
  if (url) {
    let client: (RedisLike & { on(e: string, f: (err: unknown) => void): unknown; connect(): Promise<unknown>; disconnect?(): Promise<unknown> }) | null = null;
    try {
      const { createRequire } = await import("node:module");
      const redis = createRequire(import.meta.url)("redis") as { createClient(o: { url: string }): NonNullable<typeof client> };
      client = redis.createClient({ url });
      client.on("error", (e) => console.error("[inbound-buffer] redis:", (e as Error)?.message ?? e)); // an unhandled 'error' would crash the process
      await withTimeout(client.connect(), 3000); // node-redis may retry forever: never block the server start
      return { store: new FailOpenStore(new RedisBufferStore(client)), kind: "redis" };
    } catch (e) {
      if (client?.disconnect) await client.disconnect().catch(() => undefined);
      console.warn("[inbound-buffer] REDIS_URL is set but redis is unavailable, using memory:", (e as Error).message);
    }
  }
  return { store: new MemoryBufferStore(), kind: "memory" };
}
