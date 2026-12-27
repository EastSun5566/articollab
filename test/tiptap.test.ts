import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Window } from "happy-dom";

import {
  createClient, createServer, createUndoManager, type ClientBatch, type ClientDocument, type DocumentOperation, type UndoManager,
} from "@articollab/core";
import { setReadOnly } from "@articollab/core/adapter";
import { defineTables } from "@articollab/core/tables";

// A DOM for Tiptap's editor view, which reads it when it is first imported.
const window = new Window();
Object.assign(globalThis, { window, document: window.document, KeyboardEvent: window.KeyboardEvent });
const { Editor } = await import("@tiptap/core");
const { StarterKit } = await import("@tiptap/starter-kit");
const { Image } = await import("@tiptap/extension-image");
const { Mention } = await import("@tiptap/extension-mention");
const { TaskItem, TaskList } = await import("@tiptap/extension-list");
const { TableKit } = await import("@tiptap/extension-table");
const { CellSelection } = await import("@tiptap/pm/tables");
const {
  ArticollabText, highlightsAt, selectionCursors, setHighlights, setRemoteSelections, starterKitMapping, taskListMapping, textToDoc,
} = await import("@articollab/tiptap");
const { TextShape } = await import("../packages/prosemirror/dist/mapping.js");

/** A note whose Text also has StarterKit's strike and underline marks. */
const { defineDocument, text } = await import("@articollab/core");
const TiptapNote = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, strike: { expand: "after" }, underline: { expand: "after" },
      code: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {}, checked: {} },
    embeds: { image: {}, mention: {}, rule: {} },
  }),
});
type Batch = ClientBatch<DocumentOperation<typeof TiptapNote.definition>>;

const editors: { destroy(): void }[] = [];
after(() => { for (const editor of editors) editor.destroy(); });
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const kit = StarterKit.configure({ undoRedo: false, trailingNode: false });

/** A server, and writers with Tiptap editors whose batches move only when `sync()` runs. */
function network() {
  const server = createServer(TiptapNote, {
    // The server keeps only http: and https: links.
    resolve: ({ batch }) => batch.operations.filter((operation) => operation.type !== "text/mark" || operation.key !== "link" ||
      operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value))),
  });
  const writers: { send(): void; receive(): void }[] = [];
  function writer() {
    const outbox: Batch[] = [];
    const doc = createClient(TiptapNote, { clientId: server.openClient(), onBatch: (batch) => outbox.push(batch) });
    const history: UndoManager = createUndoManager(doc, { captureTimeout: 0 });
    const editor = new Editor({ extensions: [kit, ArticollabText.configure({ document: doc, path: "body", history })] });
    editors.push(editor);
    let seen = 0;
    const entry = {
      doc, editor, history, outbox,
      send() { for (const batch of outbox.splice(0)) server.receive(batch); },
      receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } },
    };
    writers.push(entry);
    return entry;
  }
  const sync = () => { for (const each of writers) each.send(); for (const each of writers) each.receive(); };
  return { writer, sync };
}

/** Presses a key in an editor, as the browser would. */
function press(editor: InstanceType<typeof Editor>, key: string) {
  const usesCommand = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's KeyboardEvent.
  editor.view.dom.dispatchEvent(new window.KeyboardEvent("keydown", { key, ctrlKey: !usesCommand, metaKey: usesCommand, bubbles: true }) as unknown as KeyboardEvent);
}
const json = (editor: InstanceType<typeof Editor>) => JSON.stringify(editor.getJSON());
const blocks = (doc: { state: { body: { blocks(): readonly { attributes: object }[] } } }) => doc.state.body.blocks().map(({ attributes }) => attributes);

describe("Tiptap", () => {
  it("writes StarterKit's marks and blocks to the Text, and shows the Text's standard shape", () => {
    const { writer } = network();
    const a = writer();
    a.editor.commands.insertContent("Title");
    a.editor.commands.toggleHeading({ level: 2 });
    a.editor.commands.enter();
    a.editor.commands.insertContent("strike under bold link");
    a.editor.commands.setTextSelection({ from: 8, to: 14 });
    a.editor.commands.toggleStrike();
    a.editor.commands.setTextSelection({ from: 15, to: 20 });
    a.editor.commands.toggleUnderline();
    a.editor.commands.setTextSelection({ from: 21, to: 25 });
    a.editor.commands.toggleBold();
    a.editor.commands.setTextSelection({ from: 26, to: 30 });
    a.editor.commands.setLink({ href: "https://example.com" });
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: "Title\n" }, { insert: "strike", attributes: { strike: true } }, { insert: " " },
      { insert: "under", attributes: { underline: true } }, { insert: " " }, { insert: "bold", attributes: { bold: true } },
      { insert: " " }, { insert: "link", attributes: { link: "https://example.com" } },
    ]);
    assert.deepEqual(blocks(a.doc), [{ heading: 2 }, {}]);
    // Lists, nesting, a hard break and a code block with a language.
    a.editor.commands.setTextSelection(a.editor.state.doc.content.size);
    a.editor.commands.enter();
    a.editor.commands.insertContent("one");
    a.editor.commands.toggleBulletList();
    a.editor.commands.splitListItem("listItem");
    a.editor.commands.insertContent("two");
    a.editor.commands.sinkListItem("listItem");
    a.editor.commands.setHardBreak();
    a.editor.commands.insertContent("three");
    a.editor.commands.liftListItem("listItem");
    a.editor.commands.liftListItem("listItem");
    a.editor.commands.toggleCodeBlock({ language: "js" });
    assert.equal(a.doc.state.body.toString(), "Title\nstrike under bold link\none\ntwo\nthree");
    assert.deepEqual(blocks(a.doc), [{ heading: 2 }, {}, { list: "bullet" }, { indent: 1, list: "bullet" }, { code: "js" }]);
    assert.equal(json(a.editor), JSON.stringify(textToDoc(a.doc.state.body, a.editor.schema, starterKitMapping).toJSON()));
    assert.equal(a.editor.state.doc.lastChild?.attrs.language, "js");
  });

  it("converges two writers, drops a link the server refuses, and undoes with commands and keys", () => {
    const { writer, sync } = network();
    const a = writer(), b = writer();
    a.editor.commands.insertContent("hello world");
    sync();
    assert.equal(json(b.editor), json(a.editor));
    b.editor.commands.setTextSelection(7);
    b.editor.commands.insertContent("big ");
    a.editor.commands.setTextSelection({ from: 1, to: 6 });
    a.editor.commands.setLink({ href: "javascript:alert(1)" });
    a.editor.commands.toggleItalic();
    sync();
    assert.equal(json(b.editor), json(a.editor));
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [{ insert: "hello", attributes: { italic: true } }, { insert: " big world" }]);

    a.editor.commands.setTextSelection(a.editor.state.doc.content.size);
    a.editor.commands.insertContent("!");
    assert.equal(a.editor.can().undo(), true);
    assert.equal(a.editor.commands.undo(), true);
    assert.equal(a.doc.state.body.toString(), "hello big world");
    assert.equal(a.editor.state.doc.textContent, "hello big world");
    assert.equal(a.editor.commands.redo(), true);
    assert.equal(a.editor.state.doc.textContent, "hello big world!");
    press(a.editor, "z");
    assert.equal(a.editor.state.doc.textContent, "hello big world");
    press(a.editor, "y");
    assert.equal(a.editor.state.doc.textContent, "hello big world!");
    a.history.clear();
    assert.equal(a.editor.commands.undo(), false, "nothing to undo");
  });

  it("refuses typing and undo while the writer may only read", () => {
    const { writer } = network();
    const a = writer();
    a.editor.commands.insertContent("x");
    a.outbox.length = 0;
    setReadOnly(a.doc, true);
    a.editor.commands.insertContent("y");
    assert.equal(a.editor.commands.undo(), false);
    assert.deepEqual([a.doc.state.body.toString(), a.editor.getText(), a.outbox], ["x", "x", []]);
    setReadOnly(a.doc, false);
    assert.equal(a.editor.commands.undo(), true);
    assert.equal(a.doc.state.body.toString(), "");
  });

  it("shares selections and draws other writers' carets", () => {
    const { writer, sync } = network();
    const a = writer(), b = writer();
    a.editor.commands.insertContent("shared text");
    sync();
    b.editor.commands.setTextSelection({ from: 8, to: 12 });
    const statuses = setRemoteSelections(a.editor.view, [{ label: "B", selection: selectionCursors(b.editor.state)! }]);
    assert.deepEqual(statuses, [{ label: "B", resolved: true }]);
    assert.equal(a.editor.view.dom.querySelector(".articollab-caret")?.getAttribute("data-label"), "B");
    assert.equal(a.editor.view.dom.querySelector(".articollab-selection")?.textContent, "text");
  });

  it("marks ranges with setHighlights, and leaves them out with highlights: false", () => {
    const { writer, sync } = network();
    const a = writer(), b = writer();
    a.editor.commands.insertContent("shared text");
    sync();
    const range = a.doc.state.body.rangeAt(7, 4);
    assert.deepEqual(setHighlights(a.editor.view, [{ id: "c1", range, class: "comment" }]), [{ id: "c1", resolved: true }]);
    const element = a.editor.view.dom.querySelector(".articollab-highlight");
    assert.equal(element?.textContent, "text");
    assert.equal(element?.getAttribute("data-highlight-id"), "c1");
    assert.equal(element?.className, "articollab-highlight comment");
    b.editor.commands.insertContentAt(8, "the "); // At its start edge: outside.
    b.editor.commands.insertContentAt(14, "x"); // Inside it.
    sync();
    assert.equal(a.editor.view.dom.querySelector(".articollab-highlight")?.textContent, "texxt");
    a.editor.commands.setTextSelection(14); // In "texxt".
    assert.deepEqual(highlightsAt(a.editor.state), ["c1"]);
    a.editor.commands.setTextSelection(10); // In "the ".
    assert.deepEqual(highlightsAt(a.editor.state), []);
    const plainEditor = new Editor({ extensions: [kit, ArticollabText.configure({ document: a.doc, path: "body", highlights: false })] });
    editors.push(plainEditor);
    setHighlights(plainEditor.view, [{ id: "c1", range }]);
    assert.equal(plainEditor.view.dom.querySelector(".articollab-highlight"), null);
    assert.deepEqual(highlightsAt(plainEditor.state), []);
  });

  it("stores a code block's language, which a mapping without one leaves as it is", () => {
    const doc = createClient(TiptapNote, { clientId: "a", onBatch() {} });
    doc.state.body.insert(0, "let x;\nplain");
    doc.state.body.formatBlocks(0, 0, "code", "ts");
    const editor = new Editor({ extensions: [kit, ArticollabText.configure({ document: doc, path: "body" })] });
    editors.push(editor);
    assert.equal(editor.state.doc.firstChild?.attrs.language, "ts", "the editor starts from the Text");
    editor.commands.setTextSelection(2);
    editor.commands.updateAttributes("codeBlock", { language: "js" });
    assert.deepEqual(blocks(doc), [{ code: "js" }, {}]);
    // A ProseMirror editor without a language attribute leaves the language as it is.
    const shape = new TextShape(editor.schema, { ...starterKitMapping, codeBlock: { node: "codeBlock" } });
    assert.equal(shape.sameAttribute("code", true, "js"), true);
  });

  it("uses a mapping it is given whole, rather than merged into StarterKit's", () => {
    const doc = createClient(TiptapNote, { clientId: "a", onBatch() {} });
    doc.state.body.insert(0, "x");
    const { lineBreak: _lineBreak, ...withoutBreaks } = starterKitMapping;
    const own = { ...withoutBreaks, marks: { bold: starterKitMapping.marks.bold! } };
    const configured = ArticollabText.configure({ document: doc, path: "body", mapping: own });
    assert.deepEqual(Object.keys(configured.options.mapping?.marks ?? {}), ["bold"]);
    assert.equal(configured.options.mapping?.lineBreak, undefined);
    const editor = new Editor({ extensions: [kit, configured] });
    editors.push(editor);
    editor.commands.selectAll();
    editor.commands.toggleItalic(); // Not in the mapping: the Text keeps no italic mark.
    assert.deepEqual(plain(doc.state.body.toDelta()), [{ insert: "x" }]);
  });

  it("stores inline images and mentions as embeds", () => {
    const { writer, sync } = network();
    const mapping = { ...starterKitMapping, embeds: { image: { node: "image" }, mention: { node: "mention" } } };
    const extensions = (doc: ClientDocument<typeof TiptapNote.definition>) => [kit, Image.configure({ inline: true }),
      Mention.configure({ suggestion: { char: "@" } }), ArticollabText.configure({ document: doc, path: "body", mapping })];
    const make = () => {
      const each = writer();
      each.editor.destroy();
      const editor = new Editor({ extensions: extensions(each.doc) });
      editors.push(editor);
      return { ...each, editor };
    };
    const a = make(), b = make();
    a.editor.commands.insertContent("Hi ");
    a.editor.commands.insertContent({ type: "mention", attrs: { id: "kim", label: "Kim" } });
    a.editor.commands.insertContent(" ");
    a.editor.commands.setImage({ src: "https://example.com/cat.png", alt: "a cat" });
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: "Hi " }, { insert: { mention: { id: "kim", label: "Kim", mentionSuggestionChar: "@" } } }, { insert: " " },
      { insert: { image: { alt: "a cat", src: "https://example.com/cat.png" } } },
    ]);
    sync();
    assert.equal(json(b.editor), json(a.editor));
    assert.equal(json(a.editor), JSON.stringify(textToDoc(a.doc.state.body, a.editor.schema, mapping).toJSON()));
  });

  it("stores StarterKit's horizontal rule and a block image as embeds, each a line of its own", () => {
    const { writer, sync } = network();
    const mapping = { ...starterKitMapping, embeds: { image: { node: "image" }, rule: { node: "horizontalRule" } } };
    const make = () => {
      const each = writer();
      each.editor.destroy();
      const editor = new Editor({ extensions: [kit, Image, ArticollabText.configure({ document: each.doc, path: "body", mapping })] });
      editors.push(editor);
      return { ...each, editor };
    };
    const a = make(), b = make();
    a.editor.commands.insertContent("Above");
    a.editor.commands.setHorizontalRule();
    a.editor.commands.insertContent("Below");
    a.editor.commands.setImage({ src: "https://example.com/cat.png" });
    const body = a.doc.state.body;
    assert.equal(body.toString(), "Above\n\uFFFC\nBelow\n\uFFFC");
    assert.deepEqual(plain(body.embedAt(6)), { rule: {} });
    assert.deepEqual(plain(body.embedAt(body.length - 1)), { image: { src: "https://example.com/cat.png" } });
    assert.deepEqual(a.editor.state.doc.content.content.map((node) => node.type.name), ["paragraph", "horizontalRule", "paragraph", "image"]);
    sync();
    assert.equal(json(b.editor), json(a.editor));
    assert.equal(json(a.editor), JSON.stringify(textToDoc(body, a.editor.schema, mapping).toJSON()));
  });

  it("writes a paragraph dragged to another place as a move, which another writer receives", () => {
    const { writer, sync } = network();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "One\nTwo\nThree");
    a.doc.state.body.formatBlocks(4, 0, "heading", 2);
    sync();
    a.outbox.splice(0);
    // A drag handle drops "Two", a heading, before "One".
    const { state } = a.editor, second = state.doc.child(0).nodeSize, node = state.doc.child(1);
    const tr = state.tr.delete(second, second + node.nodeSize).insert(0, node);
    a.editor.view.dispatch(tr.setMeta("uiEvent", "drop"));
    assert.equal(a.doc.state.body.toString(), "Two\nOne\nThree");
    assert.ok(a.outbox.at(-1)!.operations.some((operation) => operation.type === "text/insert" && operation.copyOf !== undefined));
    assert.deepEqual(blocks(a.doc), [{ heading: 2 }, {}, {}]);
    sync();
    assert.equal(json(b.editor), json(a.editor));
    assert.equal(a.editor.commands.undo(), true);
    assert.equal(a.doc.state.body.toString(), "One\nTwo\nThree");
  });

  it("stores TaskList's items as list \"task\" lines, checked while their box is", () => {
    const { writer, sync } = network();
    const mapping = { ...starterKitMapping, lists: { ...starterKitMapping.lists!, task: taskListMapping } };
    const make = () => {
      const each = writer();
      each.editor.destroy();
      const editor = new Editor({ extensions: [kit, TaskList, TaskItem.configure({ nested: true }),
        ArticollabText.configure({ document: each.doc, path: "body", mapping })] });
      editors.push(editor);
      return { ...each, editor };
    };
    const a = make(), b = make();
    a.editor.commands.insertContent("buy milk");
    a.editor.commands.toggleTaskList();
    a.editor.commands.splitListItem("taskItem");
    a.editor.commands.insertContent("post letter");
    a.editor.commands.sinkListItem("taskItem");
    assert.deepEqual(blocks(a.doc), [{ list: "task" }, { indent: 1, list: "task" }]);
    sync();
    // Check the nested item in the other editor.
    let nested = -1;
    b.editor.state.doc.descendants((node, pos) => { if (node.type.name === "taskItem") nested = pos; });
    b.editor.view.dispatch(b.editor.state.tr.setNodeAttribute(nested, "checked", true));
    assert.deepEqual(blocks(b.doc), [{ list: "task" }, { checked: true, indent: 1, list: "task" }]);
    sync();
    assert.equal(json(a.editor), json(b.editor));
    assert.equal(json(a.editor), JSON.stringify(textToDoc(a.doc.state.body, a.editor.schema, mapping).toJSON()));
    // TaskItem without nested: true cannot hold nested lists.
    const flat = writer();
    flat.editor.destroy();
    assert.throws(() => new Editor({ extensions: [kit, TaskList, TaskItem, ArticollabText.configure({ document: flat.doc, path: "body", mapping })] }),
      /TaskItem\.configure\(\{ nested: true \}\)/);
  });

  it("edits tables with TableKit", () => {
    const rich = { marks: { bold: { expand: "after" }, link: { expand: "none" } }, blocks: { heading: {}, list: {}, indent: {} } } as const;
    const tables = defineTables(rich), Tabled = defineDocument({ body: text({ ...rich, embeds: { table: {} } }), ...tables.collections });
    const server = createServer(Tabled, {});
    const writer = () => {
      const outbox: ClientBatch<DocumentOperation<typeof Tabled.definition>>[] = [];
      const doc = createClient(Tabled, { clientId: server.openClient(), onBatch: (batch) => outbox.push(batch) }), history = createUndoManager(doc, { captureTimeout: 0 });
      const editor = new Editor({ extensions: [kit, TableKit, ArticollabText.configure({ document: doc, path: "body", tables, history, onError(error) { throw error; } })] });
      editors.push(editor);
      let seen = 0;
      return { doc, editor, outbox, sync() {
        for (const batch of outbox.splice(0)) server.receive(batch);
        for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; }
      } };
    };
    const a = writer(), b = writer();
    /** What both editors show, in short. */
    const html = () => {
      for (const each of [a, b, a, b]) each.sync();
      const [first, second] = [a, b].map(({ editor }) => editor.getHTML().replaceAll(/<table[^>]*>/g, "<table>").replaceAll(/<\/?(tbody|colgroup|col|p)( [^>]*)?>/g, "")
        .replaceAll(/ (colspan|rowspan)="1"/g, ""));
      assert.equal(first, second);
      return first!;
    };
    const end = (each: typeof a, within: string) => {
      let at = 0;
      each.editor.state.doc.descendants((node, pos) => { if (node.isText && node.text!.includes(within)) at = pos + node.text!.length; });
      return each.editor.chain().setTextSelection(at);
    };

    // An ID in pasted HTML is somebody else's.
    a.editor.commands.insertContent('<table tableid="x"><tbody><tr><th rowid="1">Name</th><th>Age</th></tr><tr><td><strong>Ann</strong></td><td>31</td></tr></tbody></table>');
    assert.equal(html(), "<table><tr><th>Name</th><th>Age</th></tr><tr><td><strong>Ann</strong></td><td>31</td></tr></table>");
    const table = a.editor.state.doc.children.find(({ type }) => type.name === "table")!;
    assert.match(String(table.attrs.tableId), /^[\w-]{10}$/);

    end(a, "31").addRowAfter().run();
    end(b, "Ann").insertContent("e").run();
    end(b, "Age").addColumnAfter().run();
    assert.equal(html(), "<table><tr><th>Name</th><th>Age</th><th></th></tr><tr><td><strong>Anne</strong></td><td>31</td><td></td></tr><tr><td></td><td></td><td></td></tr></table>");
    end(a, "31").goToNextCell().insertContent("x").run();
    end(a, "31").toggleBulletList().run();
    assert.match(html(), /<td><ul><li>31<\/li><\/ul><\/td><td>x<\/td>/);
    end(a, "31").liftListItem("listItem").run();
    end(a, "Age").deleteColumn().run();
    assert.doesNotMatch(html(), /Age/);
    a.editor.commands.undo();
    assert.match(html(), /<th>Age<\/th>/);

    // Cells stay apart.
    end(a, "Name").run();
    const cell = a.editor.state.selection.$from.before(-1);
    a.editor.view.dispatch(a.editor.state.tr.setSelection(CellSelection.create(a.editor.state.doc, cell, cell + a.editor.state.doc.nodeAt(cell)!.nodeSize)));
    a.editor.commands.mergeCells();
    assert.deepEqual(a.outbox, []);

    end(a, "Name").deleteTable().run();
    assert.doesNotMatch(html(), /<table>/);
    a.editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true });
    a.editor.commands.toggleHeaderColumn();
    assert.match(html(), /<table><tr><th><\/th><th><\/th><\/tr><tr><th><\/th><td><\/td><\/tr><\/table>/);
    assert.throws(() => new Editor({ extensions: [kit, ArticollabText.configure({ document: a.doc, path: "body", tables })] }), /TableKit/);
  });

  it("refuses StarterKit's undoRedo and trailingNode, a missing document, and a path that is not a Text", () => {
    const doc = createClient(TiptapNote, { clientId: "a", onBatch() {} });
    assert.throws(() => new Editor({ extensions: [StarterKit.configure({ trailingNode: false }), ArticollabText.configure({ document: doc, path: "body" })] }),
      /Turn off the undoRedo extension/);
    assert.throws(() => new Editor({ extensions: [StarterKit.configure({ undoRedo: false }), ArticollabText.configure({ document: doc, path: "body" })] }),
      /Turn off the trailingNode extension/);
    assert.throws(() => new Editor({ extensions: [kit, ArticollabText] }), /needs a document/);
    assert.throws(() => new Editor({ extensions: [kit, ArticollabText.configure({ document: doc, path: "title" })] }), /Unknown collection path: title/);
    const Plain = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });
    const note = createClient(Plain, { clientId: "n", onBatch() {} });
    // A Text without strike or underline: their writes fail and stop the extension.
    const errors: unknown[] = [];
    const editor = new Editor({ extensions: [kit, ArticollabText.configure({ document: note, path: "body", onError(error) { errors.push(error); } })] });
    editors.push(editor);
    editor.commands.insertContent("x");
    editor.commands.selectAll();
    assert.throws(() => editor.commands.toggleStrike());
    assert.equal(errors.length, 1);
    editor.commands.insertContent("refused");
    assert.equal(note.state.body.toString(), "x");
  });
});
