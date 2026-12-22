// ─── Compute limit and priority fee ───
import type { Rpc } from './rpc.ts';
import { RpcError } from './errors.ts';

export const COMPUTE = { margin: 1.2, floor: 5_000, ceiling: 1_400_000 };
/** From the units a simulation used. */
export const computeLimit = (used: number, c = COMPUTE): number => Math.min(c.ceiling, Math.max(c.floor, Math.ceil(used * c.margin)));
/** Priority fee in lamports: charged on the limit ASKED for, not on what was used. */
export const priorityLamports = (microPerUnit: number, limit: number): number => Math.ceil((microPerUnit * limit) / 1e6);

export class PriorityFee {
  private readonly rpc: Rpc;
  private readonly cap: number;
  private readonly keepMs: number;
  private last: { at: number; value: number } | null = null;
  constructor(rpc: Rpc, { capMicroLamports = 100_000, keepMs = 60_000 } = {}) { this.rpc = rpc; this.cap = capMicroLamports; this.keepMs = keepMs; }
  /** Median of the recent fees above zero for these writable accounts; 0 when nobody pays or the read fails. */
  async get(writable: string[]): Promise<number> {
    if (this.last && performance.now() - this.last.at < this.keepMs) return this.last.value;
    try {
      const fees = await this.rpc.call<{ prioritizationFee: number }[]>('getRecentPrioritizationFees', [writable.slice(0, 128)], { lane: 'money', attempts: 1, timeoutMs: 5000 });
      const v = fees.map((f) => f.prioritizationFee).filter((n) => n > 0).sort((a, b) => a - b);
      this.last = { at: performance.now(), value: Math.min(this.cap, v[v.length >> 1] ?? 0) };
      return this.last.value;
    } catch (err) { if (!(err instanceof RpcError)) throw err; return this.last?.value ?? 0; }
  }
}
