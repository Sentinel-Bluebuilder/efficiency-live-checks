// ─── One sender, every practice a setting ───
// A policy says how a transaction is built, sent and followed. The engine does exactly that and reports what a user of
// that practice would have been told. The truth is checked against the chain later (audit in run.mjs).
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { RpcError, sleep } from './rpc.mjs';
import { compileV1 } from './v1.mjs';

export const BASE = {
  commitment: 'confirmed',
  watch: 'poll', // poll | ws | both
  firstMs: 1000, everyMs: 2000, // status reads
  resendMs: 5000, // 0 = never
  heightFirstMs: 10_000, heightEveryMs: 10_000, // expiry checks
  timeoutMs: 90_000,
  simulate: true, preflight: true, serverRetries: 3,
  cu: { mode: 'sim', margin: 1.2, floor: 20_000 }, // none | fixed {units} | sim {margin, floor}
  fee: { mode: 'median', cap: 100_000 }, // none | fixed {price} | median {cap, keepMs}
  blockhash: { keepMs: 0, commitment: 'confirmed' },
  format: 'v0', // legacy | v0 | v1
  rest: true, // after a refusal wait what the server asks (or 2 s) before the next read; false = keep the pace
};
const cache = { hash: null, fee: null };
export const resetCaches = () => { cache.hash = null; cache.fee = null; };

async function blockhash(rpc, p) {
  const h = cache.hash;
  if (h && h.c === p.blockhash.commitment && Date.now() - h.at < p.blockhash.keepMs) return h.v;
  const at = Date.now();
  const v = (await rpc.patient('getLatestBlockhash', [{ commitment: p.blockhash.commitment }])).value;
  cache.hash = { at, v, c: p.blockhash.commitment };
  return v;
}
async function price(rpc, p, ixs) {
  if (p.fee.mode === 'none') return 0;
  if (p.fee.mode === 'fixed') return p.fee.price;
  if (cache.fee && Date.now() - cache.fee.at < (p.fee.keepMs ?? 0)) return cache.fee.v;
  const accounts = [...new Set(ixs.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())))].slice(0, 128);
  const f = (await rpc.patient('getRecentPrioritizationFees', [accounts])).map((x) => x.prioritizationFee).filter((n) => n > 0).sort((a, b) => a - b);
  const v = Math.min(p.fee.cap, f[f.length >> 1] ?? 0);
  cache.fee = { at: Date.now(), v };
  return v;
}
function compile(p, payer, hash, ixs, signers, cfg) {
  if (p.format === 'v1') return compileV1(payer, hash, ixs, signers, cfg);
  if (p.format === 'legacy') {
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: hash }).add(...ixs);
    if (signers) tx.sign(...signers);
    return { raw: tx.serialize({ requireAllSignatures: Boolean(signers), verifySignatures: Boolean(signers) }), sig: signers ? bs58.encode(tx.signature) : null };
  }
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: hash, instructions: ixs }).compileToV0Message());
  if (signers) tx.sign(signers);
  return { raw: Buffer.from(tx.serialize()), sig: signers ? bs58.encode(tx.signatures[0]) : null };
}

/** Returns { outcome: ok | failed | refused | expired | unknown, sig, slot, ms:{build,send,known}, units, used, price } */
export async function send(rpc, ws, policy, ixs, signers) {
  const p = { ...BASE, ...policy }, payer = signers[0], ms = {};
  if (p.blockhash.ageMs) { cache.hash = null; await blockhash(rpc, { ...p, blockhash: { ...p.blockhash, keepMs: 0 } }); await sleep(p.blockhash.ageMs); }
  const t0 = Date.now(), out = { outcome: 'unknown', sig: null, ms };
  const bh = await blockhash(rpc, p.blockhash.ageMs ? { ...p, blockhash: { ...p.blockhash, keepMs: 600_000 } } : p);
  let limit = p.cu.mode === 'fixed' ? p.cu.units : 0;
  if (p.simulate || p.cu.mode === 'sim') {
    const probe = compile(p, payer, bh.blockhash, ixs, null, { units: 1_400_000, fee: 0 });
    const sim = (await rpc.patient('simulateTransaction', [probe.raw.toString('base64'), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: p.commitment }])).value;
    out.used = sim.unitsConsumed;
    if (sim.err) { out.outcome = 'refused'; out.why = `simulation: ${JSON.stringify(sim.err)}`; ms.known = Date.now() - t0; return out; }
    if (p.cu.mode === 'sim') limit = Math.min(1_400_000, Math.max(p.cu.floor, Math.ceil(sim.unitsConsumed * p.cu.margin) + (p.cu.add ?? 0)));
  }
  const micro = await price(rpc, p, ixs);
  const budget = [];
  const v1 = p.format === 'v1';
  if (limit && !v1) budget.push(ComputeBudgetProgram.setComputeUnitLimit({ units: limit }));
  if (micro && !v1) budget.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }));
  const { raw, sig } = compile(p, payer, bh.blockhash, [...budget, ...ixs], signers, { units: limit || 200_000, fee: Math.ceil((micro * limit) / 1e6) });
  Object.assign(out, { sig, units: limit, price: micro, bytes: raw.length });
  ms.build = Date.now() - t0;
  const b64 = raw.toString('base64');
  let settle; const landed = new Promise((r) => { settle = r; });
  const sentAt = Date.now();
  if (p.watch !== 'poll') await ws.watch(sig, p.commitment, (v) => settle({ ...v, via: 'ws' })).catch((err) => { out.wsError = err.message; });
  // ── send: a refused call is repeated, a lost answer is followed on the chain, the server's own "no" ends it ──
  for (let i = 0; ; i++) {
    try { await rpc.call('sendTransaction', [b64, { encoding: 'base64', skipPreflight: !p.preflight, preflightCommitment: p.commitment, maxRetries: p.serverRetries }], { timeoutMs: 30_000 }); break; } catch (err) {
      if (err.kind === 'refused' && i < 5) { await sleep(Math.max(err.retryAfterMs, 500 * 2 ** i)); continue; }
      if (err.kind === 'rpc' && !/already been processed/i.test(err.message)) { out.outcome = 'refused'; out.why = err.message.slice(0, 200); ms.known = Date.now() - t0; return out; }
      if (!(err instanceof RpcError)) throw err;
      out.lostReply = true; break;
    }
  }
  ms.send = Date.now() - sentAt;
  // ── follow ──
  const started = Date.now();
  let nextStatus = started + p.firstMs, nextResend = p.resendMs ? started + p.resendMs : Infinity, nextHeight = started + p.heightFirstMs, past = false, done = null;
  landed.then((v) => { done = v; });
  const level = p.commitment === 'finalized' ? ['finalized'] : ['confirmed', 'finalized'];
  let restUntil = 0;
  const quiet = async (fn) => { try { return await fn(); } catch (err) { if (!(err instanceof RpcError)) throw err; if (err.kind === 'refused' && p.rest) restUntil = Date.now() + Math.max(2000, err.retryAfterMs); return undefined; } };
  const status = (history) => quiet(async () => { const r = await rpc.call('getSignatureStatuses', [[sig], { searchTransactionHistory: history }]); return { slot: r.context.slot, v: r.value[0] }; });
  while (!done && Date.now() - started < p.timeoutMs) {
    const now = Date.now();
    if (now < restUntil) { await Promise.race([landed, sleep(restUntil - now)]); continue; }
    if (p.watch !== 'ws' && now >= nextStatus || past) {
      const st = await status(past);
      nextStatus = Date.now() + p.everyMs;
      if (st?.v && level.includes(st.v.confirmationStatus)) { done = { slot: st.v.slot, err: st.v.err, via: 'poll' }; break; }
      if (past && st && !st.v && st.slot >= past) { out.outcome = 'expired'; ms.known = Date.now() - t0; return out; }
      if (past) await sleep(p.rest ? 1000 : p.everyMs);
    }
    if (!past && now >= nextResend) { nextResend = now + p.resendMs; await quiet(() => rpc.call('sendTransaction', [b64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }])); out.resent = (out.resent ?? 0) + 1; }
    if (!past && now >= nextHeight) {
      nextHeight = now + p.heightEveryMs;
      const h = await quiet(() => rpc.call('getEpochInfo', [{ commitment: p.commitment }])); // block height and slot from one server, one call
      if (h && h.blockHeight > bh.lastValidBlockHeight) past = h.absoluteSlot;
    }
    const wake = Math.min(p.watch === 'ws' ? Infinity : nextStatus, nextResend, nextHeight, started + p.timeoutMs);
    await Promise.race([landed, sleep(Math.min(1000, Math.max(5, wake - Date.now())))]);
  }
  ms.known = Date.now() - t0; ms.follow = Date.now() - sentAt;
  if (done) { out.outcome = done.err ? 'failed' : 'ok'; out.slot = done.slot; out.via = done.via; if (done.err) out.why = JSON.stringify(done.err); }
  return out;
}
