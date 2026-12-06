// What two writers' directly conflicting edits produce, in both arrival orders. docs/concurrency.md
// describes these results; each test name states the behavior.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defineDocument, list, text, type ClientDocument } from "@articollab/core";
import { concurrent } from "./fixtures/concurrency.ts";
import { deleteRange, editWord, Note, resolveIntents } from "./fixtures/conflict-aware.ts";

const Plain = defineDocument({ body: text(), items: list<string>() });
type Body = { insert(index: number, value: string): void; delete(index: number, count: number): void; toString(): string };
const words = (doc: { readonly state: { readonly body: Body } }) => doc.state.body.toString();
const both = <V>(result: { ab: { view: V }; ba: { view: V } }) => [result.ab.view, result.ba.view];
/** Types `value` one character per batch, from `index` rightward. */
const typeAt = (value: string, index: number) => (doc: { readonly state: { readonly body: Body } }) => {
  Array.from(value).forEach((character, offset) => { doc.state.body.insert(index + offset, character); });
};
const replace = (index: number, count: number, value: string) => (body: Body) => {
  body.delete(index, count);
  body.insert(index, value);
};

describe("deletion and replacement", () => {
  const color = "The color red";

  it("deleting a word while another writer edits it leaves the other writer's letter behind", () => {
    const result = concurrent(Plain, { setup: (doc) => { doc.state.body.insert(0, color); }, view: words,
      a: (doc) => { doc.state.body.delete(4, 6); }, b: (doc) => { doc.state.body.insert(9, "u"); } });
    assert.deepEqual(both(result), ["The ured", "The ured"]);
  });

  it("a range deletion also deletes what the server already has inside the range, not what arrives later", () => {
    const result = concurrent(Note, { setup: (doc) => { doc.state.body.insert(0, color); }, view: words, resolve: resolveIntents,
      a: (doc) => { deleteRange(doc, 4, 6); }, b: (doc) => { doc.state.body.insert(9, "u"); } });
    assert.deepEqual(both(result), ["The ured", "The red"]);
  });

  it("a range deletion and a conditional word edit delete the whole word in either order", () => {
    const result = concurrent(Note, { setup: (doc) => { doc.state.body.insert(0, color); }, view: words, resolve: resolveIntents,
      a: (doc) => { deleteRange(doc, 4, 6); }, b: (doc) => { editWord(doc, 4, 5, (body) => { body.insert(9, "u"); }); } });
    assert.deepEqual(both(result), ["The red", "The red"]);
    assert.deepEqual(result.ab.rejected, { a: 0, b: 1 }, "the edit arriving second finds the word deleted");
    assert.deepEqual(result.ba.rejected, { a: 0, b: 0 }, "the deletion arriving second takes the new letter with it");
  });

  it("two replacements of one word both land, side by side", () => {
    const result = concurrent(Plain, { setup: (doc) => { doc.state.body.insert(0, "See you Friday."); }, view: words,
      a: (doc) => { doc.transact(() => { replace(8, 6, "Monday")(doc.state.body); }); },
      b: (doc) => { doc.transact(() => { replace(8, 6, "Sunday")(doc.state.body); }); } });
    // The later insertion goes right after the shared anchor, so it comes first.
    assert.deepEqual(both(result), ["See you SundayMonday.", "See you MondaySunday."]);
  });

  it("of two conditional replacements of one word, the first to arrive wins and the other is rejected", () => {
    const result = concurrent(Note, { setup: (doc) => { doc.state.body.insert(0, "See you Friday."); }, view: words, resolve: resolveIntents,
      a: (doc) => { editWord(doc, 8, 6, replace(8, 6, "Monday")); }, b: (doc) => { editWord(doc, 8, 6, replace(8, 6, "Sunday")); } });
    assert.deepEqual(both(result), ["See you Monday.", "See you Sunday."]);
    assert.deepEqual([result.ab.rejected, result.ba.rejected], [{ a: 0, b: 1 }, { a: 1, b: 0 }]);
  });

  it("deleting a sentence while another writer types in it keeps what was typed; a range deletion keeps only what arrived after it", () => {
    const setup = (doc: ClientDocument<typeof Note.definition>) => { doc.state.body.insert(0, "Keep this. Drop this one. End."); };
    const plain = concurrent(Note, { setup, view: words, a: (doc) => { doc.state.body.delete(11, 15); }, b: typeAt(" now", 20) });
    assert.deepEqual(both(plain), ["Keep this.  nowEnd.", "Keep this.  nowEnd."]);

    const grouped = concurrent(Note, { setup, view: words, resolve: resolveIntents, a: (doc) => { deleteRange(doc, 11, 15); }, b: typeAt(" now", 20) });
    assert.deepEqual(both(grouped), ["Keep this.  nowEnd.", "Keep this. End."]);

    // Online, the typing arrives a character at a time around the deletion: only the first character is inside.
    const interleaved = concurrent(Note, { setup, view: words, resolve: resolveIntents, arrival: "interleaved",
      a: (doc) => { deleteRange(doc, 11, 15); }, b: typeAt(" now", 20) });
    assert.deepEqual(both(interleaved), ["Keep this.  nowEnd.", "Keep this. nowEnd."]);
  });

  it("an offline edit inside an approved replacement still lands; as a conditional edit, the later of the two is rejected", () => {
    // The case from the review app: "Friday" approved as "Monday" while another writer was offline.
    const setup = (doc: ClientDocument<typeof Note.definition>) => { doc.state.body.insert(0, "Meet on Friday."); };
    const approve = (doc: ClientDocument<typeof Note.definition>) => { doc.transact(() => { replace(8, 6, "Monday")(doc.state.body); }); };
    assert.deepEqual(both(concurrent(Note, { setup, view: words, a: approve, b: (doc) => { doc.state.body.insert(11, "-"); } })),
      ["Meet on Monday-.", "Meet on Monday-."]);

    const conditional = concurrent(Note, { setup, view: words, resolve: resolveIntents,
      a: (doc) => { editWord(doc, 8, 6, replace(8, 6, "Monday")); }, b: (doc) => { editWord(doc, 8, 6, (body) => { body.insert(11, "-"); }); } });
    assert.deepEqual(both(conditional), ["Meet on Monday.", "Meet on Fri-day."]);
    assert.deepEqual([conditional.ab.rejected, conditional.ba.rejected], [{ a: 0, b: 1 }, { a: 1, b: 0 }]);

    // A plain edit is not checked: arriving after the replacement, it still lands next to it.
    const unchecked = concurrent(Note, { setup, view: words, resolve: resolveIntents,
      a: (doc) => { editWord(doc, 8, 6, replace(8, 6, "Monday")); }, b: (doc) => { doc.state.body.insert(11, "-"); } });
    assert.deepEqual(both(unchecked), ["Meet on Monday-.", "Meet on Fri-day."]);
  });

  it("text appended right after a word is outside its range, so a conditional replacement does not see it", () => {
    const result = concurrent(Note, { setup: (doc) => { doc.state.body.insert(0, "Meet on Friday."); }, view: words, resolve: resolveIntents,
      a: (doc) => { editWord(doc, 8, 6, replace(8, 6, "Monday")); }, b: (doc) => { doc.state.body.insert(14, "-ish"); } });
    assert.deepEqual(both(result), ["Meet on Monday-ish.", "Meet on Monday-ish."]);
  });
});

describe("insertion direction", () => {
  for (const arrival of ["grouped", "interleaved"] as const) {
    it(`two writers typing forward at one spot never interleave (${arrival})`, () => {
      const result = concurrent(Plain, { setup: (doc) => { doc.state.body.insert(0, "[]"); }, view: words, arrival, a: typeAt("abc", 1), b: typeAt("xyz", 1) });
      assert.deepEqual(both(result), ["[xyzabc]", "[abcxyz]"]);
    });
  }

  it("two writers typing backward at one spot interleave only when their batches arrive interleaved", () => {
    const backward = (value: string) => (doc: ClientDocument<typeof Plain.definition>) => { for (const character of value) doc.state.body.insert(1, character); };
    const scenario = { setup: (doc: ClientDocument<typeof Plain.definition>) => { doc.state.body.insert(0, "[]"); }, view: words, a: backward("cba"), b: backward("zyx") };
    assert.deepEqual(both(concurrent(Plain, scenario)), ["[xyzabc]", "[abcxyz]"]);
    assert.deepEqual(both(concurrent(Plain, { ...scenario, arrival: "interleaved" })), ["[xaybzc]", "[axbycz]"]);
  });

  it("two writers prepending list items one at a time interleave when their batches arrive interleaved, not when grouped", () => {
    const prepend = (prefix: string) => (doc: ClientDocument<typeof Plain.definition>) => { for (const n of [3, 2, 1]) doc.state.items.insert(0, `${prefix}${n}`); };
    const prependAll = (prefix: string) => (doc: ClientDocument<typeof Plain.definition>) => { doc.transact(() => { prepend(prefix)(doc); }); };
    const view = (doc: ClientDocument<typeof Plain.definition>) => doc.state.items.toArray();
    assert.deepEqual(both(concurrent(Plain, { view, a: prepend("a"), b: prepend("b") })),
      [["b1", "b2", "b3", "a1", "a2", "a3"], ["a1", "a2", "a3", "b1", "b2", "b3"]]);
    assert.deepEqual(both(concurrent(Plain, { view, arrival: "interleaved", a: prepend("a"), b: prepend("b") })),
      [["b1", "a1", "b2", "a2", "b3", "a3"], ["a1", "b1", "a2", "b2", "a3", "b3"]]);
    // One batch per writer keeps each writer's items together however the writers' batches arrive.
    assert.deepEqual(both(concurrent(Plain, { view, arrival: "interleaved", a: prependAll("a"), b: prependAll("b") })),
      [["b1", "b2", "b3", "a1", "a2", "a3"], ["a1", "a2", "a3", "b1", "b2", "b3"]]);
  });
});
