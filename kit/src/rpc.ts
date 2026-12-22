// ─── The one door to every Solana RPC server ───
// Limits, lanes, resting servers, deadlines and counting sit here, so no caller can go around them.
import { RpcError, hostOf, sleep } from './errors.ts';

/** money before people before background */
export type Lane = 'money' | 'user' | 'background';
const LANES: readonly Lane[] = ['money', 'user', 'background'];

export interface ServerConfig {
  url: string;
  /** calls per second in all, and per method */
  perSecond?: number;
  methodPerSecond?: Record<string, number>;
  /** calls that may go at once after a quiet time */
  burst?: number;
  /** first rest after a refusal or a failure; doubles each time in a row, up to restMaxMs */
  restMs?: number;
  restMaxMs?: number;
}
export interface CallOptions { lane?: Lane; timeoutMs?: number; attempts?: number; avoid?: string; signal?: AbortSignal }
export interface Usage { calls: number; credits: number; busy: number; lost: number; bytes: number; methods: Record<string, number> }
export interface Answer<T> { value: T; server: string }

const credits = (method: string): number => (method === 'getProgramAccounts' ? 10 : 1);

class Bucket {
  private tokens: number;
  private at: number;
  readonly rate: number;
  readonly size: number;
  private readonly now: () => number;
  constructor(rate: number, size: number, now: () => number) { this.rate = rate; this.size = size; this.tokens = size; this.now = now; this.at = now(); }
  /** ms until a token is there; 0 = now */
  wait(): number {
    const t = this.now();
    this.tokens = Math.min(this.size, this.tokens + (Math.max(0, t - this.at) / 1000) * this.rate);
    this.at = t;
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rate) * 1000);
  }
  take(): void { this.tokens -= 1; }
}

class Server {
  readonly url: string;
  readonly name: string;
  restUntil = 0;
  private strikes = 0;
  private readonly total: Bucket;
  private readonly methods = new Map<string, Bucket>();
  private readonly config: ServerConfig;
  private readonly now: () => number;
  constructor(config: ServerConfig, index: number, now: () => number) {
    this.config = config; this.now = now; this.url = config.url; this.name = `${index}:${hostOf(config.url)}`;
    this.total = new Bucket(config.perSecond ?? 8, config.burst ?? 8, now);
  }
  private bucket(method: string): Bucket {
    let b = this.methods.get(method);
    if (!b) {
      const rate = this.config.methodPerSecond?.[method] ?? Math.min(this.config.perSecond ?? 8, 3);
      b = new Bucket(rate, Math.max(1, Math.min(this.config.burst ?? 8, Math.ceil(rate * 2))), this.now);
      this.methods.set(method, b);
    }
    return b;
  }
  wait(method: string): number { return Math.max(this.restUntil - this.now(), this.total.wait(), this.bucket(method).wait()); }
  take(method: string): void { this.total.take(); this.bucket(method).take(); }
  good(): void { this.strikes = 0; }
  /** Leave it alone for a while: longer each time in a row, never above restMaxMs unless the server asks for more. */
  rest(atLeastMs: number): void {
    this.strikes += 1;
    const own = Math.min(this.config.restMaxMs ?? 15_000, (this.config.restMs ?? 1000) * 2 ** (this.strikes - 1));
    this.restUntil = Math.max(this.restUntil, this.now() + Math.max(atLeastMs, own));
  }
}

interface Waiting { lane: Lane; method: string; avoid: string | undefined; start: (s: Server) => void }

export class Rpc {
  readonly servers: readonly Server[];
  readonly usage: Record<string, Usage> = {};
  private readonly queue: Waiting[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private id = 0;
  private readonly fetcher: typeof fetch;

  constructor(servers: ServerConfig[], { fetcher = fetch, now = () => performance.now() }: { fetcher?: typeof fetch; now?: () => number } = {}) {
    if (!servers.length) throw new Error('at least one RPC server');
    this.fetcher = (...a) => fetcher(...a); // a browser's fetch must not be called as a method
    this.servers = servers.map((c, i) => new Server(c, i, now));
    for (const s of this.servers) this.usage[s.name] = { calls: 0, credits: 0, busy: 0, lost: 0, bytes: 0, methods: {} };
  }

  /** Repeat only what is harmless to repeat. Sends use `once`. */
  async call<T>(method: string, params: unknown[] = [], options: CallOptions = {}): Promise<T> {
    return (await this.ask<T>(method, params, options)).value;
  }

  async ask<T>(method: string, params: unknown[] = [], options: CallOptions = {}): Promise<Answer<T>> {
    const attempts = options.attempts ?? Math.max(4, this.servers.length + 1);
    let avoid = options.avoid;
    for (let i = 1; ; i++) {
      try { return await this.once<T>(method, params, { ...options, ...(avoid ? { avoid } : {}) }); } catch (err) {
        if (!(err instanceof RpcError) || err.kind === 'answer' || i >= attempts || options.signal?.aborted) throw err;
        avoid = (err as RpcError & { server?: string }).server;
      }
    }
  }

  /** One try on one server. The error says whether the server can have acted on it, and which server it was. */
  async once<T>(method: string, params: unknown[] = [], options: CallOptions = {}): Promise<Answer<T>> {
    const server = await this.turn(method, options);
    const u = this.usage[server.name]!;
    u.calls += 1; u.credits += credits(method); u.methods[method] = (u.methods[method] ?? 0) + 1;
    const fail = (kind: 'busy' | 'answer' | 'lost', message: string, extra = {}): never => {
      if (kind === 'busy') u.busy += 1;
      if (kind === 'lost') u.lost += 1;
      throw Object.assign(new RpcError(kind, `${method}: ${message}`, extra), { server: server.name });
    };
    const limit = AbortSignal.timeout(options.timeoutMs ?? 12_000);
    let res: Response, text: string;
    try {
      res = await this.fetcher(server.url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: options.signal ? AbortSignal.any([limit, options.signal]) : limit,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      });
      text = await res.text();
    } catch (err) {
      server.rest(0);
      return fail('lost', (err as Error).name); // the message can hold the address
    }
    u.bytes += text.length;
    let json: { result?: T; error?: { code: number; message: string; data?: unknown } } | null = null;
    try { json = JSON.parse(text); } catch (err) { if (res.ok) { server.rest(0); return fail('lost', `unreadable answer, ${(err as Error).name}`); } }
    const code = json?.error?.code;
    const retryAfterMs = Number(res.headers.get('retry-after')) * 1000 || 0;
    if (res.status === 429 || code === 429 || code === -32429) { server.rest(retryAfterMs); return fail('busy', 'too many requests', { retryAfterMs }); }
    // The node says it is behind: it did nothing, another server can.
    if (code === -32005 || code === -32016) { server.rest(1000); return fail('busy', 'server is behind'); }
    if (json?.error && code !== -32603) { server.good(); return fail('answer', json.error.message, { code, data: json.error.data }); }
    if (!res.ok || !json || json.error || json.result === undefined) { server.rest(0); return fail('lost', `HTTP ${res.status}${code ? `, ${code}` : ''}`); }
    server.good();
    return { value: json.result, server: server.name };
  }

  // ─── Whose turn ───
  private turn(method: string, { lane = 'user', avoid, signal }: CallOptions): Promise<Server> {
    return new Promise((resolve, reject) => {
      const job: Waiting = { lane, method, avoid, start: (s) => { signal?.removeEventListener('abort', stop); resolve(s); } };
      const stop = (): void => { const i = this.queue.indexOf(job); if (i >= 0) this.queue.splice(i, 1); reject(new RpcError('busy', `${method}: cancelled before it was sent`)); };
      if (signal?.aborted) { stop(); return; }
      signal?.addEventListener('abort', stop, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }
  private pump(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    let next = Infinity;
    for (const lane of LANES) {
      const held = new Set<string>(); // keep the order inside a lane, per method
      for (const job of this.queue.filter((q) => q.lane === lane)) {
        if (held.has(job.method)) continue;
        const free = this.servers.map((s) => ({ s, wait: s.wait(job.method) }));
        const usable = free.filter((x) => x.s.name !== job.avoid || free.length === 1);
        const now = usable.find((x) => x.wait === 0) ?? free.find((x) => x.wait === 0 && usable.every((y) => y.wait > 2000));
        if (now) { now.s.take(job.method); this.queue.splice(this.queue.indexOf(job), 1); job.start(now.s); } else { held.add(job.method); next = Math.min(next, ...free.map((x) => x.wait)); }
      }
    }
    if (this.queue.length) this.timer = setTimeout(() => this.pump(), Math.min(1000, Math.max(5, next)));
  }

  totals(): Usage {
    const t: Usage = { calls: 0, credits: 0, busy: 0, lost: 0, bytes: 0, methods: {} };
    for (const u of Object.values(this.usage)) {
      t.calls += u.calls; t.credits += u.credits; t.busy += u.busy; t.lost += u.lost; t.bytes += u.bytes;
      for (const [k, v] of Object.entries(u.methods)) t.methods[k] = (t.methods[k] ?? 0) + v;
    }
    return t;
  }
  /** Which network this is. Compare with GENESIS before anything is signed. */
  genesis(): Promise<string> { return this.call<string>('getGenesisHash'); }
}
export const GENESIS = { devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } as const;
export { sleep };
