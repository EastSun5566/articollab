// The seeded edits behind the fragmented Text fixtures: random insertions, then random deletions of
// a quarter as many, so the text ends with `size` visible code points and scattered tombstones.
// Every benchmark that compares fixtures, including against other libraries, replays these.

export interface FragmentedEdits {
  /** Insertions in order, each at a code point index of the text so far. */
  readonly inserts: readonly { readonly position: number; readonly value: string }[];
  /** Deletions in order, each of one code point at an index of the text so far. */
  readonly deletes: readonly number[];
  /** The text after every edit. */
  readonly value: string;
}

export function fragmentedEdits(size: number, seed = 42): FragmentedEdits {
  let state = seed;
  const choose = (bound: number) => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) % bound;
  };
  const oracle: string[] = [];
  const deleted = Math.floor(size / 4);
  const inserts = Array.from({ length: size + deleted }, (_, index) => {
    const position = choose(oracle.length + 1), value = (index + 1) % 11 === 0 ? "😀" : "x";
    oracle.splice(position, 0, value);
    return { position, value };
  });
  const deletes = Array.from({ length: deleted }, () => {
    const position = choose(oracle.length);
    oracle.splice(position, 1);
    return position;
  });
  return { inserts, deletes, value: oracle.join("") };
}

/** Calls `group` once per run of up to `size` consecutive items. */
export function inGroups<T>(items: readonly T[], size: number, group: (items: readonly T[]) => void): void {
  for (let start = 0; start < items.length; start += size) group(items.slice(start, start + size));
}
