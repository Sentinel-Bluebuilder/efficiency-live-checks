// ─── Lane wallets ───
// Each lane's key is derived from the bench key and the run id, so a crashed run can always be swept later.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';

export function benchKey() {
  const raw = process.env.BENCH_KEY || (process.env.BENCH_KEYFILE && readFileSync(process.env.BENCH_KEYFILE, 'utf8'));
  if (!raw) throw new Error('BENCH_KEY or BENCH_KEYFILE is not set');
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}
export function laneKey(run, lane) {
  const seed = createHash('sha256').update('efficiency-lane').update(benchKey().secretKey.slice(0, 32)).update(`${run}/${lane}`).digest();
  return Keypair.fromSeed(seed);
}
