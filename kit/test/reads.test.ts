// ─── Limits, lanes, failover, cache, batching ───
import test from 'node:test';
import assert from 'node:assert/strict';
import { Rpc } from '../src/rpc.ts';
import { RpcError, sleep } from '../src/errors.ts';
import { Cache } from '../src/cache.ts';
import { Accounts } from '../src/accounts.ts';
import { computeLimit, priorityLamports, PriorityFee } from '../src/fees.ts';

type Handler = (method: string, params: any[], host: string) => Response | Promise<Response>;
const ok = (result: unknown): Response => Response.json({ jsonrpc: '2.0', id: 1, result });
const rpcOf = (n: number, h: Handler, config = {}): Rpc => new Rpc(Array.from({ length: n }, (_, i) => ({ url: `http://s${i}.test`, ...config })), { fetcher: (async (u: string, init: RequestInit) => { const b = JSON.parse(String(init.body)); return h(b.method, b.params, new URL(u).host); }) as unknown as typeof fetch });

test('keeps to the rate it was given', async () => {
  const at: number[] = [], rpc = rpcOf(1, () => { at.push(performance.now()); return ok(1); }, { perSecond: 50, burst: 5, methodPerSecond: { x: 50 } });
  await Promise.all(Array.from({ length: 30 }, () => rpc.call('x')));
  const span = at.at(-1)! - at[0]!;
  assert.ok(span > 450, `30 calls at 50/s after a burst of 5 need 500 ms, took ${span}`);
  assert.ok(span < 1500, `too slow: ${span}`);
});
test('a payment goes before background work that waited longer', async () => {
  const order: string[] = [], rpc = rpcOf(1, (_m, p) => { order.push(p[0]); return ok(1); }, { perSecond: 20, burst: 1, methodPerSecond: { x: 20 } });
  const jobs = Array.from({ length: 5 }, (_, i) => rpc.call('x', [`b${i}`], { lane: 'background' }));
  jobs.push(rpc.call('x', ['pay'], { lane: 'money' }));
  await Promise.all(jobs);
  assert.ok(order.indexOf('pay') <= 1, order.join());
});
for (const [name, bad] of [['429', () => new Response('', { status: 429 })], ['refusal inside a 200', () => Response.json({ error: { code: -32429, message: 'x' } })], ['server behind', () => Response.json({ error: { code: -32005, message: 'x' } })], ['garbage', () => new Response('<html>')], ['connection lost', () => { throw new TypeError('fetch failed'); }], ['HTTP 500', () => new Response('oops', { status: 500 })]] as const) {
  test(`${name}: the next server answers, the bad one rests`, async () => {
    let badAsked = 0;
    const rpc = rpcOf(2, (_m, _p, host) => { if (host === 's0.test') { badAsked++; return bad(); } return ok('good'); }, { perSecond: 1000, burst: 100, methodPerSecond: { x: 1000 } });
    for (let i = 0; i < 10; i++) assert.equal(await rpc.call('x'), 'good');
    assert.equal(badAsked, 1);
  });
}
test("a server's own answer is not tried elsewhere", async () => {
  let asked = 0; const rpc = rpcOf(3, () => { asked++; return Response.json({ error: { code: -32602, message: 'bad address' } }); });
  await assert.rejects(rpc.call('x'), (e: RpcError) => e.kind === 'answer'); assert.equal(asked, 1);
});
test('cache: one flight, honest age, never older after our own write, stale marked', async () => {
  const c = new Cache<number>(); let loads = 0, slot = 10;
  const load = async (): Promise<{ value: number; slot: number }> => { loads++; const s = slot; await sleep(10); return { value: s, slot: s }; };
  const five = await Promise.all(Array.from({ length: 5 }, () => c.get('a', 1000, load)));
  assert.equal(loads, 1); assert.ok(five.every((x) => x.value === 10 && !x.stale));
  c.wrote(20); // our payment landed in slot 20
  assert.equal((await c.get('a', 1000, load)).stale, true, 'an answer from slot 10 must not pass as current');
  slot = 21; assert.deepEqual(await c.get('a', 1000, load).then((x) => [x.value, x.stale]), [21, false]);
  slot = 15; c.drop('b'); await c.get('a', 0, load); assert.equal((await c.get('a', 1000, load)).value, 21, 'a slower server must not turn time back');
  const old = await c.get('a', 0, async () => { throw new Error('down'); }); assert.equal(old.stale, true);
  await assert.rejects(c.get('new', 0, async () => { throw new Error('down'); }), /down/);
});
test('250 reads, 50 of them double: three calls, each answer its own', async () => {
  const calls: number[] = [], rpc = rpcOf(1, (_m, p) => { calls.push(p[0].length); return ok({ context: { slot: 5 }, value: p[0].map((k: string) => (k === 'k3' ? null : { data: [k, 'base64'], owner: 'o', lamports: 1, space: 1 })) }); }, { perSecond: 1000, burst: 100 });
  const a = new Accounts(rpc), keys = Array.from({ length: 250 }, (_, i) => `k${i % 200 === i ? i : i - 200}`);
  const got = await Promise.all([...keys, 'k200'].map((k) => a.read(k)));
  assert.deepEqual(calls, [100, 100, 1]);
  got.forEach((g, i) => { const k = [...keys, 'k200'][i]; assert.equal(g.account?.data ?? null, k === 'k3' ? null : k); });
});
test('compute limit and fee', async () => {
  assert.equal(computeLimit(100_000), 120_000); assert.equal(computeLimit(150), 5000); assert.equal(computeLimit(1_390_000), 1_400_000);
  assert.equal(priorityLamports(1000, 200_000), 200);
  let asked = 0; const f = new PriorityFee(rpcOf(1, () => { asked++; return ok([0, 0, 10, 30, 20].map((x) => ({ prioritizationFee: x }))); }));
  assert.equal(await f.get(['a']), 20); assert.equal(await f.get(['a']), 20); assert.equal(asked, 1);
});
