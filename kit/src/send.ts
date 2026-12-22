// ─── Send one signed transaction and find out what became of it ───
// Works on signed bytes only, so any library, wallet and transaction format fits.
//
// The rules that keep money safe:
//   1. The signature is known and written down BEFORE the first send. A crash can then never hide a payment.
//   2. The same bytes can land once only, so sending them again is harmless. A NEW transaction for the same payment is
//      allowed only after `expired`, `failed` or `refused`. Never after `unknown`.
//   3. A lost answer is not a failure. The chain decides.
//   4. `expired` needs proof: a finalized height past the last valid block, and a "not found" from a server that has
//      seen that far. A server that is behind says "not found" about payments that went through.
import { RpcError, sleep } from './errors.ts';
import type { Rpc } from './rpc.ts';

export interface SignedTx {
  raw: Uint8Array;
  signature: string;
  lastValidBlockHeight: number;
  /** context slot of the answer that gave the blockhash */
  blockhashSlot: number;
  /** the payment this is for, e.g. "withdraw:42". One open transaction per key. */
  key?: string;
}
export type Outcome =
  | { status: 'landed'; signature: string; slot: number }
  | { status: 'failed'; signature: string; slot: number; error: unknown } // on chain, fee paid, nothing moved
  | { status: 'refused'; signature: string; reason: string; data?: unknown } // never went out
  | { status: 'expired'; signature: string } // can never land
  | { status: 'unknown'; signature: string }; // may still land: do not pay again, call resume()

export interface JournalEntry { signature: string; raw: string; lastValidBlockHeight: number; blockhashSlot: number; key: string; at: number }
/** Must be on disk when `put` resolves. */
export interface Journal {
  put(entry: JournalEntry): Promise<void>;
  remove(signature: string): Promise<void>;
  list(): Promise<JournalEntry[]>;
}

export interface Timing { firstMs: number; everyMs: number; resendMs: number; expiryMs: number; timeoutMs: number }
export const TIMING: Timing = { firstMs: 1000, everyMs: 1000, resendMs: 4000, expiryMs: 5000, timeoutMs: 120_000 };

export interface SendOptions { timing?: Partial<Timing>; preflight?: boolean; signal?: AbortSignal; onSent?: (signature: string) => void }

/** Answers that prove the server did not pass the transaction on: failed its check, bad signature, unreadable, unknown call. */
const REFUSALS = new Set([-32002, -32003, -32600, -32601, -32602]);

const toBase64 = (b: Uint8Array): string => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
interface Status { slot: number; err: unknown; confirmationStatus: string | null }

export class PendingPaymentError extends Error {
  readonly signature: string;
  constructor(key: string, signature: string) { super(`"${key}" already has an open transaction ${signature}: resume it first`); this.name = 'PendingPaymentError'; this.signature = signature; }
}

export class Sender {
  private readonly rpc: Rpc;
  private readonly journal: Journal;
  private readonly open = new Map<string, string>(); // key -> signature, while this process works on it
  constructor(rpc: Rpc, journal: Journal) { this.rpc = rpc; this.journal = journal; }

  async send(tx: SignedTx, options: SendOptions = {}): Promise<Outcome> {
    const key = tx.key ?? tx.signature;
    const busy = this.open.get(key);
    if (busy) throw new PendingPaymentError(key, busy);
    this.open.set(key, tx.signature); // before the first await, so two callers cannot both pass
    try {
      const old = (await this.journal.list()).find((e) => e.key === key && e.signature !== tx.signature);
      if (old) throw new PendingPaymentError(key, old.signature);
      const entry: JournalEntry = { signature: tx.signature, raw: toBase64(tx.raw), lastValidBlockHeight: tx.lastValidBlockHeight, blockhashSlot: tx.blockhashSlot, key, at: Date.now() };
      await this.journal.put(entry);
      return await this.run(entry, options, true);
    } finally { this.open.delete(key); }
  }

  /** After a restart, or after `unknown`: finish what was open. Call it before any new payment. */
  async resume(options: SendOptions = {}): Promise<Outcome[]> {
    const out: Outcome[] = [];
    for (const entry of await this.journal.list()) {
      if (this.open.has(entry.key)) continue;
      this.open.set(entry.key, entry.signature);
      try { out.push(await this.run(entry, options, false)); } finally { this.open.delete(entry.key); }
    }
    return out;
  }

  private async run(entry: JournalEntry, options: SendOptions, first: boolean): Promise<Outcome> {
    const t = { ...TIMING, ...options.timing };
    let result: Outcome | null = null;
    if (first) result = await this.firstSend(entry, options);
    result ??= await this.follow(entry, t, options);
    if (result.status !== 'unknown') await this.journal.remove(entry.signature);
    return result;
  }

  private transmit(entry: JournalEntry, preflight: boolean, avoid?: string, signal?: AbortSignal): Promise<{ server: string }> {
    return this.rpc.once<string>('sendTransaction', [entry.raw, { encoding: 'base64', skipPreflight: !preflight, preflightCommitment: 'confirmed', maxRetries: 0 }], { lane: 'money', timeoutMs: 15_000, ...(avoid ? { avoid } : {}), ...(signal ? { signal } : {}) });
  }

  /** null = it is (or may be) out there: follow it. */
  private async firstSend(entry: JournalEntry, options: SendOptions): Promise<Outcome | null> {
    let maybeOut = false; // an earlier try may have gone through: from then on no server's "no" counts
    let avoid: string | undefined;
    for (let i = 0; i < 6; i++) {
      try {
        await this.transmit(entry, options.preflight ?? false, avoid, options.signal);
        options.onSent?.(entry.signature);
        return null;
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
        avoid = (err as RpcError & { server?: string }).server;
        if (err.kind === 'lost') { maybeOut = true; continue; }
        if (err.kind === 'answer') {
          if (/already been processed/i.test(err.message)) return null;
          if (!maybeOut && REFUSALS.has(err.code ?? 0)) return { status: 'refused', signature: entry.signature, reason: err.message, data: err.data };
          return null;
        }
      }
    }
    return maybeOut ? null : { status: 'refused', signature: entry.signature, reason: 'every server was busy' };
  }

  private async follow(entry: JournalEntry, t: Timing, options: SendOptions): Promise<Outcome> {
    const { signature } = entry, started = performance.now();
    const elapsed = (): number => performance.now() - started; // not the wall clock: that one can jump
    // Every call, its wait in the queue included, ends with the follow time.
    const limit = AbortSignal.timeout(t.timeoutMs), signal = options.signal ? AbortSignal.any([limit, options.signal]) : limit;
    let nextStatus = t.firstMs, nextSend = t.resendMs, nextHeight = t.expiryMs, pastSlot = 0;
    while (elapsed() < t.timeoutMs && !options.signal?.aborted) {
      const now = elapsed();
      if (now >= nextStatus) {
        const st = await this.quiet(() => this.rpc.once<{ context: { slot: number }; value: (Status | null)[] }>('getSignatureStatuses', [[signature], { searchTransactionHistory: pastSlot > 0 }], { lane: 'money', timeoutMs: 8000, signal }));
        nextStatus = elapsed() + t.everyMs;
        const v = st?.value.value[0];
        if (v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) {
          return v.err ? { status: 'failed', signature, slot: v.slot, error: v.err } : { status: 'landed', signature, slot: v.slot };
        }
        if (st && v === null && pastSlot && st.value.context.slot >= pastSlot && await this.remembers(st.server, entry, st.value.context.slot, signal)) return { status: 'expired', signature };
      }
      if (!pastSlot && now >= nextSend) { nextSend = now + t.resendMs; await this.quiet(() => this.transmit(entry, false, undefined, signal)); }
      if (!pastSlot && now >= nextHeight) {
        nextHeight = now + t.expiryMs;
        const e = await this.quiet(() => this.rpc.once<{ blockHeight: number; absoluteSlot: number }>('getEpochInfo', [{ commitment: 'finalized' }], { lane: 'money', timeoutMs: 8000, signal }));
        if (e && e.value.blockHeight > entry.lastValidBlockHeight) { pastSlot = e.value.absoluteSlot; nextStatus = 0; continue; }
      }
      await sleep(Math.min(nextStatus, pastSlot ? Infinity : nextSend, pastSlot ? Infinity : nextHeight, t.timeoutMs) - elapsed());
    }
    return { status: 'unknown', signature };
  }

  /** Servers keep recent results for about 300 slots; later "not found" counts only if the server's history goes back far enough. */
  private async remembers(_server: string, entry: JournalEntry, slot: number, signal: AbortSignal): Promise<boolean> {
    if (slot - entry.blockhashSlot < 250) return true;
    const first = await this.quiet(() => this.rpc.once<number>('getFirstAvailableBlock', [], { lane: 'money', signal }));
    return first !== undefined && first.server === _server && first.value <= entry.blockhashSlot;
  }

  /** A read that fails says nothing about the payment: undefined, and the loop goes on. */
  private async quiet<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try { return await fn(); } catch (err) { if (!(err instanceof RpcError)) throw err; return undefined; }
  }
}
