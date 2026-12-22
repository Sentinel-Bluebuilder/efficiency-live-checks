// ─── What the program's real transactions cost (reads only) ───
//   SAMPLE=600 RPC_URL=… node onchain.mjs   → out/onchain.json and a table
import { mkdirSync, writeFileSync } from 'node:fs';
import bs58 from 'bs58';
import { Rpc, sleep } from './lib/rpc.mjs';
const PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs', BUDGET = 'ComputeBudget111111111111111111111111111111';
const rpc = new Rpc(process.env.RPC_URL || 'https://api.devnet.solana.com'), want = Number(process.env.SAMPLE || 60), pause = Number(process.env.PAUSE_MS || 1100);
await rpc.assertDevnet();
let sigs = [], before;
while (sigs.length < Number(process.env.SPAN || 5000)) { const p = await rpc.patient('getSignaturesForAddress', [PROGRAM, { limit: 1000, ...(before ? { before } : {}) }]); if (!p.length) break; sigs.push(...p); before = p.at(-1).signature; await sleep(pause); }
const span = [sigs.at(-1), sigs[0]].map((s) => new Date(s.blockTime * 1000).toISOString().slice(0, 16));
const step = Math.max(1, Math.floor(sigs.length / want)), pick = sigs.filter((_, i) => i % step === 0).slice(0, want), rows = [];
for (const s of pick) {
  const t = await rpc.patient('getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]).catch((err) => { console.error(err.message.slice(0, 120)); return null; });
  await sleep(pause);
  if (!t) continue;
  const m = t.transaction.message, keys = [...m.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])];
  let limit = m.transactionConfig?.computeUnitLimit ?? null, micro = m.transactionConfig?.priorityFee ? 1 : 0;
  for (const ix of m.instructions) if (keys[ix.programIdIndex] === BUDGET) { const d = Buffer.from(bs58.decode(ix.data)); if (d[0] === 2) limit = d.readUInt32LE(1); if (d[0] === 3) micro = Number(d.readBigUInt64LE(1)); }
  const names = [], stack = [];
  for (const l of t.meta.logMessages ?? []) { const inv = /^Program (\w+) invoke \[(\d+)\]/.exec(l); if (inv) stack[inv[2] - 1] = inv[1]; const n = /^Program log: Instruction: (\w+)/.exec(l); const depth = stack.length; if (n && stack[0] === PROGRAM && (!inv) && depth >= 1 && stack[depth - 1] === PROGRAM) names.push(n[1]); if (/^Program \w+ (success|failed)/.test(l)) stack.pop(); }
  rows.push({ action: names.join('+') || 'other', version: t.version, used: t.meta.computeUnitsConsumed, limit, micro, fee: t.meta.fee, signers: m.header.numRequiredSignatures, err: t.meta.err, loaded: t.meta.loadedAccountsDataSize });
}
mkdirSync('out', { recursive: true });
writeFileSync('out/onchain.json', JSON.stringify({ span, total: sigs.length, failed: sigs.filter((s) => s.err).length, rows }));
const med = (a) => { const b = a.filter((x) => x != null).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : '-'; }, by = Map.groupBy(rows, (r) => r.action);
console.log(`\n### Real program transactions, ${span.join(' to ')}\n\n${sigs.length} signatures, ${sigs.filter((s) => s.err).length} failed on chain; ${rows.length} read.\n\n| Action | n | failed | units used (median) | most | units asked (median) | no limit set | formats | fee | price > 0 |\n|---|---|---|---|---|---|---|---|---|---|`);
for (const [k, g] of [...by].sort((a, b) => b[1].length - a[1].length)) console.log(`| ${k} | ${g.length} | ${g.filter((r) => r.err).length} | ${med(g.map((r) => r.used))} | ${Math.max(...g.map((r) => r.used ?? 0))} | ${med(g.map((r) => r.limit))} | ${g.filter((r) => r.limit == null).length} | ${[...new Set(g.map((r) => r.version))].join(' ')} | ${med(g.map((r) => r.fee))} | ${g.filter((r) => r.micro > 0).length} |`);
