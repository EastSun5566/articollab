// Strings that sort in the order an application chooses, with room for another between any two.
// The format, an integer whose first letter gives its length and then a fraction, is that of
// https://github.com/rocicorp/fractional-indexing (CC0), so ranks made by that package are valid.

/** In the order of their UTF-16 code units, by which ranks compare. */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length;
/** Digits that tell apart the ranks of different keys in one place: 1 in about 14 million is equal. */
const KEY_DIGITS = 4;
/** Nothing sorts before the smallest integer, so it is no rank on its own. */
const SMALLEST = `A${"0".repeat(26)}`;

/** The length of the integer that starts with `head`: "a" and "Z" have one digit, "b" and "Y" two. */
function integerLength(head: string): number {
  return head >= "a" ? head.charCodeAt(0) - 95 : 92 - head.charCodeAt(0);
}

export function isRank(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z][0-9A-Za-z]+$/.test(value) || value === SMALLEST) return false;
  // Nothing fits between a rank and the same one with zeros after it, so a fraction ends in another digit.
  const length = integerLength(value[0]!);
  return value.length === length || (value.length > length && !value.endsWith("0"));
}

/**
 * A rank for the value under `key` that sorts after `low` and before `high`; `null` stands for no
 * limit on that side. Different keys get different ranks even between the same two, so writers who
 * insert at one place at the same time never make equal ones.
 */
export function rankBetween(low: string | null, high: string | null, key: string): string {
  for (const rank of [low, high]) {
    if (rank !== null && !isRank(rank)) throw new TypeError(`Not a rank: ${JSON.stringify(rank)}`);
  }
  if (typeof key !== "string") throw new TypeError(`rankBetween() needs the key it is for: ${String(key)}`);
  if (low !== null && high !== null && low >= high) throw new RangeError(`No rank fits between ${low} and ${high}`);
  return placeBetween(low, high) + keyDigits(key);
}

/**
 * A rank for `key` at place `end` among `count` ranks in order, where `here` is its own place, or -1.
 * It keeps its rank if that fits there. Any writer can store any string: what is not a rank is
 * skipped, and equal ones are kept on one side.
 */
export function rankInto(rankOf: (at: number) => string, count: number, here: number, end: number, key: string): string {
  const rankAt = (at: number, below: string | null): string | null => {
    const rank = rankOf(at);
    return isRank(rank) && (below === null || rank < below) ? rank : null;
  };
  let high: string | null = null, low: string | null = null;
  for (let at = end; high === null && at < count; at++) if (at !== here) high = rankAt(at, null);
  for (let at = end - 1; low === null && at >= 0; at--) if (at !== here) low = rankAt(at, high);
  const current = here === -1 ? null : rankAt(here, high);
  return current !== null && (low === null || low < current) ? current : rankBetween(low, high, key);
}

/** Digits that sort between `low` and `high` whatever follows them. */
function placeBetween(low: string | null, high: string | null): string {
  if (low === null && high === null) return "a0";
  const integer = (rank: string) => rank.slice(0, integerLength(rank[0]!));
  if (low === null) {
    const start = integer(high!);
    return step(start, -1) ?? start + fractionBetween("", high!.slice(start.length));
  }
  const start = integer(low), next = step(start, 1), fraction = low.slice(start.length);
  if (high === null) return next ?? start + fractionBetween(fraction, null);
  const end = integer(high);
  if (start === end) return start + fractionBetween(fraction, high.slice(end.length));
  return next !== null && next < end ? next : start + fractionBetween(fraction, null);
}

function fractionBetween(low: string, high: string | null): string {
  let result = "";
  for (let at = 0; ; at++) {
    const from = at < low.length ? DIGITS.indexOf(low[at]!) : 0;
    const to = high === null ? BASE : DIGITS.indexOf(high[at]!);
    if (to - from > 1) return result + DIGITS[(from + to) >> 1]!;
    result += DIGITS[from]!;
    // Below `high` from here on, whatever follows.
    if (to > from) high = null;
  }
}

/** The next integer up or down, or null past the longest one. */
function step(integer: string, by: 1 | -1): string | null {
  const full = by === 1 ? BASE - 1 : 0;
  const digits = Array.from(integer.slice(1), (digit) => DIGITS.indexOf(digit));
  let at = digits.length - 1;
  while (at >= 0 && digits[at] === full) digits[at--] = BASE - 1 - full;
  if (at >= 0) {
    digits[at]! += by;
    return integer[0]! + digits.map((digit) => DIGITS[digit]!).join("");
  }
  const heads = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const head = heads[heads.indexOf(integer[0]!) + by];
  return head === undefined ? null : head + DIGITS[BASE - 1 - full]!.repeat(integerLength(head) - 1);
}

/** FNV-1a over UTF-16 code units, as digits of which the last is not 0. */
function keyDigits(key: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < key.length; at++) hash = Math.imul(hash ^ key.charCodeAt(at), 0x01000193) >>> 0;
  let digits = DIGITS[1 + hash % (BASE - 1)]!;
  hash = Math.floor(hash / (BASE - 1));
  while (digits.length < KEY_DIGITS) {
    digits = DIGITS[hash % BASE]! + digits;
    hash = Math.floor(hash / BASE);
  }
  return digits;
}
