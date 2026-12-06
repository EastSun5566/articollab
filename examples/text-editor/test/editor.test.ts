import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { EditorSelection } from "@codemirror/state";
import { createClient, createServer, createUndoManager, type ClientBatch, type DocumentOperation } from "@articollab/core";
import { Note } from "../schema.js";

// A DOM for @codemirror/view, which reads it when it is first imported.
const window = new Window();
Object.assign(globalThis, {
  window, document: window.document, MutationObserver: window.MutationObserver,
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => { callback(Date.now()); }, 0),
  cancelAnimationFrame: clearTimeout,
});
const { createTextEditor } = await import("../editor.js");

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Two writers on one server, and an editor for the first. */
async function editor(t: TestContext) {
  const server = createServer(Note);
  const outbox: ClientBatch<DocumentOperation<typeof Note.definition>>[] = [];
  const writer = () => createClient(Note, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
  const doc = writer(), peer = writer();
  const sync = () => {
    for (const batch of outbox.splice(0)) {
      const { commit } = server.receive(batch);
      doc.receive(commit);
      peer.receive(commit);
    }
  };
  const history = createUndoManager(doc, { paths: ["body"] });
  const calls = { local: 0, selection: 0, composition: 0, shortcuts: [] as string[], errors: [] as unknown[] };
  const parent = window.document.createElement("div");
  window.document.body.append(parent);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
  const text = await createTextEditor(parent as unknown as HTMLElement, doc, {
    label: "Writer A text", history, canEdit: () => true,
    onError(error) { calls.errors.push(error); }, onLocalEdit() { calls.local++; }, onSelection() { calls.selection++; },
    onComposition() { calls.composition++; }, onUnsentComposition() {}, onShortcut(command) { calls.shortcuts.push(command); },
    onRemote() {},
  });
  text.setReadOnly(false);
  t.after(() => { text.destroy(); history.destroy(); parent.remove(); });
  const view = text.view;
  const type = (insert: string) => { view.dispatch({ changes: { from: view.state.selection.main.head, insert }, selection: { anchor: view.state.selection.main.head + insert.length } }); };
  const select = (from: number, to = from) => { view.dispatch({ selection: EditorSelection.single(from, to) }); };
  const blocks = () => doc.state.body.blocks().map(({ attributes }) => attributes);
  return { doc, peer, sync, view, text, type, select, blocks, calls };
}

describe("Text editor commands", () => {
  it("toggles a mark on the selection, and draws it", async (t) => {
    const e = await editor(t);
    e.type("one two");
    assert.equal(e.text.toggleMark("bold", true), false, "nothing selected");
    e.select(0, 3);
    assert.equal(e.text.toggleMark("bold", true), true);
    assert.deepEqual(e.doc.state.body.toDelta(), [{ insert: "one", attributes: { bold: true } }, { insert: " two" }]);
    e.select(0, 7);
    e.text.toggleMark("bold", true); // Not all bold yet: bold everywhere.
    assert.deepEqual(e.doc.state.body.toDelta(), [{ insert: "one two", attributes: { bold: true } }]);
    await settle();
    assert.equal(e.view.contentDOM.querySelector(".cm-format-bold")?.textContent, "one two");
    e.text.toggleMark("bold", true); // All bold: removed.
    assert.deepEqual(e.doc.state.body.toDelta(), [{ insert: "one two" }]);
    e.select(4, 7);
    e.text.toggleMark("link", "https://example.com");
    await settle();
    assert.equal(e.view.contentDOM.querySelector(".cm-format-link")?.getAttribute("title"), "https://example.com");
  });

  it("continues a list on Enter, ends it on Enter in an empty item, and toggles paragraphs", async (t) => {
    const e = await editor(t);
    e.type("one");
    e.text.toggleBlock({ key: "list", value: "bullet" });
    e.select(3);
    assert.equal(e.text.enter(), true);
    e.type("two");
    assert.deepEqual(e.blocks(), [{ list: "bullet" }, { list: "bullet" }]);
    e.text.enter();
    e.text.enter(); // An empty item: the list ends instead of another line.
    assert.equal(e.view.state.doc.toString(), "one\ntwo\n");
    assert.deepEqual(e.blocks(), [{ list: "bullet" }, { list: "bullet" }, {}]);
    await settle();
    assert.equal(e.view.contentDOM.querySelectorAll(".cm-list-bullet").length, 2);
    e.select(0, 5);
    e.text.toggleBlock({ key: "list", value: "bullet" }); // Both items have it: removed from both.
    e.text.toggleBlock({ key: "heading", value: 2 });
    assert.deepEqual(e.blocks(), [{ heading: 2 }, { heading: 2 }, {}]);
    await settle();
    assert.equal(e.view.contentDOM.querySelectorAll(".cm-heading-2").length, 2);
  });

  it("moves a heading down with its text on Enter at the paragraph's start", async (t) => {
    const e = await editor(t);
    e.type("Title");
    e.text.toggleBlock({ key: "heading", value: 1 });
    e.select(0);
    e.text.enter();
    assert.equal(e.view.state.doc.toString(), "\nTitle");
    assert.deepEqual(e.blocks(), [{}, { heading: 1 }]);
  });

  it("reports local edits, selections and shortcuts, and follows the other writer", async (t) => {
    const e = await editor(t);
    e.type("ab");
    const local = e.calls.local;
    assert.ok(local > 0 && e.calls.selection > 0);
    e.sync();
    e.peer.state.body.insert(0, "peer ");
    e.sync();
    assert.equal(e.view.state.doc.toString(), "peer ab");
    assert.equal(e.calls.local, local, "a change from elsewhere is not a local edit");
    const mac = /Mac/.test(navigator.platform);
    const shortcut = new window.KeyboardEvent("keydown", { key: "b", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
    e.view.contentDOM.dispatchEvent(shortcut as unknown as Event); // oxlint-disable-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's events.
    assert.deepEqual(e.calls.shortcuts, ["bold"]);
    assert.deepEqual(e.calls.errors, []);
  });
});
