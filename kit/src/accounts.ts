// ─── Account reads that find each other ───
// Reads asked for within a short window go out as one getMultipleAccounts (up to 100 addresses, one call, one credit).
import type { Lane, Rpc } from './rpc.ts';

export interface Account { data: string; owner: string; lamports: number; space: number }
export interface Read { account: Account | null; slot: number }
interface Ask { address: string; resolve: (r: Read) => void; reject: (e: unknown) => void }

export class Accounts {
  private readonly rpc: Rpc;
  private readonly windowMs: number;
  private readonly waiting = new Map<Lane, Ask[]>();
  constructor(rpc: Rpc, { windowMs = 10 }: { windowMs?: number } = {}) { this.rpc = rpc; this.windowMs = windowMs; }

  read(address: string, lane: Lane = 'user'): Promise<Read> {
    return new Promise((resolve, reject) => {
      let list = this.waiting.get(lane);
      if (!list) { this.waiting.set(lane, (list = [])); setTimeout(() => this.flush(lane), this.windowMs); }
      list.push({ address, resolve, reject });
    });
  }
  private flush(lane: Lane): void {
    const list = this.waiting.get(lane) ?? [];
    this.waiting.delete(lane);
    const by = new Map<string, Ask[]>();
    for (const a of list) { const l = by.get(a.address); if (l) l.push(a); else by.set(a.address, [a]); }
    const all = [...by.keys()];
    for (let i = 0; i < all.length; i += 100) {
      const part = all.slice(i, i + 100);
      this.rpc.call<{ context: { slot: number }; value: ({ data: [string, string]; owner: string; lamports: number; space: number } | null)[] }>('getMultipleAccounts', [part, { encoding: 'base64', commitment: 'confirmed' }], { lane })
        .then((r) => part.forEach((k, j) => {
          const v = r.value[j];
          const account = v ? { data: v.data[0], owner: v.owner, lamports: v.lamports, space: v.space } : null;
          for (const a of by.get(k)!) a.resolve({ account, slot: r.context.slot });
        }))
        .catch((err) => { for (const k of part) for (const a of by.get(k)!) a.reject(err); });
    }
  }
}
