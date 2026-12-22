// ─── Tables from raw rows: node report.mjs out/*.jsonl ───
import { readFileSync } from 'node:fs';
import { RACES } from './races/index.mjs';
const rows = process.argv.slice(2).flatMap((f) => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const q = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN);
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
/** 95 % range of the median by resampling: says whether a difference is real. */
function range(a) { if (a.length < 5) return ['-', '-']; const m = []; for (let i = 0; i < 400; i++) m.push(q(Array.from(a, () => a[Math.floor(Math.random() * a.length)]), 0.5)); return [q(m, 0.025), q(m, 0.975)]; }
for (const race of [...new Set(rows.map((r) => r.race))]) {
  const all = rows.filter((r) => r.race === race), table = [];
  for (const v of Object.keys(RACES[race]?.variants ?? {}).concat([...new Set(all.map((r) => r.variant))]).filter((x, i, a) => a.indexOf(x) === i)) {
    const g = all.filter((r) => r.variant === v); if (!g.length) continue;
    const ok = g.filter((r) => r.outcome === 'ok'), t = ok.map((r) => r.ms.known);
    table.push({ v, n: g.length, ok: ok.length, wrong: g.filter((r) => r.wrong).length, unknown: g.filter((r) => ['unknown', 'crash'].includes(r.outcome)).length, landed: g.filter((r) => r.truth === 'ok').length, med: q(t, 0.5), lo: range(t)[0], hi: range(t)[1], p95: q(t, 0.95), p99: q(t, 0.99), calls: mean(g.map((r) => r.rpc.calls)), credits: mean(g.map((r) => r.rpc.credits)), refused: mean(g.map((r) => r.rpc.refused)), kb: mean(g.map((r) => (r.rpc.bytesIn + r.rpc.bytesOut) / 1024)) });
  }
  const fast = Math.min(...table.map((x) => x.med)), fast95 = Math.min(...table.map((x) => x.p95));
  const fit = table.filter((x) => !x.wrong && x.ok === x.n && x.med <= Math.max(fast * 1.25, fast + 250) && x.p95 <= fast95 * 1.5).sort((a, b) => a.credits + a.refused - b.credits - b.refused || a.kb - b.kb);
  // A winner needs enough rows and a race that can tell variants apart.
  const c = RACES[race]?.control, val = (name, key) => { const x = table.find((y) => y.v === name); return x && (key === 'ms.known' ? x.med : key === 'ok' ? x.ok / x.n : x.calls); };
  const control = !c ? 'none' : (c[3] === 'higher' ? val(c[0], c[2]) > val(c[1], c[2]) : val(c[0], c[2]) < val(c[1], c[2])) ? `passed: ${c[0]} ${c[3]} than ${c[1]}` : `FAILED: ${c[0]} not ${c[3]} than ${c[1]}`;
  const sure = Math.min(...table.map((x) => x.n)) >= 150 && !control.startsWith('FAILED');
  console.log(`\n### ${race} (${all.length} rows, control ${control}${sure ? '' : ', TOO FEW ROWS OR NO CONTROL: no winner named'}, ${all[0].at.slice(0, 16)} to ${all.at(-1).at.slice(0, 16)})\n`);
  console.log('| Variant | n | reported ok | landed | wrong | unknown | median ms (95 % range) | 95 % | 99 % | calls | credits | refused | KB |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const x of table) console.log(`| ${x.v}${sure && x === fit[0] ? ' **winner**' : ''} | ${x.n} | ${x.ok} | ${x.landed} | ${x.wrong} | ${x.unknown} | ${x.med} (${x.lo} to ${x.hi}) | ${x.p95} | ${x.p99} | ${x.calls.toFixed(2)} | ${x.credits.toFixed(2)} | ${x.refused.toFixed(2)} | ${x.kb.toFixed(1)} |`);
}
