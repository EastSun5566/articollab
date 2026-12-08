import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TextState } from "../packages/core/dist/text.js";
import { TextValues } from "../packages/core/dist/text-values.js";

const id = (bunchId: string, counter: number) => ({ bunchId, counter });

/** Every value of `bunchId` from counter 0 to `end`, as an array with undefined for absent ones. */
function read(values: TextValues, bunchId: string, end: number): (string | undefined)[] {
  return Array.from({ length: end }, (_, counter) => values.get(id(bunchId, counter)));
}

describe("TextValues", () => {
  it("reads nothing when empty", () => {
    assert.equal(TextValues.empty().get(id("a", 0)), undefined);
    assert.equal(TextValues.empty().get(id("a", 40)), undefined);
  });

  it("sets and deletes runs across chunk boundaries", () => {
    const run = Array.from({ length: 40 }, (_, index) => String(index + 30));
    const values = TextValues.empty().setRun("b", 30, run);
    for (let counter = 0; counter < 100; counter++) {
      assert.equal(values.get(id("b", counter)), counter >= 30 && counter < 70 ? String(counter) : undefined, `counter ${counter}`);
    }
    const deleted = values.deleteRun("b", 31, 3).deleteRun("b", 63, 2);
    for (const counter of [31, 32, 33, 63, 64]) assert.equal(deleted.get(id("b", counter)), undefined, `counter ${counter}`);
    for (const counter of [30, 34, 62, 65]) assert.equal(deleted.get(id("b", counter)), String(counter), `counter ${counter}`);
    // Earlier states are unchanged.
    assert.deepEqual(read(values, "b", 70).slice(30), run);
    assert.equal(TextValues.empty().get(id("b", 30)), undefined);
    // Deleting everything leaves nothing.
    assert.deepEqual(read(values.deleteRun("b", 0, 100), "b", 100), Array.from({ length: 100 }, () => undefined));
  });

  it("returns the same state when a delete removes nothing", () => {
    const values = TextValues.empty().setRun("b", 0, ["x"]);
    assert.equal(values.deleteRun("b", 1, 70), values);
    assert.equal(values.deleteRun("other", 0, 5), values);
    assert.equal(values.setRun("b", 3, []), values);
  });

  it("keeps holes between values of one chunk, and values around a deleted one", () => {
    const values = TextValues.empty().setRun("b", 5, ["five"]).setRun("b", 0, ["zero"]).setRun("b", 3, ["three"]);
    assert.deepEqual(read(values, "b", 7), ["zero", undefined, undefined, "three", undefined, "five", undefined]);
    assert.deepEqual(read(values.deleteRun("b", 0, 1), "b", 6), [undefined, undefined, undefined, "three", undefined, "five"]);
    assert.deepEqual(read(values.deleteRun("b", 3, 3), "b", 6), ["zero", undefined, undefined, undefined, undefined, undefined]);
    // A value set again after its chunk shrank to one value.
    assert.deepEqual(read(values.deleteRun("b", 3, 3).setRun("b", 1, ["one"]), "b", 3), ["zero", "one", undefined]);
  });

  it("keeps bunches apart, even when a bunch ID looks like a chunk key", () => {
    const values = TextValues.empty().setRun("x", 32, ["x32"]).setRun("1:x", 0, ["1:x0"]).setRun("1", 0, ["one"]);
    assert.equal(values.get(id("x", 32)), "x32");
    assert.equal(values.get(id("1:x", 0)), "1:x0");
    assert.equal(values.get(id("1", 0)), "one");
    assert.equal(values.get(id("x", 0)), undefined);
    assert.equal(values.deleteRun("1:x", 0, 1).get(id("x", 32)), "x32");
  });

  it("keeps code points outside the BMP and the embed character as single values", () => {
    const values = TextValues.empty().setRun("b", 31, ["😀", "￼", "中"]);
    assert.deepEqual(read(values, "b", 34).slice(31), ["😀", "￼", "中"]);
  });

  it("loads a snapshot's values in list order, skipping deleted ranges", () => {
    const ranges = [
      { bunchId: "b", startCounter: 30, count: 4, isDeleted: false },
      { bunchId: "a", startCounter: 0, count: 2, isDeleted: true },
      { bunchId: "a", startCounter: 2, count: 1, isDeleted: false },
      { bunchId: "b", startCounter: 0, count: 2, isDeleted: false },
      { bunchId: "b", startCounter: 64, count: 1, isDeleted: false },
    ];
    const loaded = TextValues.load(ranges, ["b30", "b31", "b32", "b33", "a2", "b0", "b1", "b64"]);
    const built = TextValues.empty()
      .setRun("b", 30, ["b30", "b31", "b32", "b33"]).setRun("a", 2, ["a2"]).setRun("b", 0, ["b0", "b1"]).setRun("b", 64, ["b64"]);
    for (const bunchId of ["a", "b"]) assert.deepEqual(read(loaded, bunchId, 70), read(built, bunchId, 70), bunchId);
    // A loaded state changes like any other.
    assert.deepEqual(read(loaded.deleteRun("b", 31, 2).setRun("a", 0, ["a0"]), "b", 34).slice(30), ["b30", undefined, undefined, "b33"]);
    assert.equal(TextValues.load([{ bunchId: "a", startCounter: 0, count: 3, isDeleted: true }], []).get(id("a", 0)), undefined);
  });

  it("reads a hand-built snapshot's ranges once, so a getter cannot make values disagree with IDs", () => {
    let reads = 0;
    const range = { get bunchId() { reads++; return reads <= 4 ? "a" : "z"; }, startCounter: 0, count: 2, isDeleted: false };
    let listReads = 0;
    const snapshot = { get idList() { listReads++; return listReads === 1 ? [range] : []; }, value: "xy" };
    const state = TextState.load(snapshot);
    assert.equal(state.toString(), "xy");
    assert.equal(listReads, 1);
  });

  it("matches a map of every value through random runs, and its reader matches get", () => {
    let seed = 2026;
    const random = (bound: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % bound; };
    const bunches = ["a", "b", "0:a", "1:b"];
    const key = (bunchId: string, counter: number) => `${bunchId}/${String(counter)}`;
    let values = TextValues.empty(), model = new Map<string, string>();
    const history: [TextValues, Map<string, string>][] = [];
    for (let step = 0; step < 2000; step++) {
      const bunchId = bunches[random(bunches.length)]!, start = random(120), count = 1 + random(40);
      if (random(3) === 0) {
        values = values.deleteRun(bunchId, start, count);
        model = new Map(model);
        for (let counter = start; counter < start + count; counter++) model.delete(key(bunchId, counter));
      } else {
        const run = Array.from({ length: count }, () => String(random(1000)));
        values = values.setRun(bunchId, start, run);
        model = new Map(model);
        run.forEach((value, offset) => model.set(key(bunchId, start + offset), value));
      }
      if (step % 100 === 0) history.push([values, model]);
    }
    history.push([values, model]);
    for (const [state, expected] of history) {
      const reader = state.reader();
      for (const bunchId of bunches) {
        for (let counter = 0; counter < 170; counter++) {
          const want = expected.get(key(bunchId, counter));
          assert.equal(state.get(id(bunchId, counter)), want, `${bunchId} ${counter}`);
          assert.equal(reader(id(bunchId, counter)), want, `${bunchId} ${counter} by reader`);
        }
      }
      // Out of order, through the same reader.
      for (let step = 0; step < 500; step++) {
        const bunchId = bunches[random(bunches.length)]!, counter = random(170);
        assert.equal(reader(id(bunchId, counter)), expected.get(key(bunchId, counter)));
      }
    }
  });
});
