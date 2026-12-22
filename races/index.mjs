// ─── The races. The winning rule stands here, written before any run. ───
// Every race: safety first (a wrong report disqualifies). Then: lowest credits among the variants whose median time to
// known is within 25 % or 250 ms of the fastest and whose 95 % time is within 50 % of the fastest. Ties: fewer bytes.
import { BASE } from '../lib/engine.mjs';
const poll = (firstMs, everyMs) => ({ watch: 'poll', firstMs, everyMs });
export const RACES = {
  // C1: how to learn that it landed. Control: poll-4s must be slower than poll-0.5s.
  confirm: {
    control: ['poll-4s', 'poll-0.5s', 'ms.known', 'higher'],
    variants: {
      'poll-0.5s': poll(500, 500), 'poll-0.8s': poll(1, 800), 'poll-1s': poll(1000, 1000), 'poll-2s': poll(1000, 2000), 'poll-4s': poll(4000, 4000),
      'poll-1.5s-then-1s': poll(1500, 1000), ws: { watch: 'ws', heightFirstMs: 25_000 }, 'ws+poll-5s': { watch: 'both', firstMs: 5000, everyMs: 5000 },
    },
  },
  // C17: does waiting for finalized still cost time? Control: finalized cannot be faster than processed+confirmed.
  commitment: {
    variants: { confirmed: { ...poll(500, 500) }, finalized: { ...poll(500, 500), commitment: 'finalized', blockhash: { keepMs: 0, commitment: 'finalized' } } },
  },
  // C2
  resend: { variants: Object.fromEntries([0, 2000, 5000, 10_000].map((r) => [r ? `resend-${r / 1000}s` : 'never', { ...poll(1000, 1000), resendMs: r }]).concat([['never-server-0', { ...poll(1000, 1000), resendMs: 0, serverRetries: 0 }], ['resend-2s-server-0', { ...poll(1000, 1000), resendMs: 2000, serverRetries: 0 }]])) },
  // C8 + C7: checks before sending and the compute limit
  build: {
    control: ['none', 'sim+preflight', 'rpc.calls', 'lower'],
    variants: {
      'sim+preflight': { simulate: true, preflight: true }, 'sim-only': { simulate: true, preflight: false },
      'preflight-only-fixed': { simulate: false, preflight: true, cu: { mode: 'fixed', units: 60_000 } },
      none: { simulate: false, preflight: false, cu: { mode: 'fixed', units: 60_000 } }, 'no-limit': { simulate: false, preflight: true, cu: { mode: 'none' } },
    },
  },
  // C10: how old may a blockhash be? Control: 45 s old must never land.
  blockhash: {
    variants: {
      // simulate off: the server's own check would hide the age (it swaps the blockhash)
      ...Object.fromEntries([0, 5, 15, 25, 30, 34, 45].map((s) => [`age-${s}s`, { ...poll(1000, 1000), simulate: false, preflight: false, cu: { mode: 'fixed', units: 60_000 }, heightFirstMs: 5000, heightEveryMs: 5000, blockhash: { keepMs: 0, ageMs: s * 1000, commitment: 'confirmed' } }])),
      processed: { ...poll(1000, 1000), blockhash: { keepMs: 0, commitment: 'processed' } }, finalized: { ...poll(1000, 1000), blockhash: { keepMs: 0, commitment: 'finalized' } },
    },
  },
  // C11: transaction format, same work
  format: { variants: { legacy: { ...poll(1000, 1000), format: 'legacy' }, v0: { ...poll(1000, 1000), format: 'v0' }, v1: { ...poll(1000, 1000), format: 'v1' } } },
  // C9
  fee: {
    variants: { none: { fee: { mode: 'none' } }, 'fixed-1000': { fee: { mode: 'fixed', price: 1000 } }, 'fixed-100000': { fee: { mode: 'fixed', price: 100_000 } }, median: {}, 'median-kept-60s': { fee: { mode: 'median', cap: 100_000, keepMs: 60_000 } } },
  },
  // C7: margin on real token work (new Token-2022 account + transfer, then back + close). Control: half the units must fail.
  compute: {
    work: 'token', control: ['half', 'plus-20', 'ok', 'lower'],
    variants: Object.fromEntries([['half', 0.5], ['plus-0', 1], ['plus-10', 1.1], ['plus-20', 1.2], ['plus-50', 1.5]].map(([k, margin]) => [k, { ...poll(1000, 1000), preflight: false, cu: { mode: 'sim', margin, floor: 1 } }]).concat([['plus-0-add-300', { ...poll(1000, 1000), preflight: false, cu: { mode: 'sim', margin: 1, add: 300, floor: 1 } }], ['default-none', { ...poll(1000, 1000), preflight: false, cu: { mode: 'none' } }]])),
  },
  // The same four steps in one, two or four transactions
  pack: {
    work: 'token',
    variants: { 'one-tx': { ...poll(1000, 1000), groups: [[0, 1, 2, 3]] }, 'two-tx': { ...poll(1000, 1000), groups: [[0, 1], [2, 3]] }, 'four-tx': { ...poll(1000, 1000), groups: [[0], [1], [2], [3]] } },
  },
  // Whole practices of the apps, as settings (conflicts.md C1-C9)
  // Three transactions in a row, as a connect or a deploy does: what is shared shows here.
  apps: {
    burst: 3,
    variants: {
      'dvpn-desktop': { ...poll(1, 2000), resendMs: 0, heightFirstMs: 6000, heightEveryMs: 8000, timeoutMs: 60_000 },
      'plan-manager': { ...poll(1000, 2000), resendMs: 5000, heightFirstMs: 10_000, heightEveryMs: 10_000 },
      'node-tester': { ...poll(1000, 2000), resendMs: 5000, heightFirstMs: 30_000, heightEveryMs: 10_000, timeoutMs: 180_000, fee: { mode: 'median', cap: 100_000, keepMs: 60_000 } },
      'node-manager': { ...poll(1000, 2000), resendMs: 5000, simulate: false, cu: { mode: 'none' }, fee: { mode: 'fixed', price: 5000 } },
      launchpad: { ...poll(1, 800), resendMs: 0, heightFirstMs: 800, heightEveryMs: 800, preflight: false, cu: { mode: 'none' }, fee: { mode: 'none' }, format: 'legacy' },
      'daemon-go': { rest: false, watch: 'both', firstMs: 1, everyMs: 500, resendMs: 2000, heightFirstMs: 500, heightEveryMs: 500, timeoutMs: 60_000, preflight: false, cu: { mode: 'sim', margin: 1.2, floor: 5000 } },
      candidate: { ...poll(1000, 1000), resendMs: 4000, heightFirstMs: 25_000, heightEveryMs: 5000, simulate: true, preflight: false, blockhash: { keepMs: 10_000, commitment: 'confirmed' }, fee: { mode: 'median', cap: 100_000, keepMs: 60_000 } },
    },
  },
};
export const policyOf = (race, name) => ({ ...BASE, ...RACES[race].variants[name] });
