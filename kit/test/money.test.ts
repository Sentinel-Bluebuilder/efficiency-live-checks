// ─── One payment, any fault: never twice, never misreported ───
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Rpc } from '../src/rpc.ts';
import { Sender, PendingPaymentError, type Outcome, type Journal, type JournalEntry, type SignedTx } from '../src/send.ts';
import { FileJournal } from '../src/journal-file.ts';
import { FakeChain, seeded, BLOCK, type FakeServer } from './fake-chain.ts';

const RUNS = Number(process.env.RUNS ?? 600), SEED = Number(process.env.SEED ?? 1), LIFE = 60; // blocks a transaction stays valid
const timing = { firstMs: 2, everyMs: 5, resendMs: 20, expiryMs: 20, timeoutMs: 1500 };
class MemoryJournal implements Journal {
  m = new Map<string, JournalEntry>();
  async put(e: JournalEntry): Promise<void> { this.m.set(e.signature, e); }
  async remove(s: string): Promise<void> { this.m.delete(s); }
  async list(): Promise<JournalEntry[]> { return [...this.m.values()]; }
}
let n = 0;
const sign = (chain: FakeChain, key: string, life = LIFE): SignedTx => {
  const signature = `sig${++n}`, height = chain.height();
  chain.valid.set(signature, height + life);
  return { raw: new TextEncoder().encode(signature), signature, lastValidBlockHeight: height + life, blockhashSlot: height, key };
};
function world(rand: () => number): FakeServer[] {
  const p = (max: number): number => (rand() < 0.5 ? 0 : rand() * max);
  const bad = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({ lag: rand() < 0.4 ? Math.floor(rand() * 90) : 0, gone: rand() < 0.1, faults: { busy: p(0.6), busy200: p(0.4), lostBefore: p(0.5), lostAfter: p(0.7), garbage: p(0.3), internal: p(0.3), behind: p(0.3), drop: p(1), preflightNo: p(1) } }));
  return bad.every((s) => s.gone) ? [...bad, { lag: 0, faults: {} }] : bad;
}
const settle = (chain: FakeChain): Promise<void> => new Promise((r) => setTimeout(r, BLOCK * (LIFE + 10) + (chain.asked ? 5 : 0)));

/** An app that pays one bill and tries again whenever the sender says it may. */
async function payBill(seed: number, act: (chain: FakeChain, rand: () => number, sigs: string[]) => Promise<string>): Promise<{ paid: number; said: string }> {
  const rand = seeded(seed), chain = new FakeChain(world(rand), rand), sigs: string[] = [];
  const said = await act(chain, rand, sigs);
  await settle(chain);
  return { paid: sigs.filter((s) => chain.landed.has(s)).length, said };
}
async function inParallel<T>(count: number, width: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = []; let i = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (i < count) { const k = i++; out[k] = await fn(k); } }));
  return out;
}

test('kit: one bill is never paid twice and never misreported, whatever fails', async () => {
  const results = await inParallel(RUNS, 40, (i) => payBill(SEED * 1e6 + i, async (chain, rand, sigs) => {
    const rpc = new Rpc(chain.configs(), { fetcher: chain.fetcher as typeof fetch }), journal = new MemoryJournal();
    for (let attempt = 0; attempt < 4; attempt++) {
      const tx = sign(chain, 'bill'); sigs.push(tx.signature);
      const kill = rand() < 0.3 ? AbortSignal.timeout(Math.ceil(rand() * 60)) : undefined; // the app dies here
      let r: Outcome = await new Sender(rpc, journal).send(tx, { timing, preflight: rand() < 0.5, ...(kill ? { signal: kill } : {}) });
      if (r.status === 'unknown') r = (await new Sender(rpc, journal).resume({ timing }))[0]!; // a new process
      if (r.status === 'unknown') return 'unknown';
      if (r.status === 'landed') { assert.ok(chain.landed.has(r.signature), 'said landed, chain knows nothing'); return 'paid'; }
      assert.equal(journal.m.size, 0);
    }
    return 'gave up';
  }));
  const count = (f: (r: { paid: number; said: string }) => boolean): number => results.filter(f).length;
  console.log(`kit: ${RUNS} bills, paid once ${count((r) => r.paid === 1)}, twice ${count((r) => r.paid > 1)}, said paid ${count((r) => r.said === 'paid')}, unknown ${count((r) => r.said === 'unknown')}, gave up ${count((r) => r.said === 'gave up')}`);
  assert.equal(count((r) => r.paid > 1), 0, 'a bill was paid twice');
  assert.equal(count((r) => r.said === 'paid' && r.paid !== 1), 0);
  assert.equal(count((r) => r.said === 'gave up' && r.paid !== 0), 0, 'said nothing was paid, but it was');
  assert.ok(count((r) => r.said === 'paid') > RUNS / 5, 'the test must really pay bills');
});

/** Control: the Go SDK's rule (tx/confirm.go, upstream 26de5240): past the last valid height, any unclear last read means "expired, sign anew". */
test('control: the same test catches a sender that pays twice', async () => {
  const results = await inParallel(RUNS, 40, (i) => payBill(SEED * 2e6 + i, async (chain, _rand, sigs) => {
    const rpc = new Rpc(chain.configs(), { fetcher: chain.fetcher as typeof fetch });
    const quiet = async <T>(m: string, p: unknown[]): Promise<T | undefined> => { try { return (await rpc.once<T>(m, p)).value; } catch (err) { if (!(err instanceof Error)) throw err; return undefined; } };
    const status = async (sig: string): Promise<boolean> => { const s = await quiet<{ value: ({ confirmationStatus: string } | null)[] }>('getSignatureStatuses', [[sig]]); return s?.value[0]?.confirmationStatus === 'finalized'; };
    for (let attempt = 0; attempt < 4; attempt++) {
      const tx = sign(chain, 'bill'); sigs.push(tx.signature);
      const send = (): Promise<unknown> => quiet('sendTransaction', [btoa(tx.signature), { skipPreflight: true }]);
      await send();
      for (let k = 0; k < 200; k++) {
        if (await status(tx.signature)) return 'paid';
        const h = await quiet<{ blockHeight: number }>('getEpochInfo', []);
        if (h && h.blockHeight > tx.lastValidBlockHeight) { if (await status(tx.signature)) return 'paid'; break; }
        if (k % 4 === 3) await send();
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    return 'gave up';
  }));
  const twice = results.filter((r) => r.paid > 1).length;
  console.log(`control: ${RUNS} bills, paid twice ${twice}`);
  assert.ok(twice > 0, 'the control must show double payments, or the test above proves nothing');
});

test('two callers cannot pay the same bill at once', async () => {
  const chain = new FakeChain([{ lag: 0, faults: {} }], seeded(5)), rpc = new Rpc(chain.configs(), { fetcher: chain.fetcher as typeof fetch }), s = new Sender(rpc, new MemoryJournal());
  const both = await Promise.allSettled([s.send(sign(chain, 'b'), { timing }), s.send(sign(chain, 'b'), { timing })]);
  assert.deepEqual(both.map((b) => b.status), ['fulfilled', 'rejected']);
  assert.ok((both[1] as PromiseRejectedResult).reason instanceof PendingPaymentError);
});

test('an open payment on disk stops a new one until it is resumed; no key in errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-'));
  try {
    const chain = new FakeChain([{ lag: 0, faults: { lostAfter: 1 } }], seeded(6)), rpc = new Rpc(chain.configs(), { fetcher: chain.fetcher as typeof fetch });
    const long = (c: string): string => c.repeat(87), first = { ...sign(chain, 'rent'), signature: long('A') };
    chain.valid.set(long('A'), first.lastValidBlockHeight); first.raw = new TextEncoder().encode(long('A'));
    const r = await new Sender(rpc, new FileJournal(dir)).send(first, { timing: { ...timing, timeoutMs: 60 } });
    assert.equal(r.status, 'unknown'); // it landed, but no answer ever came
    const second = { ...sign(chain, 'rent'), signature: long('B') };
    await assert.rejects(new Sender(rpc, new FileJournal(dir)).send(second, { timing }), PendingPaymentError);
    chain.servers[0]!.faults = {};
    assert.equal((await new Sender(rpc, new FileJournal(dir)).resume({ timing }))[0]?.status, 'landed');
    assert.deepEqual(await new FileJournal(dir).list(), []);
    chain.servers[0]!.gone = true;
    await assert.rejects(rpc.call('getEpochInfo'), (e: Error) => !/secret/.test(e.message));
  } finally { await rm(dir, { recursive: true }); }
});

test('a dead server cannot hold a payment check past its time', async () => {
  const chain = new FakeChain([{ lag: 0, faults: {} }], seeded(7)), [c] = chain.configs();
  const rpc = new Rpc([{ ...c!, restMs: 30_000, restMaxMs: 30_000 }], { fetcher: chain.fetcher as typeof fetch }), tx = sign(chain, 'x');
  const p = new Sender(rpc, new MemoryJournal()).send(tx, { timing: { ...timing, timeoutMs: 300 }, onSent: () => { chain.servers[0]!.gone = true; } });
  const t = performance.now();
  assert.equal((await p).status, 'unknown');
  assert.ok(performance.now() - t < 1000);
});

test('only a proven refusal is called a refusal', async () => {
  for (const [code, want] of [[-32002, 'refused'], [-32003, 'refused'], [-32000, 'landed'], [-32015, 'landed']] as const) {
    const chain = new FakeChain([{ lag: 0, faults: {} }], seeded(8)), tx = sign(chain, 'y');
    const rpc = new Rpc(chain.configs(), { fetcher: (async (u: string, i: RequestInit) => {
      const r = await chain.fetcher(u, i); // the node took it ...
      return String(i.body).includes('"sendTransaction"') ? Response.json({ error: { code, message: 'some message' } }) : r; // ... and answered this
    }) as unknown as typeof fetch });
    assert.equal((await new Sender(rpc, new MemoryJournal()).send(tx, { timing })).status, want, String(code));
  }
});
