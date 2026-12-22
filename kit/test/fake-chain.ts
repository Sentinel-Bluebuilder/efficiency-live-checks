// ─── A chain that tells the truth, and servers that do not ───
// Time is scaled: a block takes BLOCK ms. `landed` is the truth every report is compared with.
import type { ServerConfig } from '../src/rpc.ts';
export const BLOCK = 2;
export interface Faults { busy?: number; busy200?: number; lostBefore?: number; lostAfter?: number; garbage?: number; internal?: number; drop?: number; behind?: number; preflightNo?: number }
export interface FakeServer { lag: number; faults: Faults; gone?: boolean }

export class FakeChain {
  private readonly t0 = performance.now();
  readonly landed = new Map<string, number>(); // signature -> slot
  readonly valid = new Map<string, number>(); // signature -> last valid height
  readonly servers: FakeServer[];
  private readonly rand: () => number;
  asked = 0;
  constructor(servers: FakeServer[], rand: () => number) { this.servers = servers; this.rand = rand; }
  height(): number { return 1000 + Math.floor((performance.now() - this.t0) / BLOCK); }
  configs(): ServerConfig[] { return this.servers.map((_, i) => ({ url: `http://s${i}.test/?key=secret`, perSecond: 1e6, burst: 1e6, restMs: 1, restMaxMs: 20, methodPerSecond: new Proxy({}, { get: () => 1e6 }) as Record<string, number> })); }

  fetcher = async (input: unknown, init?: RequestInit): Promise<Response> => {
    this.asked += 1;
    const s = this.servers[Number(/s(\d+)\./.exec(String(input))![1])]!, f = s.faults;
    const { method, params, id } = JSON.parse(String(init!.body)) as { method: string; params: any[]; id: number };
    const hit = (p = 0): boolean => this.rand() < p;
    await new Promise((r) => setTimeout(r, this.rand() * 2));
    if (s.gone || hit(f.lostBefore)) throw new TypeError('fetch failed');
    if (hit(f.busy)) return new Response('busy', { status: 429 });
    if (hit(f.busy200)) return Response.json({ jsonrpc: '2.0', id, error: { code: -32429, message: 'rate limited' } });
    if (hit(f.behind)) return Response.json({ jsonrpc: '2.0', id, error: { code: -32005, message: 'Node is behind' } });
    const body = this.answer(s, method, params);
    if (hit(f.lostAfter)) throw new TypeError('socket hang up');
    if (hit(f.garbage)) return new Response('<html>', { status: 200 });
    if (hit(f.internal)) return Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
    return Response.json({ jsonrpc: '2.0', id, ...body });
  };
  private answer(s: FakeServer, method: string, params: any[]): object {
    const seen = this.height() - s.lag;
    switch (method) {
      case 'getEpochInfo': return { result: { blockHeight: seen - 1, absoluteSlot: seen - 1 } };
      case 'getFirstAvailableBlock': return { result: 0 };
      case 'getSignatureStatuses': {
        const at = this.landed.get(params[0][0]);
        return { result: { context: { slot: seen }, value: [at !== undefined && at <= seen ? { slot: at, err: null, confirmationStatus: at < seen ? 'finalized' : 'processed' } : null] } };
      }
      case 'sendTransaction': {
        const sig = atob(params[0]);
        if (!params[1].skipPreflight) {
          const at = this.landed.get(sig);
          if (at !== undefined && at <= seen) return { error: { code: -32002, message: 'Transaction simulation failed: This transaction has already been processed' } };
          // what a second look at a payment that already went through says: the money is gone
          if (this.rand() < (s.faults.preflightNo ?? 0)) return { error: { code: -32002, message: 'Transaction simulation failed: insufficient funds' } };
        }
        if (this.rand() >= (s.faults.drop ?? 0)) {
          const block = this.height() + 1 + Math.floor(this.rand() * 6); // some land in the very last valid block
          if (block <= this.valid.get(sig)! && !this.landed.has(sig)) this.landed.set(sig, block);
        }
        return { result: sig };
      }
      default: return { error: { code: -32601, message: `no ${method}` } };
    }
  }
}
export function seeded(seed: number): () => number { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
