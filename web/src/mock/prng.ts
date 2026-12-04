// Deterministic pseudo-random numbers so the mock dataset is identical on every load.

export interface Rng {
  /** Float in [0, 1). */
  next(): number;
  /** Integer in [min, max] (inclusive). */
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
  uuid(): string;
}

/** mulberry32: tiny, fast, good enough for test data. */
export function createRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) throw new Error('pick() on empty list');
      return items[int(0, items.length - 1)] as T;
    },
    chance: (p) => next() < p,
    uuid() {
      const hex = '0123456789abcdef';
      let s = '';
      for (let i = 0; i < 32; i++) {
        let d = int(0, 15);
        if (i === 12) d = 4; // version 4
        if (i === 16) d = 8 + (d & 3); // RFC 4122 variant
        s += hex[d];
        if (i === 7 || i === 11 || i === 15 || i === 19) s += '-';
      }
      return s;
    },
  };
}
