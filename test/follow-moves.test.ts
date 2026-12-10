// concurrent.followMoves(): text typed in a paragraph that another writer moves at the same time
// lands in the moved copy, whichever arrives first. docs/concurrency.md describes the policy.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defineDocument, text, type ClientDocument, type ServerResolver } from "@articollab/core";
import { concurrent } from "./fixtures/concurrency.ts";
import { Draft, resolveConcurrent } from "./fixtures/concurrent-policies.ts";

const Rich = defineDocument({
  body: text({ marks: { bold: { expand: "after" } }, blocks: { heading: {} }, embeds: { image: {} } }),
});
type Doc = ClientDocument<typeof Rich.definition>;

const follow: ServerResolver<typeof Rich.definition> = ({ batch, concurrent: changes }) =>
  changes === null ? batch.operations : changes.followMoves("body", batch.operations);

const setup = (doc: Doc) => {
  doc.state.body.insert(0, "One\nTwo\nThree");
  doc.state.body.formatBlocks(4, 3, "heading", 2);
};
const view = (doc: Doc) => ({
  text: doc.state.body.toString(),
  headings: doc.state.body.blocks().map((block) => block.attributes.heading ?? null),
});
const both = <V>(result: { ab: { view: V }; ba: { view: V } }) => [result.ab.view, result.ba.view];
const twice = <V>(value: V) => [value, value];
const moveTwoUp = (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 0); };
/** Types `value` one character per batch, from `index` rightward. */
const typeAt = (value: string, index: number) => (doc: Doc) => {
  Array.from(value).forEach((character, offset) => { doc.state.body.insert(index + offset, character); });
};
const run = (a: (doc: Doc) => void, b: (doc: Doc) => void, arrival?: "grouped" | "interleaved") =>
  both(concurrent(Rich, { setup, view, resolve: follow, a, b, ...(arrival === undefined ? {} : { arrival }) }));

describe("concurrent.followMoves()", () => {
  describe("keeps text typed in a moved paragraph in it", () => {
    for (const [where, index, expected] of [
      ["start", 4, "XTwo"], ["middle", 5, "TXwo"], ["end", 7, "TwoX"],
    ] as const) {
      it(`at its ${where}`, () => {
        assert.deepEqual(run(moveTwoUp, typeAt("X", index)), twice({ text: `${expected}\nOne\nThree`, headings: [2, null, null] }));
      });
    }

    for (const arrival of ["grouped", "interleaved"] as const) {
      it(`typed a character at a time, ${arrival}`, () => {
        assert.deepEqual(run(moveTwoUp, typeAt("abc", 7), arrival), twice({ text: "Twoabc\nOne\nThree", headings: [2, null, null] }));
      });
    }

    it("moved down, from the top", () => {
      const moveOneDown = (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 2); };
      assert.deepEqual(run(moveOneDown, typeAt("X", 0)), twice({ text: "Two\nXOne\nThree", headings: [2, null, null] }));
      assert.deepEqual(run(moveOneDown, typeAt("X", 3)), twice({ text: "Two\nOneX\nThree", headings: [2, null, null] }));
    });

    it("when it was emptied and typed in again", () => {
      const retype = (doc: Doc) => { doc.state.body.delete(4, 3); typeAt("New", 4)(doc); };
      assert.deepEqual(run(moveTwoUp, retype), twice({ text: "New\nOne\nThree", headings: [2, null, null] }));
    });

    it("with a new paragraph typed in it", () => {
      assert.deepEqual(run(moveTwoUp, typeAt("\nX", 7)), twice({ text: "Two\nX\nOne\nThree", headings: [2, null, null, null] }));
    });

    it("moved twice, to its last copy", () => {
      const twiceMoved = (doc: Doc) => { moveTwoUp(doc); doc.state.body.moveBlocks(0, 1, 3); };
      assert.deepEqual(run(twiceMoved, typeAt("!", 7)), twice({ text: "One\nThree\nTwo!", headings: [null, null, 2] }));
    });
  });

  it("leaves the old first paragraph's text where it is when a paragraph moves above it", () => {
    assert.deepEqual(run(moveTwoUp, typeAt("X", 0)), twice({ text: "Two\nXOne\nThree", headings: [2, null, null] }));
  });

  it("leaves text typed elsewhere where it is", () => {
    assert.deepEqual(run(moveTwoUp, typeAt("X", 13)), twice({ text: "Two\nOne\nThreeX", headings: [2, null, null] }));
    assert.deepEqual(run(moveTwoUp, typeAt("X", 3)), twice({ text: "Two\nOneX\nThree", headings: [2, null, null] }));
  });

  it("keeps a deletion in the moved paragraph", () => {
    const deleteW = (doc: Doc) => { doc.state.body.delete(5, 1); };
    assert.deepEqual(run(moveTwoUp, deleteW), twice({ text: "To\nOne\nThree", headings: [2, null, null] }));
  });

  it("keeps a paragraph attribute set on the moved paragraph", () => {
    const heading = (doc: Doc) => { doc.state.body.formatBlocks(4, 3, "heading", 3); };
    assert.deepEqual(run(moveTwoUp, heading), twice({ text: "Two\nOne\nThree", headings: [3, null, null] }));
    const first = (doc: Doc) => { doc.state.body.formatBlocks(0, 1, "heading", 1); };
    assert.deepEqual(run((doc) => { doc.state.body.moveBlocks(0, 1, 3); }, first), twice({ text: "Two\nThree\nOne", headings: [2, null, 1] }));
  });

  it("keeps a mark set on the moved paragraph", () => {
    const result = both(concurrent(Rich, { setup, resolve: follow, a: moveTwoUp, b: (doc) => { doc.state.body.format(5, 2, "bold", true); },
      view: (doc) => JSON.parse(JSON.stringify(doc.state.body.toDelta())) as unknown }));
    assert.deepEqual(result, twice([{ insert: "T" }, { insert: "wo", attributes: { bold: true } }, { insert: "\nOne\nThree" }]));
  });

  it("keeps an embed set in the moved paragraph", () => {
    const withImage = (doc: Doc) => { setup(doc); doc.state.body.insertEmbed(5, "image", { src: "a.png" }); };
    const result = both(concurrent(Rich, { setup: withImage, resolve: follow, a: moveTwoUp,
      b: (doc) => { doc.state.body.setEmbed(5, { src: "b.png" }); },
      view: (doc) => JSON.parse(JSON.stringify(doc.state.body.toDelta())) as unknown }));
    assert.deepEqual(result, twice([{ insert: "T" }, { insert: { image: { src: "b.png" } } }, { insert: "wo\nOne\nThree" }]));
  });

  it("keeps one copy of a paragraph two writers move at once: the first move wins", () => {
    const moveTwoDown = (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 3); };
    const result = concurrent(Rich, { setup, view, resolve: follow, a: moveTwoUp, b: moveTwoDown });
    assert.deepEqual(result.ab.view, { text: "Two\nOne\nThree", headings: [2, null, null] });
    assert.deepEqual(result.ba.view, { text: "One\nThree\nTwo", headings: [null, null, 2] });
  });

  it("keeps only the first of two moves to the top", () => {
    // Which paragraph a move to the top swaps with depends on the paragraph it finds there: the
    // later move loses as a whole, and every paragraph stays once.
    const result = concurrent(Rich, { setup, view, resolve: follow, a: moveTwoUp, b: (doc) => { doc.state.body.moveBlocks(2, 1, 0); } });
    assert.deepEqual(result.ab.view, { text: "Two\nOne\nThree", headings: [2, null, null] });
    assert.deepEqual(result.ba.view, { text: "Three\nOne\nTwo", headings: [null, null, 2] });
  });

  it("does nothing without a move", () => {
    assert.deepEqual(run(typeAt("X", 0), typeAt("Y", 13)), twice({ text: "XOne\nTwo\nThreeY", headings: [null, 2, null] }));
  });

  it("chains with the other policies", () => {
    const chained: ServerResolver<typeof Draft.definition> = (context) => resolveConcurrent({ ...context, batch: {
      ...context.batch, operations: context.concurrent?.followMoves("body", context.batch.operations) ?? context.batch.operations,
    } });
    const draft = (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.insert(0, "One\nTwo two\nThree"); };
    const words = (doc: ClientDocument<typeof Draft.definition>) => doc.state.body.toString();
    // Typing lands in the moved paragraph.
    assert.deepEqual(both(concurrent(Draft, { setup: draft, view: words, resolve: chained,
      a: (doc) => { doc.state.body.moveBlocks(1, 1, 0); }, b: (doc) => { doc.state.body.insert(11, "!"); } })), twice("Two two!\nOne\nThree"));
    // A move is neither a deletion nor a replacement to them: two moves keep every paragraph, as
    // followMoves alone does.
    const followOnly: ServerResolver<typeof Draft.definition> = ({ batch, concurrent: changes }) =>
      changes?.followMoves("body", batch.operations) ?? batch.operations;
    const four = (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.insert(0, "One\nTwo\nThree\nFour"); };
    for (const [a, b] of [[[0, 1, 2], [1, 2, 4]], [[3, 1, 2], [1, 2, 4]], [[1, 1, 4], [3, 1, 1]], [[2, 1, 0], [1, 1, 4]]] as const) {
      const move = (args: readonly [number, number, number]) => (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.moveBlocks(...args); };
      const options = { setup: four, view: words, a: move(a), b: move(b) };
      const result = both(concurrent(Draft, { ...options, resolve: chained }));
      assert.deepEqual(result, both(concurrent(Draft, { ...options, resolve: followOnly })), JSON.stringify([a, b]));
      for (const body of result) assert.deepEqual(body.split("\n").sort(), ["Four", "One", "Three", "Two"], `${JSON.stringify([a, b])}: ${body}`);
    }
    // Text typed inside a concurrent deletion of part of it is still dropped.
    assert.deepEqual(both(concurrent(Draft, { setup: draft, view: words, resolve: chained,
      a: (doc) => { doc.state.body.delete(4, 4); }, b: (doc) => { doc.state.body.insert(6, "X"); } })), twice("One\ntwo\nThree"));
  });
});
