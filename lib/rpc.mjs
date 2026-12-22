// ─── Metered JSON-RPC client ───
// Every call is recorded: method, time, bytes, credits, refusals. The meter sits at the connection, so nothing is missed.
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
/** Helius price list, 2026-12-22: a program scan costs 10 credits, the other calls used here 1. */
const CREDITS = { getProgramAccounts: 10 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export class RpcError extends Error {
  /** kind: refused (429, server never took it) | rpc (the server's own answer) | lost (no usable answer) */
  constructor(kind, message, extra = {}) { super(message); this.kind = kind; Object.assign(this, extra); }
}

export class Rpc {
  constructor(url, name = 'rpc') { this.url = url; this.name = name; this.meter = null; this.id = 0; }
  /** Count the calls made while fn runs, into a fresh record. */
  start() { this.meter = { calls: 0, credits: 0, bytesOut: 0, bytesIn: 0, refused: 0, errors: 0, methods: {} }; return this.meter; }
  note(method, out, inn, refused) {
    const m = this.meter; if (!m) return;
    m.calls++; m.credits += CREDITS[method] ?? 1; m.bytesOut += out; m.bytesIn += inn; m.methods[method] = (m.methods[method] ?? 0) + 1;
    if (refused) m.refused++;
  }
  async call(method, params = [], { timeoutMs = 12_000 } = {}) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params });
    let res, text;
    try {
      res = await fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
      text = await res.text();
    } catch (err) {
      this.note(method, body.length, 0, false); if (this.meter) this.meter.errors++;
      throw new RpcError('lost', `${method}: ${err.name}`);
    }
    let json = null;
    try { json = JSON.parse(text); } catch (err) { if (res.ok) { this.note(method, body.length, text.length, false); throw new RpcError('lost', `${method}: unreadable answer (${err.name})`); } }
    const code = json?.error?.code;
    const refused = res.status === 429 || code === 429 || code === -32429;
    this.note(method, body.length, text.length, refused);
    if (refused) throw new RpcError('refused', `${method}: rate limited`, { retryAfterMs: Number(res.headers.get('retry-after')) * 1000 || 0 });
    if (json?.error) throw new RpcError('rpc', `${method}: ${code} ${json.error.message}`, { code, data: json.error.data });
    if (!res.ok || !json) throw new RpcError('lost', `${method}: HTTP ${res.status}`);
    return json.result;
  }
  /** Same call again after a refusal, for calls whose repeat is harmless. */
  async patient(method, params, opts = {}) {
    for (let i = 0; ; i++) {
      try { return await this.call(method, params, opts); } catch (err) {
        if (i >= 5 || err.kind === 'rpc') throw err;
        await sleep(Math.max(err.retryAfterMs ?? 0, 500 * 2 ** i));
      }
    }
  }
  async assertDevnet() {
    const g = await this.patient('getGenesisHash');
    if (g !== DEVNET_GENESIS) throw new Error('NOT DEVNET: stopping before anything is signed');
  }
}

// ─── WebSocket: one connection, many signatures ───
export class Signatures {
  constructor(url, rpc) { this.url = url; this.rpc = rpc; this.waiting = new Map(); this.subs = new Map(); this.id = 0; }
  async open() {
    if (this.ws?.readyState === 1) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    await new Promise((ok, no) => {
      const t = setTimeout(() => no(new RpcError('lost', 'websocket: no answer in 8 s')), 8000);
      ws.onopen = () => { clearTimeout(t); ok(); };
      ws.onerror = () => { clearTimeout(t); no(new RpcError('lost', 'websocket refused')); };
    });
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'signatureNotification') {
        const f = this.subs.get(m.params.subscription);
        if (f) { this.subs.delete(m.params.subscription); f({ slot: m.params.result.context.slot, err: m.params.result.value.err }); }
      } else if (this.waiting.has(m.id)) { this.waiting.get(m.id)(m); this.waiting.delete(m.id); }
    };
    ws.onerror = () => console.error('websocket error');
  }
  /** Resolves with {slot, err}; never if the server drops it, so the caller always has another way out. */
  async watch(signature, commitment, onDone) {
    await this.open();
    const id = ++this.id, body = JSON.stringify({ jsonrpc: '2.0', id, method: 'signatureSubscribe', params: [signature, { commitment }] });
    this.rpc.note('ws:signatureSubscribe', body.length, 0, false);
    this.waiting.set(id, (m) => { if (m.result !== undefined) this.subs.set(m.result, onDone); });
    this.ws.send(body);
  }
  close() { this.ws?.close(); }
}
