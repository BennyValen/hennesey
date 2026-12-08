/**
 * Seeded randomness for the benchmarks. Every random choice in a trial (scenario, worker count, fault
 * kind and timing) comes from one of these generators, so a seed replays the same trial.
 */

/** mulberry32: small, fast, good enough for test scheduling (not for cryptography). */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r: Rng = {
    seed,
    float: next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (xs) => xs[Math.floor(next() * xs.length)],
    weighted: (table) => {
      const total = table.reduce((n, [, w]) => n + w, 0);
      let x = next() * total;
      for (const [v, w] of table) {
        if ((x -= w) < 0) return v;
      }
      return table[table.length - 1][0];
    },
    fork: (label) => rng(hash32(`${seed}:${label}`)),
  };
  return r;
}

export interface Rng {
  readonly seed: number;
  /** Uniform in [0, 1). */
  float(): number;
  /** Uniform integer in [lo, hi], both included. */
  int(lo: number, hi: number): number;
  chance(p: number): boolean;
  pick<T>(xs: readonly T[]): T;
  weighted<T>(table: ReadonlyArray<readonly [T, number]>): T;
  /** An independent generator derived from this seed and a label (so adding a draw in one place does not shift every other draw). */
  fork(label: string): Rng;
}

/** FNV-1a, 32 bit. */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
