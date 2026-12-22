// ─── Transaction format v1 (SIMD-0385) ───
// Limits and the fee sit in the header; an unset limit is ZERO. No lookup tables. Signatures come last.
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
export const LOADED_BYTES = 8 << 20; // what the Go daemon asks for

export function compileV1(payer, blockhash, ixs, signers, { units, fee }) {
  const metas = new Map();
  const add = (k, s, w) => { const m = metas.get(k) ?? { s: false, w: false }; m.s ||= s; m.w ||= w; metas.set(k, m); };
  add(payer.publicKey.toBase58(), true, true);
  for (const ix of ixs) { for (const k of ix.keys) add(k.pubkey.toBase58(), k.isSigner, k.isWritable); add(ix.programId.toBase58(), false, false); }
  const rank = (m) => (m.s ? 0 : 2) + (m.w ? 0 : 1);
  const [first, ...rest] = [...metas]; // the payer stays first
  const list = [first, ...rest.sort((a, b) => rank(a[1]) - rank(b[1]))], index = new Map(list.map(([k], i) => [k, i]));
  const sig = list.filter(([, m]) => m.s).length, roSig = list.filter(([, m]) => m.s && !m.w).length, ro = list.filter(([, m]) => !m.s && !m.w).length;
  const mask = 0b1100 | (fee ? 0b11 : 0);
  const head = Buffer.concat([
    Buffer.from([129, sig, roSig, ro]), u32(mask), bs58.decode(blockhash), Buffer.from([ixs.length, list.length]),
    ...list.map(([k]) => new PublicKey(k).toBuffer()),
    ...(fee ? [u64(fee)] : []), u32(units), u32(LOADED_BYTES),
    ...ixs.map((ix) => { const b = Buffer.alloc(4); b[0] = index.get(ix.programId.toBase58()); b[1] = ix.keys.length; b.writeUInt16LE(ix.data.length, 2); return b; }),
    ...ixs.flatMap((ix) => [Buffer.from(ix.keys.map((k) => index.get(k.pubkey.toBase58()))), ix.data]),
  ]);
  const by = new Map((signers ?? []).map((k) => [k.publicKey.toBase58(), k]));
  const sigs = list.slice(0, sig).map(([k]) => (signers ? Buffer.from(nacl.sign.detached(head, by.get(k).secretKey)) : Buffer.alloc(64)));
  return { raw: Buffer.concat([head, ...sigs]), sig: signers ? bs58.encode(sigs[0]) : null };
}
