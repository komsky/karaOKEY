/**
 * Memory budget for time-stretched (practice slow-down) buffers, shared by every Player.
 * A 4-minute stereo song at 0.5x is ~184 MB of float samples per stem, so slowed versions are kept
 * least-recently-used within a byte budget; an entry that is in use right now (pinned) is never
 * evicted, even when it alone is over the budget.
 */
export const STRETCH_BUDGET_BYTES = 256 * 1024 * 1024;

interface Entry {
  bytes: number;
  evict: () => void;
  pinned: () => boolean;
}

export class ByteBudgetLru<K> {
  private m = new Map<K, Entry>();
  total = 0;
  constructor(public budget: number) {}

  get size(): number {
    return this.m.size;
  }

  has(k: K): boolean {
    return this.m.has(k);
  }

  /** add (or replace) an entry, then evict least-recently-used unpinned entries over the budget */
  add(k: K, bytes: number, evict: () => void, pinned: () => boolean = () => false) {
    this.remove(k);
    this.m.set(k, { bytes, evict, pinned });
    this.total += bytes;
    this.trim();
  }

  /** mark as most recently used */
  touch(k: K) {
    const e = this.m.get(k);
    if (!e) return;
    this.m.delete(k);
    this.m.set(k, e);
  }

  /** forget an entry without calling its evict callback (the owner already dropped it) */
  remove(k: K): boolean {
    const e = this.m.get(k);
    if (!e) return false;
    this.m.delete(k);
    this.total -= e.bytes;
    return true;
  }

  trim() {
    for (const [k, e] of this.m) {
      if (this.total <= this.budget) break;
      if (e.pinned()) continue;
      this.m.delete(k);
      this.total -= e.bytes;
      e.evict();
    }
  }
}

/** the process-wide cache used by the Web Audio players */
export const stretchCache = new ByteBudgetLru<string>(STRETCH_BUDGET_BYTES);

/** float32 bytes held by an AudioBuffer */
export function audioBufferBytes(b: { length: number; numberOfChannels: number } | undefined): number {
  return b ? b.length * b.numberOfChannels * 4 : 0;
}
