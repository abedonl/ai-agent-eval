/**
 * Deterministic PRNG for seeded runs.
 *
 * Persona generation and motor pacing both need the *same* stream for a given seed; two
 * copies of mulberry32 would silently diverge the day one is "improved", and a seed that
 * no longer reproduces the recording is worse than no seed at all.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
