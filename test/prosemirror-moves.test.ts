// Paragraph moves in a ProseMirror editor: a change that only reorders whole paragraphs, such as a
// drop, is written as text.moveBlocks(), so that typing another writer does in them follows them.
// Text dropped within paragraphs keeps the marks, embeds and paragraph attributes the slice carries.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { setBlockType, toggleMark } from "prosemirror-commands";
import { wrapInList } from "prosemirror-schema-list";
import { NodeSelection, TextSelection, type Selection } from "prosemirror-state";

import { createUndoManager, type DocumentOperation, type ServerResolver } from "@articollab/core";
import { textToDoc } from "@articollab/prosemirror";
import { editorSchema, imageMapping, json, network, Note } from "./prosemirror-helpers.ts";

type Shape = typeof Note.definition;
type Writer = ReturnType<ReturnType<typeof network>["writer"]>;
const nodes = editorSchema.nodes, marks = editorSchema.marks;
const networks: ReturnType<typeof network>[] = [];
const open = (resolve?: ServerResolver<Shape>) => { const made = network(editorSchema, resolve); networks.push(made); return made; };
after(() => { for (const each of networks) each.destroy(); });
const follow: ServerResolver<Shape> = ({ batch, concurrent }) => concurrent?.followMoves("body", batch.operations) ?? batch.operations;

const lines = (w: Writer) => w.doc.state.body.toString().split("\n");
const showsText = (w: Writer, mapping?: typeof imageMapping) => {
  assert.equal(json(w.state), JSON.stringify(textToDoc(w.doc.state.body, editorSchema, mapping).toJSON()));
};
/** Whether the writer's latest batch copies text, as a move does. */
const moved = (w: Writer) => (w.outbox.at(-1)?.operations ?? []).some((operation: DocumentOperation<Shape>) =>
  operation.type === "text/insert" && operation.copyOf !== undefined);

/** Drops the node at `from` right before position `to`, as prosemirror-view does when a drag moves it. */
function drop(w: Writer, from: number, to: number) {
  const node = w.state.doc.nodeAt(from)!;
  const tr = w.state.tr.setSelection(NodeSelection.create(w.state.doc, from));
  tr.deleteSelection();
  const at = tr.mapping.map(to);
  tr.replaceRangeWith(at, at, node);
  w.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, at)).setMeta("uiEvent", "drop"));
}
/** The position of top-level child `index`, or the end of the document. */
const child = (w: Writer, index: number) => {
  let position = 0;
  for (let at = 0; at < index; at++) position += w.state.doc.child(at).nodeSize;
  return position;
};
/** A writer whose document has one paragraph for each of `texts`, sent and received. */
function paragraphs(texts: readonly string[], resolve?: ServerResolver<Shape>) {
  const net = open(resolve);
  const a = net.writer();
  a.doc.state.body.insert(0, texts.join("\n"));
  net.sync();
  return { ...net, a };
}

describe("ProseMirror paragraph moves", () => {
  it("writes a dropped paragraph as a move, up, down, to the top and to the end", () => {
    for (const [from, to, expected] of [
      [2, 0, ["Three", "One", "Two", "Four"]],
      [0, 2, ["Two", "One", "Three", "Four"]],
      [3, 1, ["One", "Four", "Two", "Three"]],
      [1, 4, ["One", "Three", "Four", "Two"]],
    ] as const) {
      const { a } = paragraphs(["One", "Two", "Three", "Four"]);
      drop(a, child(a, from), child(a, to));
      assert.deepEqual(lines(a), expected, `${from} to ${to}`);
      assert.equal(a.outbox.length, 1);
      assert.ok(moved(a), `${from} to ${to} is a move`);
      showsText(a);
    }
  });

  it("keeps the moved paragraph's marks, embeds and attributes, and another editor converges", () => {
    const { a, writer, sync } = paragraphs(["One", "Two", "Three"]);
    const b = writer();
    sync();
    a.select(child(a, 1) + 1, child(a, 1) + 4);
    a.run(toggleMark(marks.strong!));
    a.run(setBlockType(nodes.heading!, { level: 2 }));
    sync();
    drop(a, child(a, 1), child(a, 3));
    assert.ok(moved(a));
    sync();
    assert.deepEqual(lines(b), ["One", "Three", "Two"]);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{}, {}, { heading: 2 }]);
    assert.deepEqual(JSON.parse(JSON.stringify(a.doc.state.body.toDelta())), [{ insert: "One\nThree\n" }, { insert: "Two", attributes: { bold: true } }]);
    assert.equal(json(b.state), json(a.state));
    showsText(b);
  });

  it("moves a list item in its list, and a paragraph dropped into a list takes the list's attributes", () => {
    const { a } = paragraphs(["One", "Two", "Three", "Four"]);
    a.select(1, child(a, 3) - 1);
    a.run(wrapInList(nodes.bullet_list!));
    a.outbox.splice(0);
    // The list holds One, Two and Three: move Three to the top of it.
    const list = a.state.doc.child(0);
    const third = 1 + list.child(0).nodeSize + list.child(1).nodeSize;
    drop(a, third, 1);
    assert.deepEqual(lines(a), ["Three", "One", "Two", "Four"]);
    assert.ok(moved(a));
    showsText(a);
    // Four goes into the list, between One and Two.
    a.outbox.splice(0);
    const four = child(a, 1), into = 1 + a.state.doc.child(0).child(0).nodeSize + a.state.doc.child(0).child(1).nodeSize;
    const tr = a.state.tr.delete(four, four + a.state.doc.child(1).nodeSize);
    tr.insert(into, nodes.list_item!.create(null, nodes.paragraph!.create(null, editorSchema.text("Four"))));
    a.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, into + 3)).setMeta("uiEvent", "drop"));
    assert.deepEqual(lines(a), ["Three", "One", "Four", "Two"]);
    assert.ok(moved(a));
    assert.equal(a.outbox.length, 1);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes.list ?? null), ["bullet", "bullet", "bullet", "bullet"]);
    showsText(a);
  });

  it("moves the paragraph the selection is in, of two that swap places", () => {
    for (const [from, to] of [[0, 2], [1, 0]] as const) {
      const { a } = paragraphs(["One", "Two"]);
      const text = a.state.doc.child(from).textContent;
      drop(a, child(a, from), child(a, to));
      assert.deepEqual(lines(a), ["Two", "One"]);
      const copies = a.outbox.at(-1)!.operations.flatMap((operation) => operation.type === "text/insert" && operation.copyOf !== undefined ? [operation.value] : []);
      assert.ok(copies.join("").includes(text), `${text} is the one copied: ${copies.join("|")}`);
    }
  });

  it("undoes a move in one step", () => {
    const net = open();
    let history: ReturnType<typeof createUndoManager> | undefined;
    const a = net.writer((doc) => ({ history: history = createUndoManager(doc, { captureTimeout: 0 }) }));
    a.doc.state.body.insert(0, "One\nTwo\nThree");
    history!.clear();
    drop(a, child(a, 2), 0);
    assert.deepEqual(lines(a), ["Three", "One", "Two"]);
    assert.ok(history!.undo());
    assert.deepEqual(lines(a), ["One", "Two", "Three"]);
    // Undo moves the paragraph back as a move too.
    assert.ok(moved(a));
    showsText(a);
    assert.ok(history!.redo());
    assert.deepEqual(lines(a), ["Three", "One", "Two"]);
    showsText(a);
  });

  it("with followMoves on the server, another writer's typing in the dragged paragraph follows it, in either order", () => {
    for (const first of ["move", "typing"] as const) {
      const { a, writer, sync } = paragraphs(["One", "Two", "Three"], follow);
      const b = writer();
      sync();
      drop(a, child(a, 2), 0);
      b.select(child(b, 2) + 6);
      b.type("!");
      if (first === "move") { a.send(); b.send(); } else { b.send(); a.send(); }
      sync();
      for (const w of [a, b]) {
        assert.deepEqual(lines(w), ["Three!", "One", "Two"], first);
        showsText(w);
      }
    }
  });

  it("finds a move past paragraphs whose text repeats at its edges", () => {
    const { a } = paragraphs(["x", "Y", "x", "Z"]);
    // The first two paragraphs go to the end; the first stays "x", so the change starts later.
    const tr = a.state.tr;
    const moving = [a.state.doc.child(0), a.state.doc.child(1)];
    tr.delete(0, child(a, 2));
    tr.insert(tr.doc.content.size, moving);
    a.view.dispatch(tr.setMeta("uiEvent", "drop"));
    assert.deepEqual(lines(a), ["x", "Z", "x", "Y"]);
    assert.ok(moved(a));
    showsText(a);
  });

  it("moves the twin the selection is in, when the move reaches past a repeated paragraph", () => {
    const { a, writer, sync } = paragraphs(["x", "Y", "x"], follow);
    const b = writer();
    sync();
    // The first paragraph goes to the end, where it is selected; the last paragraph reads "x" before and after.
    drop(a, 0, child(a, 3));
    b.select(2);
    b.type("!");
    a.send();
    b.send();
    sync();
    for (const w of [a, b]) {
      assert.deepEqual(lines(w), ["Y", "x", "x!"]);
      showsText(w);
    }
  });

  it("writes typing, a dropped run of text and attribute changes as before", () => {
    const { a } = paragraphs(["One", "Two"]);
    a.select(child(a, 1) + 4);
    a.type("s");
    assert.ok(!moved(a));
    // Drag "Tw" to the start of the first paragraph.
    const tr = a.state.tr.delete(child(a, 1) + 1, child(a, 1) + 3);
    tr.insertText("Tw", 1);
    a.view.dispatch(tr.setMeta("uiEvent", "drop"));
    assert.deepEqual(lines(a), ["TwOne", "os"]);
    assert.ok(!moved(a));
    // Two empty paragraphs become headings: same content, new attributes.
    const empty = paragraphs(["", ""]).a;
    empty.select(1, child(empty, 2) - 1);
    empty.run(setBlockType(nodes.heading!, { level: 1 }));
    assert.ok(!moved(empty));
    assert.deepEqual(empty.doc.state.body.blocks().map(({ attributes }) => attributes), [{ heading: 1 }, { heading: 1 }]);
  });
});

describe("ProseMirror drops within paragraphs", () => {
  /** Drops the selected content at `at`, as prosemirror-view does when a drag moves it within the editor. */
  function drag(w: Writer, selection: Selection, at: number) {
    const slice = selection.content();
    const tr = w.state.tr.setSelection(selection).deleteSelection();
    const pos = tr.mapping.map(at);
    if (slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1) tr.replaceRangeWith(pos, pos, slice.content.firstChild!);
    else tr.replaceRange(pos, pos, slice);
    w.view.dispatch(tr.setMeta("uiEvent", "drop"));
  }

  it("keeps the marks of dragged text, and adds none from where it goes", () => {
    const { a } = paragraphs(["x bold y z"]);
    a.doc.state.body.format(2, 4, "bold", true);
    drag(a, TextSelection.create(a.state.doc, 3, 7), 11);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "x  y z" }, { insert: "bold", attributes: { bold: true } }]);
    showsText(a);
    // Plain text dropped at the end of the bold run, which typing there would join.
    drag(a, TextSelection.create(a.state.doc, 4, 6), 11);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "x  z" }, { insert: "bold", attributes: { bold: true } }, { insert: "y " }]);
    showsText(a);
  });

  it("keeps a dragged image an image, with its marks", () => {
    const net = open();
    const a = net.writer({ mapping: imageMapping });
    a.doc.transact(() => {
      a.doc.state.body.insert(0, "ab cd");
      a.doc.state.body.insertEmbed(1, "image", { src: "a.png" });
      a.doc.state.body.format(0, 3, "bold", true);
    });
    drag(a, NodeSelection.create(a.state.doc, 2), 7);
    assert.deepEqual(a.doc.state.body.toDelta(), [
      { insert: "ab", attributes: { bold: true } }, { insert: " cd" }, { insert: { image: { src: "a.png" } }, attributes: { bold: true } },
    ]);
    showsText(a, imageMapping);
  });

  it("keeps the marks and heading of text dragged across paragraphs", () => {
    const { a } = paragraphs(["ab", "cd", "ef"]);
    a.doc.transact(() => {
      a.doc.state.body.format(1, 3, "italic", true);
      a.doc.state.body.formatBlocks(3, 0, "heading", 1);
    });
    // From "b" in the first paragraph to "c" in the heading, dropped between "e" and "f".
    drag(a, TextSelection.create(a.state.doc, 2, 6), 10);
    assert.deepEqual(a.doc.state.body.toDelta(), [
      { insert: "ad\ne" }, { insert: "b", attributes: { italic: true } }, { insert: "\n" }, { insert: "c", attributes: { italic: true } }, { insert: "f" },
    ]);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{}, {}, { heading: 1 }]);
    showsText(a);
  });
});
