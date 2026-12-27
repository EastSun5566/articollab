import assert from "node:assert/strict";

export interface Choices {
  /** A whole number below `count`: a different one in another run. */
  choose(count: number): number;
  /** Whether an earlier run already came this far with the same choices. */
  readonly repeated: boolean;
}

/** One set of choices for each way to answer the `choose()` calls of a loop's body, which must depend on nothing else. */
export function* everyRun(): Generator<Choices, void> {
  const path: { choice: number; readonly count: number }[] = [];
  for (let changed = 0; ; changed = path.length) {
    let depth = 0;
    yield {
      choose(count) {
        if (depth === path.length) path.push({ choice: 0, count });
        const step = path[depth++]!;
        assert.equal(step.count, count, "a run must depend only on its choices");
        return step.choice;
      },
      get repeated() { return depth < changed; },
    };
    while (path.length > 0 && path.at(-1)!.choice === path.at(-1)!.count - 1) path.pop();
    if (path.length === 0) return;
    path.at(-1)!.choice++;
  }
}
