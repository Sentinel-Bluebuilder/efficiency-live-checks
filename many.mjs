// ─── Several races in one lane, each lane in another order ───
//   RACES="build:40 apps:40 blockhash:30" LANE=2 node many.mjs
import { spawnSync } from 'node:child_process';
const list = process.env.RACES.trim().split(/\s+/), shift = Number(process.env.LANE || 0) * 2 % list.length; let bad = 0;
for (const item of [...list.slice(shift), ...list.slice(0, shift)]) {
  const [race, rounds] = item.split(':');
  const r = spawnSync(process.execPath, ['run.mjs'], { stdio: 'inherit', env: { ...process.env, RACE: race, ROUNDS: rounds || '40', MAX_MIN: '95' } });
  if (r.status !== 0) { bad++; console.error(`${race}: exit ${r.status}`); }
}
process.exitCode = bad ? 1 : 0;
