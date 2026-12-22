// ─── What went wrong, in the only terms a caller has to act on ───

/**
 * busy    the server turned the call away; it did nothing with it
 * answer  the server looked at the call and said no
 * lost    no usable answer; a send may have gone through
 */
export type RpcErrorKind = 'busy' | 'answer' | 'lost';

export class RpcError extends Error {
  readonly kind: RpcErrorKind;
  readonly code: number | undefined;
  readonly data: unknown;
  readonly retryAfterMs: number;
  constructor(kind: RpcErrorKind, message: string, extra: { code?: number; data?: unknown; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'RpcError';
    this.kind = kind;
    this.code = extra.code;
    this.data = extra.data;
    this.retryAfterMs = extra.retryAfterMs ?? 0;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));
/** Never print a server's address in full: a key often sits in its path or query. */
export const hostOf = (url: string): string => new URL(url).host;
