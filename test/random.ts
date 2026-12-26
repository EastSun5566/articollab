/**
 * Whole numbers below a limit, the same for each seed. It uses the high bits of a linear congruential
 * generator: the low ones repeat after a few steps, so `state % 2` would only alternate.
 */
export function seededRandom(seed: number): (limit: number) => number {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}
