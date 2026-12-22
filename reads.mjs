// ─── Read races on the live dVPN program accounts (devnet) ───
//   RACE=batch ROUNDS=20 RPC_URL=… node reads.mjs
// Each variant answers the same question; the answer is compared with the reference, so a cheap wrong answer loses.
// Bytes are counted at the socket (after compression), calls and refusals at the connection.
import https from 'node:https';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Rpc, RpcError, sleep } from './lib/rpc.mjs';

const env = process.env, race = env.RACE || 'batch', rounds = Number(env.ROUNDS || 10), lane = env.LANE || '0', run = env.RUN || 'local';
const url = new URL(env.RPC_URL || 'https://api.devnet.solana.com'), PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
await new Rpc(url.href).assertDevnet();


// ─── Client that sees the wire ───
const agent = new https.Agent({ keepAlive: true, maxSockets: 32 });
let meter;
const fresh = () => (meter = { calls: 0, credits: 0, refused: 0, bytes: 0, plain: 0 });
async function once(method, params, { gzip = true } = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), m = meter;
  m.calls++; m.credits += method === 'getProgramAccounts' ? 10 : 1;
  const { status, buf, enc, after } = await new Promise((ok, no) => {
    const req = https.request({ hostname: url.hostname, path: url.pathname + url.search, method: 'POST', agent, timeout: 30_000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(gzip ? { 'accept-encoding': 'gzip, br' } : {}) } }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c)); res.on('error', no);
      res.on('end', () => ok({ status: res.statusCode, buf: Buffer.concat(parts), enc: res.headers['content-encoding'], after: Number(res.headers['retry-after']) || 0 }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', no); req.end(body);
  });
  m.bytes += buf.length + body.length;
  const text = (enc === 'gzip' ? gunzipSync(buf) : enc === 'br' ? brotliDecompressSync(buf) : buf).toString();
  m.plain += text.length + body.length;
  if (status === 429 || /"code":\s*-32429\b/.test(text.slice(0, 300))) { m.refused++; throw new RpcError('refused', 'rate limited', { retryAfterMs: after * 1000 }); }
  const json = JSON.parse(text);
  if (json.error) throw new RpcError('rpc', `${method}: ${json.error.message}`);
  return json.result;
}
/** back-off styles seen in the apps */
async function call(method, params, o = {}) {
  for (let i = 0; ; i++) {
    try { return await once(method, params, o); } catch (err) {
      if (err.kind !== 'refused' || i >= 12) throw err;
      await sleep(o.backoff === 'none' ? 0 : o.backoff === 'server' ? Math.max(1000, err.retryAfterMs) : 500 * 2 ** Math.min(i, 5) * (0.5 + Math.random()));
    }
  }
}
const digest = (x) => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 12);
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
async function pool(items, width, fn) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } })); return out; }

// ─── Setup: which accounts exist (kept once per process) ───
fresh();
const disc = (n) => createHash('sha256').update(`account:${n}`).digest().subarray(0, 8);
const all = await call('getProgramAccounts', [PROGRAM, { encoding: 'base64', dataSlice: { offset: 0, length: 40 } }]);
const kind = (n) => all.filter((a) => Buffer.from(a.account.data[0], 'base64').subarray(0, 8).equals(disc(n)));
const nodes = kind('Node'), channels = kind('Channel');
if (nodes.length < 50 || channels.length < 500) throw new Error(`too few accounts to race on: ${nodes.length} nodes, ${channels.length} channels`);
// Channels are long-lived; nodes come and go while a race runs.
const hundred = channels.map((a) => a.pubkey).sort().slice(0, 100);
const memcmp = (offset, buf) => ({ memcmp: { offset, bytes: buf.toString('base64'), encoding: 'base64' } });
const size = nodes[0].account.space;
console.log(`accounts ${all.length}, nodes ${nodes.length} of ${size} B, channels ${channels.length}`);

const b64 = { encoding: 'base64', commitment: 'confirmed' };
const batch = (n, width, opt = b64, o) => async () => digest((await pool(chunk(hundred, n), width, async (k) => (await call('getMultipleAccounts', [k, opt], o)).value)).flat().map((v) => v && v.owner + v.space));
const bodies = (list) => list.map((a) => a.pubkey);
/** an address with a long history */
const busy = PROGRAM;

// ─── Races ───
const RACES = {
  // C12: 100 accounts. Control: one by one must cost 100 calls.
  batch: {
    'one-by-one-w1': async () => digest(await pool(hundred, 1, async (k) => { const v = (await call('getAccountInfo', [k, b64])).value; return v && v.owner + v.space; })),
    'one-by-one-w10': async () => digest(await pool(hundred, 10, async (k) => { const v = (await call('getAccountInfo', [k, b64])).value; return v && v.owner + v.space; })),
    'batch-10': batch(10, 2), 'batch-50': batch(50, 2), 'batch-100': batch(100, 1),
  },
  size: {
    plain: batch(100, 1, b64, { gzip: false }), gzip: batch(100, 1), 'zstd-field': batch(100, 1, { encoding: 'base64+zstd', commitment: 'confirmed' }),
    'slice-48': batch(100, 1, { ...b64, dataSlice: { offset: 0, length: 48 } }), 'slice-0': batch(100, 1, { ...b64, dataSlice: { offset: 0, length: 0 } }), 'json-parsed': batch(100, 1, { encoding: 'jsonParsed', commitment: 'confirmed' }),
  },
  // C13: all nodes
  find: {
    'scan-all': async () => bodies((await call('getProgramAccounts', [PROGRAM, b64])).filter((a) => Buffer.from(a.account.data[0], 'base64').subarray(0, 8).equals(disc('Node')))),
    'scan-type': async () => bodies(await call('getProgramAccounts', [PROGRAM, { ...b64, filters: [memcmp(0, disc('Node'))] }])),
    'scan-type-size': async () => bodies(await call('getProgramAccounts', [PROGRAM, { ...b64, filters: [{ dataSize: size }, memcmp(0, disc('Node'))] }])),
    'scan-type-slice': async () => bodies(await call('getProgramAccounts', [PROGRAM, { ...b64, dataSlice: { offset: 0, length: 48 }, filters: [{ dataSize: size }, memcmp(0, disc('Node'))] }])),
    'scan-keys-only': async () => bodies(await call('getProgramAccounts', [PROGRAM, { ...b64, dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: size }, memcmp(0, disc('Node'))] }])),
    'known-addresses': async () => bodies((await pool(chunk(nodes.map((n) => n.pubkey), 100), 1, async (k) => (await call('getMultipleAccounts', [k, b64])).value.map((v, i) => v && { pubkey: k[i] }))).flat().filter(Boolean)),
  },
  // Limits: 60 status reads that must all be answered. Control: a burst with instant repeats must be refused more.
  pace: Object.fromEntries([['burst-no-wait', 60, 0, 'none'], ['burst-backoff', 60, 0, 'exp'], ['burst-server-wait', 60, 0, 'server'], ['width-4', 4, 0, 'exp'], ['4-per-s', 60, 250, 'exp'], ['3-per-s', 60, 334, 'exp'], ['1-per-s', 60, 1000, 'exp']]
    .map(([name, width, every, backoff]) => [name, async () => { let next = Date.now(); const r = await pool(hundred.slice(0, 60), width, async (k) => { if (every) { const at = next; next += every; await sleep(at - Date.now()); } return (await call('getAccountInfo', [k, { ...b64, dataSlice: { offset: 0, length: 0 } }], { backoff })).value?.owner; }); return digest(r); }])),
  history: {
    'all-1000': async () => String((await call('getSignaturesForAddress', [busy, { limit: 1000, commitment: 'confirmed' }])).length > 0),
    'limit-25': async () => String((await call('getSignaturesForAddress', [busy, { limit: 25, commitment: 'confirmed' }])).length > 0),
    'since-last': async () => String((await call('getSignaturesForAddress', [busy, { limit: 1000, until: lastSig, commitment: 'confirmed' }])).length >= 0),
  },
};
let lastSig;
if (race === 'history') lastSig = (await call('getSignaturesForAddress', [busy, { limit: 1 }]))[0].signature;
const variants = RACES[race]; if (!variants) throw new Error(`no race ${race}`);
const names = Object.keys(variants), rest = Number(env.GAP_MS || (race === 'pace' ? 12_000 : 1500)), stop = Date.now() + Number(env.MAX_MIN || 40) * 60_000;
mkdirSync('out', { recursive: true });
const rows = [];
rounds: for (let r = 0; r < rounds; r++) {
  const from = rows.length;
  const reference = race === 'find' ? await variants['scan-type']() : race === 'history' ? 'true' : await batchRef();
  for (const name of [...names].sort(() => Math.random() - 0.5)) {
    if (Date.now() > stop) break rounds;
    await sleep(rest);
    const m = fresh(), cpu = process.cpuUsage(), t = performance.now(); let got, why;
    try { got = await variants[name](); } catch (err) { why = String(err.message).slice(0, 200); }
    const c = process.cpuUsage(cpu);
    rows.push({ got, race, variant: name, round: r, lane, at: new Date().toISOString(), outcome: got === undefined ? 'crash' : 'ok', truth: 'ok', wrong: got !== undefined && !Array.isArray(got) && got !== reference, why, ms: { known: Math.round(performance.now() - t) }, cpuMs: (c.user + c.system) / 1000, rpc: { calls: m.calls, credits: m.credits, refused: m.refused, bytesIn: m.bytes, bytesOut: 0, plain: m.plain } });
  }
  if (race === 'find') { // wrong = misses a node that was there before AND after, or invents one
    fresh(); const after = new Set(await variants['scan-type']()), before = new Set(reference);
    for (const x of rows.slice(from)) if (x.got) { const g = new Set(x.got); x.missed = [...before].filter((k) => after.has(k) && !g.has(k)).length; x.extra = [...g].filter((k) => !before.has(k) && !after.has(k)).length; x.wrong = x.missed + x.extra > 0; }
  }
}
for (const x of rows) delete x.got;
async function batchRef() { fresh(); if (race === 'pace') return digest(await pool(hundred.slice(0, 60), 1, async () => PROGRAM)); return batch(100, 1)(); }
for (const x of rows) appendFileSync(`out/${race}-${run}-${lane}.jsonl`, JSON.stringify(x) + '\n');
console.log(`${race} lane ${lane}: ${rows.length} rows, wrong ${rows.filter((x) => x.wrong).length}, crash ${rows.filter((x) => x.outcome === 'crash').length}`);
agent.destroy();
