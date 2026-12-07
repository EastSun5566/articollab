// What two writers' directly conflicting edits produce, in both arrival orders. docs/concurrency.md
// describes these results; each test name states the behavior.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defineDocument, list, map, text, type ClientDocument, type CursorRange } from "@articollab/core";
import { concurrent } from "./fixtures/concurrency.ts";
import { deleteRange, editWord, Note, resolveIntents } from "./fixtures/conflict-aware.ts";

const Plain = defineDocument({ body: text(), items: list<string>() });
type Body = { insert(index: number, value: string): void; delete(index: number, count: number): void; toString(): string };
const words = (doc: { readonly state: { readonly body: Body } }) => doc.state.body.toString();
/** Deltas hold frozen objects; compare them as JSON. */
const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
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

describe("moves", () => {
  const Items = defineDocument({ items: list<string>() });
  const setup = (doc: ClientDocument<typeof Items.definition>) => { for (const item of ["A", "B", "C", "D"]) doc.state.items.push(item); };
  const view = (doc: ClientDocument<typeof Items.definition>) => doc.state.items.toArray();

  it("an item inserted after an item that moves stays at the old place, not next to the moved item", () => {
    const result = concurrent(Items, { setup, view, a: (doc) => { doc.state.items.insert(4, "E"); }, b: (doc) => { doc.state.items.move(3, 0); } });
    assert.deepEqual(both(result), [["D", "A", "B", "C", "E"], ["D", "A", "B", "C", "E"]]);
  });

  it("of two moves of one item, the later to arrive wins, and the item is never duplicated", () => {
    const result = concurrent(Items, { setup, view, a: (doc) => { doc.state.items.move(0, 3); }, b: (doc) => { doc.state.items.move(0, 1); } });
    assert.deepEqual(both(result), [["B", "A", "C", "D"], ["B", "C", "D", "A"]]);
  });

  it("a card reordered while another writer moves it to another column keeps both changes", () => {
    const Board = defineDocument({ order: list<string>(), columns: map<string>() });
    const result = concurrent(Board, {
      setup: (doc) => { for (const [card, column] of [["a", "todo"], ["b", "todo"], ["c", "doing"], ["d", "todo"]] as const) { doc.state.order.push(card); doc.state.columns.set(card, column); } },
      view: (doc) => Object.fromEntries(["todo", "doing"].map((column) => [column, doc.state.order.toArray().filter((card) => doc.state.columns.get(card) === column)])),
      a: (doc) => { doc.state.order.move(3, 0); }, b: (doc) => { doc.state.columns.set("d", "doing"); } });
    assert.deepEqual(both(result), [{ todo: ["a", "b"], doing: ["d", "c"] }, { todo: ["a", "b"], doing: ["d", "c"] }]);
  });

  it("tree children kept as arrays in a Map duplicate a node moved while its old parent is reordered; a parent Map with one List does not", () => {
    // Writer A moves x from folder P to folder Q; writer B reorders P, putting x last.
    const Arrays = defineDocument({ children: map<string[]>() });
    const arrays = concurrent(Arrays, {
      setup: (doc) => { doc.state.children.set("P", ["x", "y"]); doc.state.children.set("Q", ["z"]); },
      view: (doc) => ({ P: doc.state.children.get("P"), Q: doc.state.children.get("Q") }),
      a: (doc) => { doc.transact(() => { doc.state.children.set("P", ["y"]); doc.state.children.set("Q", ["z", "x"]); }); },
      b: (doc) => { doc.state.children.set("P", ["y", "x"]); } });
    assert.deepEqual(both(arrays), [{ P: ["y", "x"], Q: ["z", "x"] }, { P: ["y"], Q: ["z", "x"] }]);

    const Parents = defineDocument({ order: list<string>(), parents: map<string>() });
    const parents = concurrent(Parents, {
      setup: (doc) => { for (const [node, parent] of [["x", "P"], ["y", "P"], ["z", "Q"]] as const) { doc.state.order.push(node); doc.state.parents.set(node, parent); } },
      view: (doc) => Object.fromEntries(["P", "Q"].map((parent) => [parent, doc.state.order.toArray().filter((node) => doc.state.parents.get(node) === parent)])),
      a: (doc) => { doc.state.parents.set("x", "Q"); }, b: (doc) => { doc.state.order.move(0, 2); } });
    assert.deepEqual(both(parents), [{ P: ["y"], Q: ["z", "x"] }, { P: ["y"], Q: ["z", "x"] }]);
  });
});

describe("map values", () => {
  it("two writers changing different fields of one Map value keep only the later value; separate Maps keep both", () => {
    const Cards = defineDocument({ cards: map<{ title: string; owner: string }>(), titles: map<string>(), owners: map<string>() });
    const result = concurrent(Cards, {
      setup: (doc) => { doc.state.cards.set("c", { title: "Draft", owner: "Ann" }); doc.state.titles.set("c", "Draft"); doc.state.owners.set("c", "Ann"); },
      view: (doc) => ({ whole: doc.state.cards.get("c"), split: { title: doc.state.titles.get("c"), owner: doc.state.owners.get("c") } }),
      a: (doc) => { doc.transact(() => { doc.state.cards.set("c", { ...doc.state.cards.get("c")!, title: "Final" }); doc.state.titles.set("c", "Final"); }); },
      b: (doc) => { doc.transact(() => { doc.state.cards.set("c", { ...doc.state.cards.get("c")!, owner: "Bo" }); doc.state.owners.set("c", "Bo"); }); } });
    assert.deepEqual(both(result), [
      { whole: { title: "Draft", owner: "Bo" }, split: { title: "Final", owner: "Bo" } },
      { whole: { title: "Final", owner: "Ann" }, split: { title: "Final", owner: "Bo" } },
    ]);
  });

  const Tasks = defineDocument({ tasks: map<{ title: string; owner: string | null }>(), log: list<string>() });
  const task = (doc: ClientDocument<typeof Tasks.definition>) => { doc.state.tasks.set("t", { title: "Draft", owner: null }); };
  const view = (doc: ClientDocument<typeof Tasks.definition>) => ({ task: doc.state.tasks.get("t") ?? null, log: doc.state.log.toArray() });

  it("two writers updating different fields of one Map value keep both", () => {
    const result = concurrent(Tasks, { setup: task, view,
      a: (doc) => { doc.state.tasks.update("t", { title: "Final" }); }, b: (doc) => { doc.state.tasks.update("t", { owner: "Bo" }); } });
    assert.deepEqual(both(result), Array(2).fill({ task: { title: "Final", owner: "Bo" }, log: [] }));
    assert.deepEqual([result.ab.rejected, result.ba.rejected], Array(2).fill({ a: 0, b: 0 }));
  });

  it("an update that arrives after a concurrent delete is rejected with its whole batch", () => {
    const result = concurrent(Tasks, { setup: task, view,
      a: (doc) => { doc.transact(() => { doc.state.tasks.update("t", { title: "Final" }); doc.state.log.push("renamed"); }); },
      b: (doc) => { doc.state.tasks.delete("t"); } });
    // Arriving first, the update applies and the delete then removes the task.
    assert.deepEqual(result.ab, { view: { task: null, log: ["renamed"] }, rejected: { a: 0, b: 0 } });
    assert.deepEqual(result.ba, { view: { task: null, log: [] }, rejected: { a: 1, b: 0 } });
  });

  it("of two writers claiming a task with expect, the first to arrive wins and the other is rejected", () => {
    const claim = (owner: string) => (doc: ClientDocument<typeof Tasks.definition>) => {
      doc.transact(() => { doc.state.tasks.update("t", { owner }, { expect: { owner: null } }); doc.state.log.push(owner); });
    };
    const result = concurrent(Tasks, { setup: task, view, a: claim("Ann"), b: claim("Bo") });
    assert.deepEqual(result.ab, { view: { task: { title: "Draft", owner: "Ann" }, log: ["Ann"] }, rejected: { a: 0, b: 1 } });
    assert.deepEqual(result.ba, { view: { task: { title: "Draft", owner: "Bo" }, log: ["Bo"] }, rejected: { a: 1, b: 0 } });
  });
});

describe("formatting, comments and blocks", () => {
  const Rich = defineDocument({
    body: text({ marks: { bold: { expand: "after" }, link: { expand: "none" } }, blocks: { heading: {} } }),
    comments: map<CursorRange>(),
  });
  type Doc = ClientDocument<typeof Rich.definition>;
  const delta = (doc: Doc) => doc.state.body.toDelta();
  const hello = (doc: Doc) => { doc.state.body.insert(0, "hello world"); };

  it("a mark covers text typed into its range concurrently, and text at its end only if it expands there", () => {
    const edges = (doc: Doc) => { doc.state.body.insert(11, "!"); doc.state.body.insert(8, "-"); doc.state.body.insert(6, "big "); };
    const bold = concurrent(Rich, { setup: hello, view: delta, a: (doc) => { doc.state.body.format(6, 5, "bold", true); }, b: edges });
    assert.deepEqual(both(bold).map(json), Array(2).fill([{ insert: "hello big " }, { insert: "wo-rld!", attributes: { bold: true } }]));
    const link = concurrent(Rich, { setup: hello, view: delta, a: (doc) => { doc.state.body.format(6, 5, "link", "https://example.com"); }, b: edges });
    assert.deepEqual(both(link).map(json),
      Array(2).fill([{ insert: "hello big " }, { insert: "wo-rld", attributes: { link: "https://example.com" } }, { insert: "!" }]));
  });

  it("a mark whose first characters are deleted concurrently still covers the rest", () => {
    const result = concurrent(Rich, { setup: hello, view: delta, a: (doc) => { doc.state.body.format(6, 5, "bold", true); }, b: (doc) => { doc.state.body.delete(4, 4); } });
    assert.deepEqual(both(result).map(json), Array(2).fill([{ insert: "hell" }, { insert: "rld", attributes: { bold: true } }]));
  });

  it("where bolding and unbolding overlap, the later to arrive wins", () => {
    const result = concurrent(Rich, { setup: hello, view: delta,
      a: (doc) => { doc.state.body.format(0, 8, "bold", true); }, b: (doc) => { doc.state.body.format(4, 7, "bold", null); } });
    assert.deepEqual(both(result).map(json), [
      [{ insert: "hell", attributes: { bold: true } }, { insert: "o world" }],
      [{ insert: "hello wo", attributes: { bold: true } }, { insert: "rld" }],
    ]);
  });

  it("a comment whose text is deleted becomes empty, or covers only what was typed into it concurrently", () => {
    const setup = (doc: Doc) => { hello(doc); doc.state.comments.set("c", doc.state.body.rangeAt(6, 5)); };
    const view = (doc: Doc) => ({ text: doc.state.body.toString(), comment: doc.state.body.rangeIndex(doc.state.comments.get("c")!) });
    const emptied = concurrent(Rich, { setup, view, a: (doc) => { doc.state.body.delete(5, 6); }, b: (doc) => { doc.state.body.insert(0, ">"); } });
    assert.deepEqual(both(emptied), Array(2).fill({ text: ">hello", comment: { index: 6, count: 0 } }));
    const typedInto = concurrent(Rich, { setup, view, a: (doc) => { doc.state.body.delete(5, 6); }, b: (doc) => { doc.state.body.insert(8, "x"); } });
    assert.deepEqual(both(typedInto), Array(2).fill({ text: "hellox", comment: { index: 5, count: 1 } }));
  });

  describe("moving a paragraph", () => {
    // Text has no block move: moving "Two" to the top deletes it and inserts a copy.
    const setup = (doc: Doc) => {
      doc.state.body.insert(0, "One\nTwo\nThree");
      doc.state.body.formatBlocks(4, 3, "heading", 2);
      doc.state.comments.set("c", doc.state.body.rangeAt(4, 3));
    };
    const view = (doc: Doc) => ({
      text: doc.state.body.toString(),
      headings: doc.state.body.blocks().map((block) => block.attributes.heading ?? null),
      comment: doc.state.body.rangeIndex(doc.state.comments.get("c")!),
    });
    const moveTwoUp = (doc: Doc) => { doc.transact(() => {
      doc.state.body.delete(3, 4); // "\nTwo": the paragraph and the line break that starts it
      doc.state.body.insert(0, "Two\n");
      doc.state.body.formatBlocks(0, 3, "heading", 2);
    }); };

    it("sends text typed into it concurrently to the end of the paragraph before its old place, and empties its comments", () => {
      const result = concurrent(Rich, { setup, view, a: moveTwoUp, b: (doc) => { doc.state.body.insert(7, "!"); } });
      assert.deepEqual(both(result), Array(2).fill({ text: "Two\nOne!\nThree", headings: [2, null, null], comment: { index: 7, count: 0 } }));
    });

    it("hands its block attributes to the next paragraph if the line break after it is deleted instead of the one before", () => {
      const result = concurrent(Rich, { setup, view, b: () => {}, a: (doc) => { doc.transact(() => {
        doc.state.body.delete(4, 4); // "Two\n"
        doc.state.body.insert(0, "Two\n");
        doc.state.body.formatBlocks(0, 3, "heading", 2);
      }); } });
      assert.deepEqual(both(result), Array(2).fill({ text: "Two\nOne\nThree", headings: [2, null, 2], comment: { index: 8, count: 0 } }));
    });
  });
});
