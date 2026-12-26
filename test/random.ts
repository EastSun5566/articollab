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

/**
 * The seeds a test runs: the `usual` ones, or 1 up to that number. With `FUZZ_SEEDS`, that many from
 * `FUZZ_FROM` (1) up instead: the nightly workflow sets both, to try other seeds each night.
 */
export function fuzzSeeds(usual: number | readonly number[]): readonly number[] {
  const { FUZZ_SEEDS, FUZZ_FROM } = process.env;
  if (FUZZ_SEEDS === undefined && typeof usual !== "number") return usual;
  const count = Number(FUZZ_SEEDS ?? usual), from = FUZZ_SEEDS === undefined ? 1 : Number(FUZZ_FROM ?? 1);
  // No seeds would pass without testing anything.
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(from) || from < 1) {
    throw new RangeError(`FUZZ_SEEDS and FUZZ_FROM must be whole numbers from 1 up: ${FUZZ_SEEDS}, ${FUZZ_FROM}`);
  }
  return Array.from({ length: count }, (_, index) => from + index);
}
