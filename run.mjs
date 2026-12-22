// ─── Run one lane of one race ───
//   RACE=confirm ROUNDS=5 RUN=local LANE=0 GAP_MS=7000 RPC_URL=… node run.mjs
// Each round runs every variant once in a new random order. Raw rows go to out/<race>-<run>-<lane>.jsonl.
import { appendFileSync, mkdirSync } from 'node:fs';
import { SystemProgram } from '@solana/web3.js';
import { Rpc, Signatures, sleep } from './lib/rpc.mjs';
import { laneKey } from './lib/wallet.mjs';
import { send, resetCaches } from './lib/engine.mjs';
import { RACES, policyOf } from './races/index.mjs';
import { tokenWork } from './lib/token-work.mjs';

const env = process.env, race = env.RACE || 'confirm', run = env.RUN || 'local', lane = env.LANE || '0';
const rounds = Number(env.ROUNDS || 3), gap = Number(env.GAP_MS || 7000), url = env.RPC_URL || 'https://api.devnet.solana.com';
if (!RACES[race]) throw new Error(`no race ${race}`);
const rpc = new Rpc(url), ws = new Signatures(env.WS_URL || url.replace(/^http/, 'ws'), rpc), key = laneKey(run, lane);
const file = `out/${race}-${run}-${lane}.jsonl`;
mkdirSync('out', { recursive: true });
await rpc.assertDevnet();
const rows = [], names = Object.keys(RACES[race].variants);
let n = Date.now() % 100_000;
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const work = RACES[race].work === 'token' ? await tokenWork(rpc, run, lane, key) : null;
const deadline = Date.now() + Number(env.MAX_MIN || 40) * 60_000;
rounds: for (let r = 0; r < rounds; r++) {
  for (const name of shuffle([...names])) {
    if (Date.now() > deadline) { console.log('time is up'); break rounds; }
    const begun = Date.now();
    resetCaches();
    for (let b = 0; b < (RACES[race].burst ?? 1); b++) {
    let row;
    const at = Date.now(), meter = rpc.start();
    // A new amount each time: two equal messages on one blockhash are ONE transaction.
    const ix = SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: key.publicKey, lamports: ++n });
    const policy = policyOf(race, name);
    try { row = work ? await work.cycle(policy, (p, ixs, signers) => send(rpc, ws, p, ixs, signers)) : await send(rpc, ws, policy, [ix], [key]); } catch (err) { row = { outcome: 'crash', why: String(err.message).slice(0, 200), ms: { known: Date.now() - at } }; }
    row = { race, variant: name, round: r, step: b, lane, at: new Date(at).toISOString(), ...row, rpc: meter };
    rows.push(row);
    }
    await sleep(gap - (Date.now() - begun));
  }
}
// ─── Audit: what the chain says against what was reported ───
rpc.meter = null;
await sleep(5000);
const sigs = rows.flatMap((row) => (row.steps ?? [row]).filter((x) => x.sig));
for (let i = 0; i < sigs.length; i += 200) {
  const part = sigs.slice(i, i + 200);
  const st = await rpc.patient('getSignatureStatuses', [part.map((x) => x.sig), { searchTransactionHistory: true }]);
  part.forEach((x, k) => { const v = st.value[k]; x.truth = v ? (v.err ? 'failed' : 'ok') : 'never'; x.truthSlot = v?.slot; });
}
for (const x of rows.filter((r) => r.steps)) { const t = x.steps.map((y) => y.truth); x.truth = t.includes('failed') ? 'failed' : t.includes('never') ? 'never' : 'ok'; }
if (work) await work.finish(send);
for (const x of rows) {
  x.wrong = (x.outcome === 'ok' && x.truth !== 'ok') || (['expired', 'refused'].includes(x.outcome) && x.truth && x.truth !== 'never') || (x.outcome === 'failed' && x.truth !== 'failed');
  appendFileSync(file, JSON.stringify(x) + '\n');
}
ws.close();
console.log(`${race} lane ${lane}: ${rows.length} rows, wrong ${rows.filter((x) => x.wrong).length}, not ok ${rows.filter((x) => x.outcome !== 'ok').length}`);
process.exit(0);
