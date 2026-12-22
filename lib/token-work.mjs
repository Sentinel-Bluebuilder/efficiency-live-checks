// ─── Real token work ───
// Token-2022, like tDVPN, on a mint of the lane's own. One cycle: create the receiver's account, pay it, pay back, close it.
// The rent comes back in each cycle.
import { SystemProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID as T, MINT_SIZE, createInitializeMint2Instruction, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, createTransferCheckedInstruction, createCloseAccountInstruction, createBurnInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { laneKey } from './wallet.mjs';
import { send, BASE } from './engine.mjs';

const RECEIVERS = 4;
export async function tokenWork(rpc, run, lane, key) {
  const mint = laneKey(run, `${lane}/mint`), me = key.publicKey, mine = getAssociatedTokenAddressSync(mint.publicKey, me, false, T);
  const receivers = Array.from({ length: RECEIVERS }, (_, i) => laneKey(run, `${lane}/r${i}`));
  const rent = await rpc.patient('getMinimumBalanceForRentExemption', [MINT_SIZE]);
  const plain = { ...BASE, firstMs: 1000, everyMs: 1000, fee: { mode: 'none' } };
  const made = await send(rpc, null, plain, [
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: T }),
    createInitializeMint2Instruction(mint.publicKey, 6, me, null, T),
    createAssociatedTokenAccountIdempotentInstruction(me, mine, me, mint.publicKey, T),
    createMintToInstruction(mint.publicKey, mine, me, 1_000_000_000n, [], T),
  ], [key, mint]);
  if (made.outcome !== 'ok') throw new Error(`mint: ${made.outcome} ${made.why ?? ''}`);
  let n = 0;
  const steps = (r, amount) => {
    const theirs = getAssociatedTokenAddressSync(mint.publicKey, r.publicKey, false, T);
    return [
      createAssociatedTokenAccountIdempotentInstruction(me, theirs, r.publicKey, mint.publicKey, T),
      createTransferCheckedInstruction(mine, mint.publicKey, theirs, me, amount, 6, [], T),
      createTransferCheckedInstruction(theirs, mint.publicKey, mine, r.publicKey, amount, 6, [], T),
      createCloseAccountInstruction(theirs, me, r.publicKey, [], T),
    ];
  };
  return {
    async cycle(policy, go) {
      const r = receivers[n % RECEIVERS], ix = steps(r, BigInt(1000 + ++n)), out = { outcome: 'ok', steps: [], ms: { known: 0 } };
      for (const group of policy.groups ?? [[0, 1], [2, 3]]) {
        const s = await go(policy, group.map((i) => ix[i]), group.some((i) => i >= 2) ? [key, r] : [key]);
        out.steps.push(s); out.ms.known += s.ms.known;
        if (s.outcome !== 'ok') { out.outcome = s.outcome; out.why = s.why; break; }
      }
      // A failed cycle must not change the next one: put the receiver back to "no account".
      if (out.outcome !== 'ok') { const m = rpc.meter; rpc.meter = null; const left = await rpc.patient('getAccountInfo', [getAssociatedTokenAddressSync(mint.publicKey, r.publicKey, false, T).toBase58(), { encoding: 'jsonParsed', commitment: 'confirmed' }]); if (left.value) { const amount = BigInt(left.value.data.parsed.info.tokenAmount.amount), back = steps(r, amount).slice(amount ? 2 : 3); await send(rpc, null, plain, back, [key, r]); } rpc.meter = m; }
      return out;
    },
    async finish() {
      const have = (await rpc.patient('getTokenAccountBalance', [mine.toBase58(), { commitment: 'confirmed' }])).value.amount;
      const r = await send(rpc, null, plain, [createBurnInstruction(mine, mint.publicKey, me, BigInt(have), [], T), createCloseAccountInstruction(mine, me, me, [], T)], [key]);
      console.log(`token work: ${have} of 1000000000 left before the burn, ${r.outcome}`);
      if (have !== '1000000000') throw new Error('token ledger does not add up');
    },
  };
}
