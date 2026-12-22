// ─── Fund the lanes, bring everything back ───
//   RUN=… LANES=8 SOL=0.05 node money.mjs fund | sweep
import { mkdirSync, appendFileSync } from 'node:fs';
import { SystemProgram } from '@solana/web3.js';
import { Rpc, sleep } from './lib/rpc.mjs';
import { benchKey, laneKey } from './lib/wallet.mjs';
import { send } from './lib/engine.mjs';
const [what] = process.argv.slice(2), run = process.env.RUN || 'local', lanes = Number(process.env.LANES || 1), rpc = new Rpc(process.env.RPC_URL || 'https://api.devnet.solana.com');
await rpc.assertDevnet();
const bench = benchKey(), policy = { firstMs: 1000, everyMs: 1000, fee: { mode: 'none' }, cu: { mode: 'none' }, simulate: false };
mkdirSync('out', { recursive: true });
const log = (r, from, to, lamports) => { const line = [new Date().toISOString(), r.sig, from, to, 'SOL', lamports / 1e9, 5000, `${what} run ${run}`].join(','); console.log(line, r.outcome); appendFileSync(`out/ledger-${what}-${run}.csv`, line + '\n'); };
const bal = async (k) => (await rpc.patient('getBalance', [k.publicKey.toBase58(), { commitment: 'confirmed' }])).value;
let bad = 0;
if (what === 'fund') {
  const lamports = Math.round(Number(process.env.SOL || 0.02) * 1e9), keys = Array.from({ length: lanes }, (_, i) => laneKey(run, i));
  const r = await send(rpc, null, policy, keys.map((k) => SystemProgram.transfer({ fromPubkey: bench.publicKey, toPubkey: k.publicKey, lamports })), [bench]);
  log(r, bench.publicKey.toBase58(), `${lanes} lanes`, lamports * lanes);
  if (r.outcome !== 'ok') throw new Error(`funding: ${r.outcome} ${r.why ?? ''}`);
} else if (what === 'sweep') {
  for (let i = 0; i < lanes; i++) {
    const k = laneKey(run, i), have = await bal(k);
    if (have <= 5000) continue;
    const r = await send(rpc, null, policy, [SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: bench.publicKey, lamports: have - 5000 })], [k]); // to exactly 0
    log(r, k.publicKey.toBase58(), bench.publicKey.toBase58(), have - 5000);
    if (r.outcome !== 'ok') bad++;
    await sleep(500);
  }
} else throw new Error('fund or sweep');
console.log(`bench wallet ${(await bal(bench)) / 1e9} SOL`);
process.exitCode = bad ? 1 : 0;
