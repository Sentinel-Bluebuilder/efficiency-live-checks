// ─── Cache: one flight per key, slot order, honest age ───
export interface Cached<T> { value: T; ageMs: number; stale: boolean }
interface Entry<T> { value: T; at: number; slot: number }

export class Cache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly flights = new Map<string, Promise<Entry<T>>>();
  private floor = 0; // our own last write: an answer from before it is old
  private readonly max: number;
  constructor({ max = 10_000 }: { max?: number } = {}) { this.max = max; }

  /** After our own transaction landed in `slot`: nothing read before it may be shown as current. */
  wrote(slot: number): void { this.floor = Math.max(this.floor, slot); }
  drop(key: string): void { this.entries.delete(key); }

  /** `load` returns the slot its answer is from. If it fails and an old value exists, that comes back marked stale. */
  async get(key: string, maxAgeMs: number, load: (minSlot: number) => Promise<{ value: T; slot: number }>): Promise<Cached<T>> {
    const have = this.entries.get(key), now = performance.now();
    if (have && now - have.at < maxAgeMs && have.slot >= this.floor) return { value: have.value, ageMs: now - have.at, stale: false };
    const flightKey = `${key}@${this.floor}`; // a write in between must not be answered by an older flight
    let flight = this.flights.get(flightKey);
    if (!flight) {
      const floor = this.floor;
      flight = load(floor).then(({ value, slot }) => {
        const old = this.entries.get(key);
        if (old && old.slot > slot) return old; // a slower server's older answer never replaces a newer one
        const e = { value, slot, at: performance.now() };
        this.entries.delete(key); this.entries.set(key, e);
        if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
        return e;
      }).finally(() => this.flights.delete(flightKey));
      this.flights.set(flightKey, flight);
    }
    try {
      const e = await flight;
      return { value: e.value, ageMs: performance.now() - e.at, stale: e.slot < this.floor };
    } catch (err) {
      if (!have) throw err;
      return { value: have.value, ageMs: performance.now() - have.at, stale: true };
    }
  }
}
