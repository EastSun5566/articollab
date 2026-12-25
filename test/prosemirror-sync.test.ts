import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { baseKeymap, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, NodeSelection } from "prosemirror-state";

import { createClient, createUndoManager, defineDocument, text } from "@articollab/core";
import { setReadOnly } from "@articollab/core/adapter";
import {
  basicMapping, highlightsAt, isComposing, redo, resolveSelection, selectionCursors, setHighlights, setRemoteSelections, textSync, textToDoc,
  undo,
} from "@articollab/prosemirror";
import { editorSchema, end, imageMapping, json, network, Note, ruleMapping } from "./prosemirror-helpers.ts";

const nodes = editorSchema.nodes, marks = editorSchema.marks;
type Writer = ReturnType<ReturnType<typeof network>["writer"]>;
const networks: ReturnType<typeof network>[] = [];
const open = () => { const made = network(); networks.push(made); return made; };
after(() => { for (const each of networks) each.destroy(); });

/** The editor shows exactly the standard shape of the writer's Text. */
function showsText(w: Writer) {
  assert.equal(json(w.state), JSON.stringify(textToDoc(w.doc.state.body, editorSchema).toJSON()));
}
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("ProseMirror sync", () => {
  it("writes typing, marks and paragraph types to the Text, one batch per transaction", () => {
    const { writer } = open();
    const a = writer();
    a.type("Title");
    a.run(setBlockType(nodes.heading!, { level: 1 }));
    a.run(baseKeymap.Enter!);
    a.type("hello world");
    assert.equal(a.outbox.length, 4);
    a.select(8, 13); // "hello"
    a.run(toggleMark(marks.strong!));
    a.select(end(a.state) - 5, end(a.state));
    a.run(toggleMark(marks.link!, { href: "https://example.com" }));
    assert.equal(a.outbox.length, 6);
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: "Title\n" }, { insert: "hello", attributes: { bold: true } }, { insert: " " },
      { insert: "world", attributes: { link: "https://example.com" } },
    ]);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{ heading: 1 }, {}]);
    showsText(a);
  });

  it("writes lists, nesting, quotes and code blocks, and keeps the standard shape", () => {
    const { writer } = open();
    const a = writer();
    a.type("one");
    a.run(wrapInList(nodes.bullet_list!));
    a.run(splitListItem(nodes.list_item!));
    a.type("nested");
    a.run(sinkListItem(nodes.list_item!));
    a.run(splitListItem(nodes.list_item!));
    a.run(liftListItem(nodes.list_item!));
    a.run(liftListItem(nodes.list_item!)); // Out of the list
    a.type("quoted");
    a.run(wrapIn(nodes.blockquote!));
    assert.equal(a.doc.state.body.toString(), "one\nnested\nquoted");
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes),
      [{ list: "bullet" }, { indent: 1, list: "bullet" }, { quote: true }]);
    const types: string[] = [];
    a.state.doc.forEach((node) => { types.push(node.type.name); });
    assert.deepEqual(types, ["bullet_list", "blockquote"]);
    showsText(a);

    const b = writer();
    b.type("let x = 1;");
    b.run(setBlockType(nodes.code_block!));
    b.run(baseKeymap.Enter!); // A new line inside the code block
    b.type("x++");
    assert.equal(b.doc.state.body.toString(), "let x = 1;\nx++");
    assert.deepEqual(b.doc.state.body.blocks().map(({ attributes }) => attributes), [{ code: true }, { code: true }]);
    assert.equal(b.state.doc.childCount, 1, "one code block");
  });

  it("puts a second paragraph in a list item back into the standard shape", () => {
    const { writer } = open();
    const a = writer();
    a.type("item");
    a.run(wrapInList(nodes.bullet_list!));
    // Split the paragraph inside the item, which the standard shape does not have.
    a.run(baseKeymap.Enter!);
    a.type("next");
    assert.equal(a.doc.state.body.toString(), "item\nnext");
    showsText(a);
  });

  it("converges two writers through the server and keeps each one's selection on its text", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.type("first");
    a.run(baseKeymap.Enter!);
    a.type("second");
    sync();
    assert.equal(json(a.state), json(b.state));
    b.select(3); // "fi|rst"
    a.select(1);
    a.type(">> "); // A types before B's caret
    a.run(wrapInList(nodes.ordered_list!));
    b.select(end(b.state));
    b.run(toggleMark(marks.em!));
    b.type("!");
    b.select(3);
    sync();
    assert.equal(json(a.state), json(b.state));
    assert.equal(a.doc.state.body.toString(), ">> first\nsecond!");
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{ list: "ordered" }, {}]);
    // B's caret stays between "fi" and "rst", now further right and inside a list item.
    const caret = b.state.selection.from;
    assert.equal(b.state.doc.textBetween(caret - 5, caret), ">> fi");
  });

  it("converges when one writer indents an item and another types in it, in either order", () => {
    for (const indentFirst of [true, false]) {
      const { writer, sync } = open();
      const a = writer(), b = writer();
      a.type("one");
      a.run(wrapInList(nodes.bullet_list!));
      a.run(splitListItem(nodes.list_item!));
      a.type("two");
      sync();
      a.run(sinkListItem(nodes.list_item!));
      b.select(end(b.state));
      b.type(" more");
      if (indentFirst) { a.send(); b.send(); } else { b.send(); a.send(); }
      a.receive(); b.receive();
      assert.equal(json(a.state), json(b.state), `indentFirst=${indentFirst}`);
      assert.equal(a.doc.state.body.toString(), "one\ntwo more");
      assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{ list: "bullet" }, { indent: 1, list: "bullet" }]);
    }
  });

  it("follows undo, redo and a link the server drops, with undo and redo as commands", () => {
    const { writer, sync } = open();
    const a = writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.type("Title");
    a.run(setBlockType(nodes.heading!, { level: 2 }));
    assert.equal(a.run(undo(history)), true);
    assert.equal(a.state.doc.firstChild?.type.name, "paragraph");
    assert.equal(a.run(redo(history)), true);
    assert.equal(a.state.doc.firstChild?.type.name, "heading");
    assert.equal(a.run(redo(history)), false, "nothing to redo");
    a.select(1, 6);
    a.run(toggleMark(marks.link!, { href: "javascript:alert(1)" }));
    assert.equal(a.state.doc.rangeHasMark(1, 6, marks.link!), true);
    sync();
    assert.equal(a.state.doc.rangeHasMark(1, 6, marks.link!), false);
    showsText(a);
  });

  it("refuses local edits while the writer cannot edit, and leaves the editor as it was", () => {
    let allowed = false;
    const { writer } = open();
    const a = writer({ canEdit: () => allowed });
    a.type("x");
    a.run(setBlockType(nodes.heading!, { level: 1 }));
    assert.equal(a.state.doc.textContent, "");
    assert.equal(a.state.doc.firstChild?.type.name, "paragraph");
    assert.equal(a.outbox.length, 0);
    allowed = true;
    a.type("x");
    assert.equal(a.doc.state.body.toString(), "x");
  });

  it("refuses local edits and undo while the writer may only read, and still shows the Text", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.type("x"); sync();
    setReadOnly(a.doc, true);
    a.type("y");
    a.run(setBlockType(nodes.heading!, { level: 1 }));
    assert.equal(undo(history)(a.state, () => {}), false);
    b.type("b"); sync();
    showsText(a);
    assert.deepEqual([a.outbox.length, a.doc.state.body.toString().split("").toSorted()], [0, ["b", "x"]]);
    setReadOnly(a.doc, false);
    a.type("z");
    assert.ok(a.doc.state.body.toString().includes("z"));
  });

  it("shows the Text when the editor starts from something else, and takes a keymap with undo", () => {
    const doc = createClient(Note, { clientId: "a", onBatch() {} });
    doc.state.body.insert(0, "from the Text");
    doc.state.body.formatBlocks(0, 0, "heading", 2);
    const history = createUndoManager(doc, { captureTimeout: 0 });
    const plugin = textSync(doc, "body", { history });
    const { EditorView } = open();
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ schema: editorSchema, plugins: [plugin, keymap({ "Mod-z": undo(history) })] }),
    });
    assert.equal(json(view.state), JSON.stringify(textToDoc(doc.state.body, editorSchema).toJSON()));
    assert.equal(view.state.doc.firstChild?.type.name, "heading");
    view.dispatch(view.state.tr.insertText("!", 14));
    assert.equal(doc.state.body.toString(), "from the Text!");
    view.destroy();
    // Detached: changes to the Text no longer reach the editor.
    doc.state.body.insert(0, ">");
    assert.equal(view.state.doc.textContent, "from the Text!");
  });

  it("leaves paragraph attributes the mapping does not use as they are", () => {
    const doc = createClient(Note, { clientId: "a", onBatch() {} });
    doc.state.body.insert(0, "one\ntwo");
    doc.state.body.formatBlocks(0, 0, "indent", 2); // Not a list item, so the editor has no place for it.
    const { lists: _lists, ...shape } = basicMapping;
    const { EditorView } = open();
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ schema: editorSchema, plugins: [textSync(doc, "body", { mapping: shape })] }),
    });
    view.dispatch(view.state.tr.insertText("!", 4));
    view.dispatch(view.state.tr.setBlockType(1, 1, editorSchema.nodes.heading!, { level: 1 }));
    assert.equal(doc.state.body.toString(), "one!\ntwo");
    assert.deepEqual(doc.state.body.blocks().map(({ attributes }) => attributes), [{ heading: 1, indent: 2 }, {}]);
    view.destroy();
  });

  it("keeps a code block language this editor cannot show, and splits at a hard break", () => {
    const { writer } = open();
    const a = writer();
    a.doc.state.body.insert(0, "let x;");
    a.doc.state.body.formatBlocks(0, 0, "code", "js");
    assert.equal(a.state.doc.firstChild?.type.name, "code_block");
    a.select(end(a.state));
    a.type(" // ok");
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{ code: "js" }]);
    a.run(setBlockType(nodes.paragraph!));
    a.run((state, dispatch) => { dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break!.create())); return true; });
    a.type("next");
    assert.equal(a.doc.state.body.toString(), "let x; // ok\nnext");
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes }) => attributes), [{}, {}]);
    showsText(a);
  });

  it("refuses an editor that loads another copy of prosemirror-model", async () => {
    // The same package under another URL is another module instance, as a second install would be.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same file as prosemirror-model.
    const copy = await import(import.meta.resolve("prosemirror-model") + "?copy") as typeof import("prosemirror-model");
    const schema = new copy.Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
    const doc = createClient(Note, { clientId: "a", onBatch() {} });
    assert.throws(() => EditorState.create({ schema, plugins: [textSync(doc, "body", { mapping: { paragraph: "paragraph", marks: {} } })] }),
      /another copy of prosemirror-model or prosemirror-state/);
  });

  it("refuses a path that is not a Text", () => {
    const doc = createClient(Note, { clientId: "a", onBatch() {} });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong path on purpose.
    assert.throws(() => textSync(doc, "title" as "body"), /Unknown collection path: title/);
  });
});

describe("ProseMirror sync of embeds", () => {
  const cat = { src: "https://example.com/cat.png", alt: "a cat" };
  /** The editor shows exactly the standard shape of the writer's Text, with images. */
  const showsImages = (w: ReturnType<ReturnType<typeof network>["writer"]>) => {
    assert.equal(json(w.state), JSON.stringify(textToDoc(w.doc.state.body, editorSchema, imageMapping).toJSON()));
  };
  const operations = (w: ReturnType<ReturnType<typeof network>["writer"]>) =>
    w.outbox.flatMap((batch) => batch.operations.map(({ type }) => type));

  it("writes an inserted image as an embed, and a changed one as a new value of the same element", () => {
    const { writer, sync } = open();
    const a = writer({ mapping: imageMapping }), b = writer({ mapping: imageMapping });
    a.type("ab");
    a.select(2);
    a.view.dispatch(a.state.tr.replaceSelectionWith(nodes.image!.create(cat)));
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [{ insert: "a" }, { insert: { image: { alt: "a cat", src: cat.src } } }, { insert: "b" }]);
    showsImages(a);
    sync();
    showsImages(b);
    assert.equal(json(b.state), json(a.state));

    // A new alt text keeps the element: one text/set, and b's caret after the image stays there.
    a.send();
    b.select(3);
    const caret = selectionCursors(b.state)!;
    a.view.dispatch(a.state.tr.setNodeMarkup(2, null, { ...cat, alt: "a black cat" }));
    assert.deepEqual(operations(a), ["text/set"]);
    sync();
    assert.deepEqual(plain(b.doc.state.body.embedAt(1)), { image: { alt: "a black cat", src: cat.src } });
    assert.equal(b.doc.state.body.cursorIndex(caret.from), 2);
    assert.equal(b.state.selection.from, 3);
    showsImages(b);

    // A link over the image, and typing on both sides of it.
    a.select(1, 4);
    a.run(toggleMark(marks.link!, { href: "https://example.com" }));
    a.select(2); a.type("<");
    a.select(4); a.type(">");
    sync();
    assert.deepEqual(plain(b.doc.state.body.toDelta()), [
      { insert: "a<", attributes: { link: "https://example.com" } },
      { insert: { image: { alt: "a black cat", src: cat.src } }, attributes: { link: "https://example.com" } },
      { insert: ">b", attributes: { link: "https://example.com" } },
    ]);
    assert.equal(json(b.state), json(a.state));
  });

  it("shows embeds from elsewhere, and changes of their value, by rebuilding only their node", () => {
    const { writer, sync } = open();
    const a = writer({ mapping: imageMapping });
    a.type("one\ntwo\nthree");
    sync();
    const first = a.state.doc.child(0);
    a.doc.state.body.insertEmbed(9, "image", { src: "https://example.com/1.png" });
    showsImages(a);
    assert.equal(a.state.doc.child(2).child(1).type.name, "image");
    a.doc.state.body.setEmbed(9, { src: "https://example.com/2.png" });
    assert.equal(a.state.doc.child(2).child(1).attrs.src, "https://example.com/2.png");
    showsImages(a);
    // Rebuilt: the paragraph with the image and one neighbor on each side.
    assert.equal(a.state.doc.child(0), first, "a paragraph further away keeps its node");
  });

  it("keeps an embed the editor cannot show while the text around it is edited", () => {
    const { writer, sync } = open();
    const a = writer({ mapping: imageMapping }), plainEditor = writer();
    a.type("ab");
    sync();
    a.doc.state.body.insertEmbed(1, "mention", { user: "kim" });
    a.doc.state.body.insertEmbed(1, "image", cat);
    sync();
    // A mention without a mapping, and an image under basicMapping, show as U+FFFC.
    assert.equal(a.state.doc.textContent, "a\uFFFCb");
    assert.equal(plainEditor.state.doc.textContent, "a\uFFFC\uFFFCb");
    plainEditor.select(5); plainEditor.type("c");
    plainEditor.select(1); plainEditor.type("0");
    a.select(1, 2);
    a.run(toggleMark(marks.strong!));
    sync();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: "0" }, { insert: "a", attributes: { bold: true } }, { insert: { image: cat } }, { insert: { mention: { user: "kim" } } }, { insert: "bc" },
    ]);
    assert.equal(json(plainEditor.state), JSON.stringify(textToDoc(plainEditor.doc.state.body, editorSchema).toJSON()));
    showsImages(a);
    // Deleting the U+FFFC deletes the embed.
    plainEditor.select(3, 4);
    plainEditor.run(baseKeymap.Backspace!);
    sync();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: "0" }, { insert: "a", attributes: { bold: true } }, { insert: { mention: { user: "kim" } } }, { insert: "bc" },
    ]);
  });

  it("shows an image from a code line as its node once the line is not code", () => {
    const { writer } = open();
    const a = writer({ mapping: imageMapping });
    a.type("ab");
    a.doc.state.body.insertEmbed(1, "image", cat);
    a.doc.state.body.formatBlocks(0, 0, "code", true);
    assert.equal(a.state.doc.textContent, "a\uFFFCb");
    showsImages(a);
    a.run(setBlockType(nodes.paragraph!));
    assert.equal(a.state.doc.firstChild?.child(1).type.name, "image");
    assert.deepEqual(plain(a.doc.state.body.embedAt(1)), { image: cat });
    showsImages(a);
  });

  it("composes next to an image, and brings a deleted image back with undo", () => {
    const { writer, sync } = open();
    let history: ReturnType<typeof createUndoManager> | undefined;
    const a = writer((doc) => ({ mapping: imageMapping, history: history = createUndoManager(doc, { captureTimeout: 0 }) }));
    const b = writer({ mapping: imageMapping });
    a.type("ab");
    a.select(2);
    a.view.dispatch(a.state.tr.replaceSelectionWith(nodes.image!.create(cat)));
    sync();
    // Composing right after the image while another writer types.
    a.select(3);
    a.compose(["ㄏ", "好"]);
    b.select(1); b.type("x");
    sync();
    a.finish();
    assert.equal(a.doc.state.body.toString(), "xa\uFFFC好b");
    showsImages(a);
    // Deleting the image, then undoing it: its value comes back.
    a.select(3, 4);
    a.run(baseKeymap.Backspace!);
    assert.equal(a.doc.state.body.toString(), "xa好b");
    assert.equal(a.run(undo(history!)), true);
    assert.deepEqual(plain(a.doc.state.body.embedAt(2)), { image: { alt: "a cat", src: cat.src } });
    showsImages(a);
    sync();
    assert.equal(json(b.state), json(a.state));
  });
});

describe("ProseMirror sync of block embeds", () => {
  const showsRules = (w: ReturnType<ReturnType<typeof network>["writer"]>) => {
    assert.equal(json(w.state), JSON.stringify(textToDoc(w.doc.state.body, editorSchema, ruleMapping).toJSON()));
  };
  const names = (w: ReturnType<ReturnType<typeof network>["writer"]>) => w.state.doc.content.content.map((node) => node.type.name);
  const insertRule = (w: ReturnType<ReturnType<typeof network>["writer"]>) => {
    w.view.dispatch(w.state.tr.replaceSelectionWith(nodes.horizontal_rule!.create()));
  };

  it("writes a rule inserted in a paragraph as a line of its own, and deletes it and brings it back", () => {
    const { writer, sync } = open();
    let history: ReturnType<typeof createUndoManager> | undefined;
    const a = writer((doc) => ({ mapping: ruleMapping, history: history = createUndoManager(doc, { captureTimeout: 0 }) }));
    const b = writer({ mapping: ruleMapping });
    a.type("ab");
    a.select(2);
    insertRule(a);
    assert.deepEqual(names(a), ["paragraph", "horizontal_rule", "paragraph"]);
    assert.equal(a.doc.state.body.toString(), "a\n\uFFFC\nb");
    assert.deepEqual(plain(a.doc.state.body.embedAt(2)), { rule: {} });
    showsRules(a);
    sync();
    assert.equal(json(b.state), json(a.state));

    // Deleting the selected rule joins nothing: its line goes, with one line break.
    a.view.dispatch(a.state.tr.setSelection(NodeSelection.create(a.state.doc, 3)));
    a.run(baseKeymap.Backspace!);
    assert.equal(a.doc.state.body.toString(), "a\nb");
    assert.equal(a.run(undo(history!)), true);
    assert.equal(a.doc.state.body.toString(), "a\n\uFFFC\nb");
    assert.deepEqual(names(a), ["paragraph", "horizontal_rule", "paragraph"]);
    sync();
    assert.equal(json(b.state), json(a.state));

    // Typing over the selected rule replaces it.
    a.view.dispatch(a.state.tr.setSelection(NodeSelection.create(a.state.doc, 3)));
    a.type("x");
    assert.equal(a.doc.state.body.toString(), "a\nx\nb");
    showsRules(a);
  });

  it("shows a rule from elsewhere, and one with text beside it as U+FFFC until the text goes", () => {
    const { writer, sync } = open();
    const a = writer({ mapping: ruleMapping }), b = writer({ mapping: ruleMapping });
    a.type("one\ntwo\nthree"); sync();
    // Another writer adds a rule through the Text: a line break and the embed.
    b.doc.transact(() => { b.doc.state.body.insert(4, "\n"); b.doc.state.body.insertEmbed(4, "rule", {}); });
    sync();
    assert.deepEqual(names(a), ["paragraph", "horizontal_rule", "paragraph", "paragraph"]);
    showsRules(a);
    // Text typed into the rule's line, as a writer can at the same moment: one paragraph, the rule U+FFFC.
    b.doc.state.body.insert(5, "x");
    sync();
    assert.deepEqual(names(a), ["paragraph", "paragraph", "paragraph", "paragraph"]);
    assert.equal(a.state.doc.child(1).textContent, "\uFFFCx");
    showsRules(a);
    // Deleting the extra text shows the rule again.
    a.select(7, 8);
    a.run(baseKeymap.Backspace!);
    assert.deepEqual(names(a), ["paragraph", "horizontal_rule", "paragraph", "paragraph"]);
    showsRules(a);
    sync();
    assert.equal(json(b.state), json(a.state));
  });

  it("composes before and after a rule", () => {
    const { writer, sync } = open();
    const a = writer({ mapping: ruleMapping }), b = writer({ mapping: ruleMapping });
    a.type("ab");
    a.select(2);
    insertRule(a);
    sync();
    // At the start of the paragraph after the rule, while the other writer types.
    a.select(5);
    a.compose(["ㄏ", "好"]);
    b.select(2); b.type("!");
    sync();
    a.finish();
    assert.equal(a.doc.state.body.toString(), "a!\n\uFFFC\n好b");
    // At the end of the paragraph before it.
    a.select(3);
    a.compose(["ㄋ", "你"]);
    a.finish();
    assert.equal(a.doc.state.body.toString(), "a!你\n\uFFFC\n好b");
    showsRules(a);
    sync();
    assert.equal(json(b.state), json(a.state));
  });
});

describe("ProseMirror sync of large documents", () => {
  it("writes a long plain paragraph insertion without rereading the Text", (t) => {
    const { writer, sync } = open();
    let history: ReturnType<typeof createUndoManager> | undefined;
    const a = writer((doc) => ({ history: history = createUndoManager(doc, { captureTimeout: 0 }) }));
    const b = writer();
    const body = a.doc.state.body;
    const initial = "x".repeat(25_000) + "😀中" + "x".repeat(24_998);
    body.insert(0, initial);
    sync();
    assert.ok(history);

    for (const [index, position, value] of [[23_000, 23_001, "x"], [25_002, 25_004, "好🚀"]] as const) {
      const before = body.cursorAt(index).anchor;
      a.select(position);
      const delta = t.mock.method(body, "toDelta");
      const blocks = t.mock.method(body, "blocks");
      try {
        a.type(value);
        assert.equal(delta.mock.callCount(), 0);
        assert.equal(blocks.mock.callCount(), 0);
      } finally {
        blocks.mock.restore();
        delta.mock.restore();
      }
      assert.equal(a.outbox.length, 1);
      assert.deepEqual(a.outbox[0]!.operations.map((op) => op.type), ["text/insert"]);
      const operation = a.outbox[0]!.operations[0]!;
      assert.ok(operation.type === "text/insert");
      assert.deepEqual(operation.before, before);
      assert.equal(operation.value, value);
      const cursor = selectionCursors(a.state);
      assert.ok(cursor);
      assert.equal(a.state.selection.from, position + value.length);
      assert.equal(body.cursorIndex(cursor.from), index + (value === "x" ? 1 : 2));
      showsText(a);
      sync();
      assert.equal(json(a.state), json(b.state));
      assert.equal(b.outbox.length, 0);
      assert.deepEqual(selectionCursors(a.state), cursor);
    }

    assert.equal(a.run(undo(history)), true);
    sync();
    assert.equal(body.toString(), "x" + initial);
    assert.equal(json(a.state), json(b.state));
    assert.equal(a.run(redo(history)), true);
    sync();
    assert.match(body.toString(), /😀好🚀中/);
    assert.equal(json(a.state), json(b.state));
    showsText(b);
  });

  it("inserts against pending text and still refuses edits when the writer cannot edit", (t) => {
    const { writer, sync } = open();
    let allowed = true;
    const a = writer({ canEdit: () => allowed }), b = writer();
    const body = a.doc.state.body;
    body.insert(0, "ABC");
    sync();
    a.select(2);
    a.type("x");
    a.select(3);
    allowed = false;
    a.type("y");
    assert.equal(a.state.doc.textContent, "AxBC");
    assert.equal(a.outbox.length, 1);

    allowed = true;
    const delta = t.mock.method(body, "toDelta");
    const blocks = t.mock.method(body, "blocks");
    try {
      a.type("y");
      assert.equal(delta.mock.callCount(), 0);
      assert.equal(blocks.mock.callCount(), 0);
    } finally {
      blocks.mock.restore();
      delta.mock.restore();
    }
    assert.deepEqual(a.outbox[1]!.operations.map((op) => op.type), ["text/insert"]);
    assert.equal(a.doc.checkpoint().pendingBatches.length, 2);
    assert.equal(body.toString(), "AxyBC");
    sync();
    assert.equal(json(a.state), json(b.state));
  });

  it("clears a mark inherited from a deleted element without reading the rest of the paragraph", (t) => {
    const schema = defineDocument({ body: text({ marks: { bold: { expand: "both" } }, blocks: {} }) });
    const batches: string[][] = [];
    const doc = createClient(schema, { clientId: "a", onBatch: (batch) => batches.push(batch.operations.map((op) => op.type)) });
    const body = doc.state.body;
    body.insert(0, "AXB");
    body.format(1, 1, "bold", true);
    body.delete(1);
    const { EditorView } = open();
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ schema: editorSchema, plugins: [textSync(doc, "body")] }),
    });
    try {
      const attributes = t.mock.method(body, "attributesAt");
      const delta = t.mock.method(body, "toDelta");
      const blocks = t.mock.method(body, "blocks");
      try {
        view.dispatch(view.state.tr.insertText("y", 2));
        assert.equal(delta.mock.callCount(), 0);
        assert.equal(blocks.mock.callCount(), 0);
        assert.deepEqual(attributes.mock.calls.map(({ arguments: args }) => args), [[1]]);
      } finally {
        blocks.mock.restore();
        delta.mock.restore();
        attributes.mock.restore();
      }
      assert.deepEqual(batches.at(-1), ["text/insert", "text/mark"]);
      assert.deepEqual(body.toDelta(), [{ insert: "AyB" }]);
      assert.equal(json(view.state), JSON.stringify(textToDoc(body, editorSchema).toJSON()));
    } finally {
      view.destroy();
    }
  });

  it("keeps the local paragraph update for hidden block attributes and non-plain edits", (t) => {
    const cases = [
      { initial: "abc", seedBlock: true, edit: (a: Writer) => a.type("X") },
      { initial: "abc", edit: (a: Writer) => a.run(toggleMark(marks.strong!)) && a.type("X") },
      { initial: "abc", edit: (a: Writer) => a.view.dispatch(a.state.tr.insertText("X", 1)) },
      { initial: "abc", edit: (a: Writer) => a.view.dispatch(a.state.tr.insertText("X", 2, 3)) },
      { initial: "abc", edit: (a: Writer) => a.type("\nX") },
      { initial: "abc", edit: (a: Writer) => a.type("\ud83d") },
      { initial: "abc\ndef", edit: (a: Writer) => a.view.dispatch(a.state.tr.insertText("X", 2, 6)) },
    ];
    for (const { initial, seedBlock, edit } of cases) {
      const { writer, sync } = open();
      const a = writer(), b = writer();
      const body = a.doc.state.body;
      body.insert(0, initial);
      if (seedBlock) body.formatBlocks(0, 0, "indent", 2);
      sync();
      assert.equal(a.state.doc.firstChild?.type.name, "paragraph");
      a.select(2);
      const blocks = t.mock.method(body, "blocks");
      try {
        edit(a);
        assert.ok(blocks.mock.callCount() > 0);
      } finally {
        blocks.mock.restore();
      }
      assert.equal(a.outbox.length, 1);
      if (seedBlock) {
        assert.deepEqual(a.outbox[0]!.operations.map((op) => op.type), ["text/insert", "text/block"]);
        assert.deepEqual(body.blockAt(0), {});
      }
      sync();
      assert.equal(json(a.state), json(b.state));
      showsText(a);
    }
  });

  it("applies a remote insertion into a long plain paragraph without rereading the Text", (t) => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "x".repeat(25_000) + "中😀" + "x".repeat(24_998));
    sync();
    b.select(end(b.state));
    const originalSelection = selectionCursors(b.state);
    let expectedPosition = b.state.selection.from;

    for (const [index, value] of [[25_001, "好"], [25_003, "🚀"]] as const) {
      b.view.dispatch(b.state.tr.setStoredMarks([marks.strong!.create()]));
      a.doc.state.body.insert(index, value);
      a.send();

      const delta = t.mock.method(b.doc.state.body, "toDelta");
      const blocks = t.mock.method(b.doc.state.body, "blocks");
      const dispatch = t.mock.method(b.view, "dispatch");
      try {
        b.receive();
        assert.equal(delta.mock.callCount(), 0);
        assert.equal(blocks.mock.callCount(), 0);
        assert.equal(dispatch.mock.callCount(), 1);
        const [transaction] = dispatch.mock.calls[0]!.arguments;
        const addToHistory: unknown = transaction.getMeta("addToHistory");
        assert.equal(addToHistory, false);
        assert.equal(transaction.steps.length, 1);
      } finally {
        dispatch.mock.restore();
        blocks.mock.restore();
        delta.mock.restore();
      }

      a.receive();
      expectedPosition += value.length;
      assert.equal(b.state.selection.from, expectedPosition);
      assert.deepEqual(selectionCursors(b.state), originalSelection);
      assert.equal(b.state.doc.firstChild!.firstChild!.marks.length, 0);
      assert.equal(b.outbox.length, 0);
      showsText(b);
    }
    assert.match(b.state.doc.textContent, /中好😀🚀/);
  });

  it("applies a remote plain insertion against the peer's optimistic text", (t) => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "abcdef");
    sync();
    b.select(4);
    b.type("X");
    a.doc.state.body.insert(1, "Y");
    a.send();

    const delta = t.mock.method(b.doc.state.body, "toDelta");
    const blocks = t.mock.method(b.doc.state.body, "blocks");
    try {
      b.receive();
      assert.equal(delta.mock.callCount(), 0);
      assert.equal(blocks.mock.callCount(), 0);
    } finally {
      blocks.mock.restore();
      delta.mock.restore();
    }
    assert.equal(b.outbox.length, 1);
    assert.equal(b.doc.checkpoint().pendingBatches.length, 1);
    assert.equal(b.state.doc.textContent, "aYbcXdef");
    showsText(b);
    sync();
    assert.equal(json(a.state), json(b.state));
  });

  it("still rebuilds touched paragraphs for boundaries, formatting, embeds and cross-paragraph edits", (t) => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    const body = a.doc.state.body;
    body.insert(0, "alpha\nomega");
    sync();
    const edits = [
      () => { body.insert(6, "!"); },
      () => { body.insert(2, "\n"); },
      () => { a.doc.transact(() => { body.insert(1, "m"); body.format(1, 1, "bold", true); }); },
      () => { body.insertEmbed(4, "image", { src: "https://example.com/image.png" }); },
      () => { a.doc.transact(() => { body.delete(1, 5); body.insert(1, "z"); }); },
    ];
    for (const edit of edits) {
      edit();
      a.send();
      const blocks = t.mock.method(b.doc.state.body, "blocks");
      try {
        b.receive();
        assert.ok(blocks.mock.callCount() > 0);
      } finally {
        blocks.mock.restore();
      }
      a.receive();
      assert.equal(b.outbox.length, 0);
      showsText(b);
    }
  });

  it("uses the canonical rebuild for isolated surrogates and joined surrogate elements", (t) => {
    for (const split of [false, true]) {
      const { writer, sync } = open();
      const a = writer(), b = writer();
      const body = a.doc.state.body;
      if (split) {
        body.insert(0, "A\ud83d");
        body.insert(2, "\ude00Z");
      } else body.insert(0, "A😀Z");
      sync();
      body.insert(split ? 3 : 2, split ? "y" : "\ud83d");
      a.send();
      const blocks = t.mock.method(b.doc.state.body, "blocks");
      try {
        b.receive();
        assert.ok(blocks.mock.callCount() > 0);
      } finally {
        blocks.mock.restore();
      }
      a.receive();
      assert.equal(b.outbox.length, 0);
      showsText(b);
    }
  });

  it("reads only the changed part of the Text, for a local keystroke and a remote one", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    const paragraph = "lorem ipsum dolor sit amet ".repeat(4);
    a.doc.state.body.insert(0, Array.from({ length: 500 }, () => paragraph).join("\n"));
    a.doc.state.body.formatBlocks(0, 0, "heading", 1);
    sync();
    assert.ok(b.doc.state.body.length > 50_000);
    assert.equal(json(a.state), json(b.state));
    const reads: [string, number | undefined, number | undefined][] = [];
    for (const body of [a.doc.state.body, b.doc.state.body]) {
      const toDelta = body.toDelta.bind(body), blocks = body.blocks.bind(body);
      Object.assign(body, {
        toDelta(index?: number, count?: number) { reads.push(["toDelta", index, count]); return toDelta(index, count); },
        blocks(index?: number, count?: number) { reads.push(["blocks", index, count]); return blocks(index, count); },
      });
    }
    a.select(25_000);
    a.type("X");
    a.run(toggleMark(marks.strong!));
    a.type("Y");
    sync();
    assert.ok(reads.length > 0);
    for (const [name, index, count] of reads) {
      assert.ok(index !== undefined && count !== undefined && count < 1_000, `${name}(${index}, ${count})`);
    }
    assert.equal(json(a.state), json(b.state));
    showsText(b);
  });
});

describe("ProseMirror sync of input method compositions", () => {
  it("keeps candidates in the editor and writes the confirmed text as one batch", () => {
    const { writer } = open();
    const a = writer();
    a.type("AB");
    a.select(2);
    const batches = a.outbox.length;
    a.compose(["ㄏ", "ㄏㄠ", "ㄏㄠˇ"]);
    assert.equal(isComposing(a.view), true);
    assert.equal(selectionCursors(a.state), undefined, "no selection to share while composing");
    assert.equal(a.state.doc.textContent, "AㄏㄠˇB");
    assert.equal(a.doc.state.body.toString(), "AB");
    a.compose(["好"]);
    assert.equal(a.outbox.length, batches);
    a.finish();
    a.finish();
    assert.equal(a.doc.state.body.toString(), "A好B");
    assert.equal(a.outbox.length, batches + 1);
    showsText(a);
    assert.equal(a.doc.state.body.cursorIndex(selectionCursors(a.state)!.from), 2);
  });

  it("merges changes from elsewhere that arrived during the composition, and shows them after it", () => {
    const unsent: string[] = [];
    const { writer, sync } = open();
    const a = writer({ onUnsentComposition(value) { unsent.push(value); } }), b = writer();
    a.type("ABC\nnext"); sync();
    a.select(2, 3); // Replaces "B".
    a.compose(["ㄏ", "ㄏㄠ"]);
    b.doc.state.body.insert(0, "X"); // Before the paragraph's text.
    b.doc.state.body.delete(2, 1); // The "B" the composition replaces.
    b.doc.state.body.insert(b.doc.state.body.length - 5, "Y"); // After "C".
    b.doc.state.body.insert(b.doc.state.body.length, "!"); // Another paragraph.
    sync();
    assert.equal(a.state.doc.textContent, "AㄏㄠCnext", "the composing editor waits");
    a.compose(["好"]);
    const batches = a.outbox.length;
    a.finish();
    assert.deepEqual(unsent, []);
    assert.equal(a.doc.state.body.toString(), "XA好CY\nnext!");
    assert.equal(a.outbox.length, batches + 1);
    showsText(a);
    assert.equal(a.doc.state.body.cursorIndex(selectionCursors(a.state)!.from), 3);
    sync();
    assert.equal(json(b.state), json(a.state));
  });

  it("writes a composition in an empty first paragraph there, after a paragraph moved to the top meanwhile", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "\nBbb\nCcc");
    sync();
    a.select(1);
    a.compose(["ㄏ", "好"]);
    b.doc.state.body.moveBlocks(2, 1, 0);
    sync();
    a.finish();
    assert.equal(a.doc.state.body.toString(), "Ccc\n好\nBbb");
    showsText(a);
    sync();
    assert.equal(json(b.state), json(a.state));
  });

  it("writes a composition in an empty last paragraph there, after a paragraph added after it meanwhile", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "Aaa\n");
    sync();
    a.select(end(a.state));
    a.compose(["ㄏ", "好"]);
    b.doc.state.body.insert(4, "\nZzz");
    sync();
    a.finish();
    assert.equal(a.doc.state.body.toString(), "Aaa\n好\nZzz");
    showsText(a);
    sync();
    assert.equal(json(b.state), json(a.state));
  });

  it("writes a composition where it was typed, before text equal to it", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.type("好好");
    a.select(1, 2);
    a.run(toggleMark(marks.strong!));
    sync();
    // 好 typed before the bold 好, while another writer types elsewhere.
    a.select(1);
    a.compose(["ㄏ", "好"]);
    b.select(end(b.state)); b.type("!");
    sync();
    a.finish();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [{ insert: "好好", attributes: { bold: true } }, { insert: "好!" }]);
    assert.equal(a.doc.state.body.cursorIndex(selectionCursors(a.state)!.from), 1);
  });

  it("gives typed-over marks to the confirmed text, with or without changes from elsewhere", () => {
    for (const incoming of [false, true]) {
      const { writer, sync } = open();
      const a = writer(), b = writer();
      a.type("AB"); sync();
      a.run(toggleMark(marks.strong!)); // Stored for the next text.
      a.compose(["ㄏ", "好"]);
      if (incoming) { b.doc.state.body.insert(0, "Z"); sync(); }
      a.finish();
      assert.deepEqual(plain(a.doc.state.body.toDelta()),
        [{ insert: incoming ? "ZAB" : "AB" }, { insert: "好", attributes: { bold: true } }]);
      showsText(a);
    }
  });

  it("writes nothing for a cancelled composition, or one the writer can no longer send", () => {
    let allowed = true;
    const unsent: string[] = [];
    const { writer, sync } = open();
    const a = writer({ canEdit: () => allowed, onUnsentComposition(value) { unsent.push(value); } }), b = writer();
    a.type("AB"); sync();
    const batches = a.outbox.length;
    a.compose(["ㄏ", "ㄏㄠ"]);
    b.doc.state.body.insert(2, "X"); sync();
    a.finish(true);
    assert.equal(a.doc.state.body.toString(), "ABX");
    showsText(a);
    assert.deepEqual(unsent, []);

    a.select(2);
    a.compose(["ㄏ", "好"]);
    allowed = false;
    a.finish();
    assert.equal(a.doc.state.body.toString(), "ABX");
    showsText(a);
    assert.deepEqual(unsent, ["好"]);
    assert.equal(a.outbox.length, batches);
  });

  it("makes the confirmed text its own undo step, and refuses undo while composing", () => {
    const { writer } = open();
    let history: ReturnType<typeof createUndoManager> | undefined;
    const a = writer((doc) => ({ history: history = createUndoManager(doc, { captureTimeout: 60_000 }) }));
    if (history === undefined) throw new Error("No undo manager");
    a.type("A"); a.type("B");
    a.compose(["ㄏ"]);
    assert.equal(a.run(undo(history)), false);
    a.compose(["好"]);
    a.finish();
    a.type("C");
    assert.equal(a.doc.state.body.toString(), "AB好C");
    history.undo();
    assert.equal(a.doc.state.body.toString(), "AB好");
    history.undo();
    assert.equal(a.doc.state.body.toString(), "AB");
    showsText(a);
  });

  it("follows the browser's composition events", async () => {
    const { writer } = open();
    const a = writer();
    a.type("AB");
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionstart"));
    assert.equal(a.binding.composing, true);
    a.view.dispatch(a.state.tr.insertText("好"));
    assert.equal(a.doc.state.body.toString(), "AB");
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionend"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(a.binding.composing, false);
    assert.equal(a.doc.state.body.toString(), "AB好");
  });
});

describe("ProseMirror remote selections", () => {
  it("draws other writers' selections where their text is, and moves them with changes", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.type("hello world"); sync();
    b.select(7, 12); // "world"
    const shared = selectionCursors(b.state)!;
    assert.deepEqual(resolveSelection(a.state, shared), { from: 7, to: 12 });
    assert.deepEqual(setRemoteSelections(a.view, [{ label: "B", selection: shared }]), [{ label: "B", resolved: true }]);
    const drawn = () => a.remote.getState(a.state)!.decorations.find().map(({ from, to }) => [from, to]);
    assert.deepEqual(drawn(), [[7, 12], [12, 12]]);
    assert.equal(a.view.dom.querySelector(".articollab-caret")?.getAttribute("data-label"), "B");
    a.select(1);
    a.type(">> "); // A local edit before it maps it.
    assert.deepEqual(drawn(), [[10, 15], [15, 15]]);
    b.select(1);
    b.type("¡"); sync(); // A change from elsewhere places it from its cursors.
    assert.deepEqual(drawn(), [[11, 16], [16, 16]]);
    // A selection in text this writer has not received yet.
    b.select(end(b.state));
    b.type(" again");
    b.select(end(b.state) - 5, end(b.state));
    assert.deepEqual(setRemoteSelections(a.view, [{ label: "B", selection: selectionCursors(b.state)! }]), [{ label: "B", resolved: false }]);
    assert.deepEqual(drawn(), []);
  });
  it("draws none while this writer composes, even at another writer's caret, and draws them again after", async () => {
    const { writer, sync } = open();
    const a = writer(), b = writer(), c = writer();
    a.type("hello world"); sync();
    b.select(7); // Where A composes: a caret right there makes Chrome keep the first candidate.
    c.select(7, 12);
    const others = () => [{ label: "B", selection: selectionCursors(b.state)! }, { label: "C", selection: selectionCursors(c.state)! }];
    setRemoteSelections(a.view, others());
    const drawn = () => a.remote.getState(a.state)!.decorations.find().map(({ from, to }) => [from, to]);
    assert.deepEqual(drawn(), [[7, 7], [7, 12], [12, 12]]);
    a.select(7);
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionstart"));
    assert.deepEqual(drawn(), []);
    assert.equal(a.view.dom.querySelector(".articollab-caret, .articollab-selection"), null);
    a.view.dispatch(a.state.tr.insertText("ㄏ"));
    // Selections that arrive meanwhile wait too.
    assert.deepEqual(setRemoteSelections(a.view, others()), [{ label: "B", resolved: false }, { label: "C", resolved: false }]);
    assert.deepEqual(drawn(), []);
    a.view.dispatch(a.state.tr.insertText("好", 7, 8));
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionend"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(a.doc.state.body.toString(), "hello 好world");
    // B's caret binds to the space before it, so it stays before the composed text.
    assert.deepEqual(drawn(), [[7, 7], [8, 13], [13, 13]]);
    assert.equal(a.view.dom.querySelectorAll(".articollab-caret").length, 2);
  });
});

describe("ProseMirror highlights", () => {
  it("marks ranges where their text is, follows edits, and drops a range whose text is deleted", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.type("hello brave world"); sync();
    const brave = a.doc.state.body.rangeAt(6, 5), world = a.doc.state.body.rangeAt(12, 5);
    assert.deepEqual(setHighlights(a.view, [{ id: "t1", range: brave }, { id: "t2", range: world, class: "active" }]),
      [{ id: "t1", resolved: true }, { id: "t2", resolved: true }]);
    const drawn = () => a.marked.getState(a.state)!.decorations.find().map(({ from, to }) => [from, to]);
    assert.deepEqual(drawn(), [[7, 12], [13, 18]]);
    const elements = [...a.view.dom.querySelectorAll(".articollab-highlight")];
    assert.deepEqual(elements.map((element) => [element.getAttribute("data-highlight-id"), element.className, element.textContent]),
      [["t1", "articollab-highlight", "brave"], ["t2", "articollab-highlight active", "world"]]);
    a.select(1);
    a.type(">> "); // Local edits map it.
    assert.deepEqual(drawn(), [[10, 15], [16, 21]]);
    b.select(13);
    b.type("new "); sync(); // Text typed at the start of "world" stays outside.
    assert.deepEqual(drawn(), [[10, 15], [20, 25]]);
    b.select(b.state.doc.content.size - 1 - 6, b.state.doc.content.size - 1); // "world"... and the space before it
    b.view.dispatch(b.state.tr.deleteSelection()); sync();
    assert.equal(a.doc.state.body.toString(), ">> hello brave new");
    assert.deepEqual(drawn(), [[10, 15]], "a range whose text is gone is not drawn");
    assert.deepEqual(a.doc.state.body.rangeIndex(world), { index: 18, count: 0 });
  });

  it("reports the highlights at the selection, and ranges this writer has not received", () => {
    const { writer, sync } = open();
    const a = writer(), b = writer();
    a.type("one two three"); sync();
    const body = a.doc.state.body;
    setHighlights(a.view, [{ id: "outer", range: body.rangeAt(0, 7) }, { id: "inner", range: body.rangeAt(4, 3) }]);
    a.select(5);
    assert.deepEqual(highlightsAt(a.state), ["outer", "inner"]);
    a.select(8); // Right after "two": outside both.
    assert.deepEqual(highlightsAt(a.state), []);
    a.select(1);
    assert.deepEqual(highlightsAt(a.state), ["outer"]);
    a.select(7, 10); // Overlaps the end of both.
    assert.deepEqual(highlightsAt(a.state), ["outer", "inner"]);
    b.select(b.state.doc.content.size - 1);
    b.type(" four");
    const unseen = b.doc.state.body.rangeAt(14, 4);
    assert.deepEqual(setHighlights(a.view, [{ id: "four", range: unseen }]), [{ id: "four", resolved: false }]);
    sync();
    assert.deepEqual(a.marked.getState(a.state)!.decorations.find().map(({ from, to }) => [from, to]), [[15, 19]], "drawn once it arrives");
  });

  it("draws none while this writer composes, and draws them again after", async () => {
    const { writer, sync } = open();
    const a = writer();
    a.type("hello world"); sync();
    setHighlights(a.view, [{ id: "t", range: a.doc.state.body.rangeAt(6, 5) }]);
    const drawn = () => a.marked.getState(a.state)!.decorations.find().map(({ from, to }) => [from, to]);
    assert.deepEqual(drawn(), [[7, 12]]);
    a.select(9);
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionstart"));
    assert.deepEqual(drawn(), []);
    a.view.dispatch(a.state.tr.insertText("好"));
    a.view.dom.dispatchEvent(new window.CompositionEvent("compositionend"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(a.doc.state.body.toString(), "hello wo好rld");
    assert.deepEqual(drawn(), [[7, 13]], "text composed inside joins it");
  });
});
