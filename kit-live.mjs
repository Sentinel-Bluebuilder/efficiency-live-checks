// ─── The kit on the real devnet, with faults on top ───
//   MINUTES=5 FAULTS=0.25 node kit-live.mjs
// Each bill has its own amount. The app dies at random moments, answers get lost, servers refuse or lag.
// At the end: every bill paid at most once, every "paid" really paid, and the wallet adds up to the lamport.
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import bs58 from 'bs58';
import { Rpc, GENESIS, Sender } from './kit/src/index.ts';
import { FileJournal } from './kit/src/journal-file.ts';
import { laneKey } from './lib/wallet.mjs';
import { sleep } from './lib/rpc.mjs';

const env = process.env, run = env.RUN || 'local', lane = env.LANE || '0', p = Number(env.FAULTS ?? 0.25), end = Date.now() + Number(env.MINUTES || 1) * 60_000, gap = Number(env.GAP_MS || 7000);
const urls = [env.RPC_URL || 'https://api.devnet.solana.com', ...(env.PAID_RPC_URL ? [env.PAID_RPC_URL] : [])], key = laneKey(run, lane), hits = {};
const chance = (name, q) => { if (Math.random() >= q) return false; hits[name] = (hits[name] ?? 0) + 1; return true; };
let quiet = true; // no faults during set-up and the final count
const faulty = async (u, init) => {
  if (quiet) return fetch(u, init);
  const send = String(init.body).includes('"sendTransaction"');
  if (chance('429', p / 3)) return new Response('', { status: 429 });
  if (chance('429 in a 200', p / 6)) return Response.json({ error: { code: -32429, message: 'rate limited' } });
  if (chance('never arrived', p / 6)) throw new TypeError('fetch failed');
  if (send && chance('send swallowed', p / 2)) return Response.json({ jsonrpc: '2.0', id: 1, result: 'taken, never forwarded' });
  const r = await fetch(u, init);
  if (chance(send ? 'send answer lost' : 'answer lost', send ? p : p / 6)) { await r.arrayBuffer(); throw new TypeError('socket hang up'); }
  if (chance('web page', p / 10)) { await r.arrayBuffer(); return new Response('<html>'); }
  return r;
};
const rpc = new Rpc(urls.map((url) => ({ url, perSecond: 5, burst: 6, methodPerSecond: { getSignatureStatuses: 1.5, sendTransaction: 2 } })), { fetcher: faulty });
if (await rpc.genesis() !== GENESIS.devnet) throw new Error('NOT DEVNET');
const dir = `journal-${run}-${lane}`, me = key.publicKey, balance = async () => (await rpc.call('getBalance', [me.toBase58(), { commitment: 'finalized' }])).value;
await sleep(3000);
const before = await balance(), bills = [], said = { paid: 0, unknown: 0, 'gave up': 0 };
const mem0 = process.memoryUsage().rss; quiet = false;
for (let n = 1; Date.now() < end; n++) {
  const bill = { n, sigs: [], said: null, t: Date.now(), tries: 0 }; bills.push(bill);
  try {
    while (!bill.said && bill.tries < 6) {
      bill.tries++;
      const bh = await rpc.call('getLatestBlockhash', [{ commitment: 'confirmed' }], { lane: 'money', attempts: 12 });
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: bh.value.blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 }), SystemProgram.transfer({ fromPubkey: me, toPubkey: me, lamports: n })] }).compileToV0Message());
      tx.sign([key]);
      const signature = bs58.encode(tx.signatures[0]); bill.sigs.push(signature);
      const kill = Math.random() < p ? AbortSignal.timeout(50 + Math.random() * 4000) : undefined; if (kill) hits['app killed'] = (hits['app killed'] ?? 0) + 1;
      let r = await new Sender(rpc, new FileJournal(dir)).send({ raw: tx.serialize(), signature, lastValidBlockHeight: bh.value.lastValidBlockHeight, blockhashSlot: bh.context.slot, key: `bill-${n}` }, { preflight: Math.random() < 0.5, ...(kill ? { signal: kill } : {}) });
      while (r.status === 'unknown') { hits.resumed = (hits.resumed ?? 0) + 1; [r] = await new Sender(rpc, new FileJournal(dir)).resume(); }
      bill.last = r.status;
      if (r.status === 'landed') bill.said = 'paid';
    }
    bill.said ??= 'gave up';
  } catch (err) { bill.said = 'gave up'; bill.why = String(err.message).slice(0, 150); if (bill.sigs.length && bill.last === undefined) throw err; }
  bill.ms = Date.now() - bill.t; said[bill.said]++;
  await sleep(gap - bill.ms);
}
// ─── Count on the chain ───
quiet = true; await sleep(45_000); // past the last expiry
const all = bills.flatMap((b) => b.sigs), on = new Map();
for (let i = 0; i < all.length; i += 200) { const part = all.slice(i, i + 200), r = await rpc.call('getSignatureStatuses', [part, { searchTransactionHistory: true }], { attempts: 12 }); part.forEach((s, k) => on.set(s, r.value[k] ? (r.value[k].err ? 'failed' : 'ok') : null)); }
const paid = (b) => b.sigs.filter((s) => on.get(s) === 'ok').length, fees = all.filter((s) => on.get(s)).length * 5000, after = await balance();
const twice = bills.filter((b) => paid(b) > 1).length, wrong = bills.filter((b) => (b.said === 'paid') !== (paid(b) === 1)).length, off = before - fees - after;
const ms = bills.filter((b) => b.said === 'paid').map((b) => b.ms).sort((a, b) => a - b), t = rpc.totals();
mkdirSync('out', { recursive: true });
appendFileSync(`out/kit-live-${run}-${lane}.json`, JSON.stringify({ bills, said, hits, usage: t }) + '\n');
console.log(`### Kit on devnet, lane ${lane}, fault level ${p}\n\nbills ${bills.length}, paid ${said.paid}, gave up ${said['gave up']}, **paid twice ${twice}**, **wrongly reported ${wrong}**, wallet off by ${off} lamports\n\ntime to known: median ${ms[ms.length >> 1]} ms, 95 % ${ms[Math.floor(ms.length * 0.95)]} ms; calls per bill ${(t.calls / bills.length).toFixed(1)}; memory ${(mem0 / 1e6) | 0} to ${(process.memoryUsage().rss / 1e6) | 0} MB\n\nfaults: ${JSON.stringify(hits)}`);
rmSync(dir, { recursive: true, force: true });
if (twice || wrong || off || !said.paid) process.exitCode = 1;
