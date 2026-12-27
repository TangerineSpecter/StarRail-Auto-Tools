/** Zero-dependency deterministic property-based testing helper with shrinking. */
export interface Rng {
  next(): number; // [0, 1)
  int(min: number, max: number): number; // inclusive
  float(min: number, max: number): number;
  bool(pTrue?: number): boolean;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    float: (min, max) => min + next() * (max - min),
    bool: (pTrue = 0.5) => next() < pTrue,
    pick: (items) => items[Math.floor(next() * items.length)]!,
    shuffle: (items) => {
      const copy = items.slice();
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      }
      return copy;
    },
  };
}

export interface ForAllOptions<T> {
  runs?: number;
  seed?: number;
  shrink?: (value: T) => T[];
}

export function forAll<T>(
  name: string,
  gen: (rng: Rng, index: number) => T,
  predicate: (value: T) => boolean | void,
  options: ForAllOptions<T> = {},
): void {
  const runs = options.runs ?? 120;
  const seed = options.seed ?? 0x20261227;
  const rng = createRng(seed);
  const fails = (value: T): { ok: boolean; err?: unknown } => {
    try {
      const res = predicate(value);
      return { ok: res !== false };
    } catch (err) {
      return { ok: false, err };
    }
  };
  for (let i = 0; i < runs; i += 1) {
    const sample = gen(rng, i);
    const outcome = fails(sample);
    if (outcome.ok) continue;
    let minimal = sample;
    let lastErr = outcome.err;
    if (options.shrink) {
      for (let step = 0; step < 32; step += 1) {
        const candidates = options.shrink(minimal);
        const smaller = candidates.find((c) => !fails(c).ok);
        if (smaller === undefined) break;
        minimal = smaller;
        lastErr = fails(smaller).err;
      }
    }
    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "returned false");
    throw new Error(
      `PBT "${name}" failed (seed=${seed}, run=${i}): ${detail}\nCounterexample: ${JSON.stringify(minimal)}`,
    );
  }
}

export function shrinkNumber(n: number, min = 0): number[] {
  if (n === min) return [];
  const out = [min];
  const mid = (n + min) / 2;
  if (Number.isInteger(n)) {
    const im = Math.trunc(mid);
    if (im !== n && im !== min) out.push(im);
  } else if (Math.abs(mid - n) > 1e-9) {
    out.push(mid);
  }
  return out;
}
