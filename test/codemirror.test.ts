import assert from "node:assert/strict";
import { describe, it, mock, type TestContext } from "node:test";
import { Window } from "happy-dom";

import {
  createClient, createServer, createUndoManager, defineDocument, text, value, type ClientBatch, type ClientDocument,
  type DocumentOperation, type ServerResolver, type UndoManager,
} from "@articollab/core";
import { setReadOnly } from "@articollab/core/adapter";

// A DOM for @codemirror/view: it reads it when it is first imported.
const window = new Window();
Object.assign(globalThis, {
  window, document: window.document, MutationObserver: window.MutationObserver,
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => { callback(Date.now()); }, 0),
  cancelAnimationFrame: clearTimeout,
});
const { EditorSelection, EditorState, StateEffect } = await import("@codemirror/state");
const { Decoration, EditorView } = await import("@codemirror/view");
const {
  highlights, highlightsAt, isComposing, redo, remoteSelections, resolveSelection, selectionCursors, selectionIndices, setHighlights,
  setRemoteSelections, textFormatting, textSync, undo,
} = await import("@articollab/codemirror");
type TransactionSpec = import("@codemirror/state").TransactionSpec;
type TextSyncOptions = import("@articollab/codemirror").TextSyncOptions;

const Note = defineDocument({ body: text(), count: value(0) });
const Rich = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {} },
    embeds: { image: {} },
  }),
});
type Batch = ClientBatch<DocumentOperation<typeof Note.definition>>;

/** Lets queued microtasks run: formatting, remote selections and composition endings. */
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** An editor on a document, with the batches it sends and the errors it reports. */
function editor<S extends typeof Note.definition | typeof Rich.definition>(
  t: TestContext, doc: ClientDocument<S>, options: TextSyncOptions & { allowed?: () => boolean } = {},
) {
  const errors: unknown[] = [];
  const unsent: string[] = [];
  const parent = window.document.createElement("div");
  window.document.body.append(parent);
  const view = new EditorView({
    doc: doc.state.body.toString(),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
    parent: parent as unknown as HTMLElement,
    extensions: [
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Both schemas have a Text at "body".
      textSync(doc as unknown as ClientDocument<typeof Note.definition>, "body", {
        canEdit: options.allowed ?? (() => true),
        onError(error) { errors.push(error); }, onUnsentComposition(draft) { unsent.push(draft); },
        ...options,
      }),
      remoteSelections(),
      highlights(),
    ],
  });
  t.after(() => { view.destroy(); parent.remove(); });
  const edit = (spec: TransactionSpec) => { view.dispatch(spec); };
  const check = () => { assert.equal(view.state.doc.toString(), doc.state.body.toString()); };
  const event = (type: string, init: Record<string, unknown> = {}) => {
    const Event = type.startsWith("composition") ? window.CompositionEvent : window.KeyboardEvent;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's events.
    view.contentDOM.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, ...init }) as unknown as Event);
  };
  /** Starts a composition, types its steps as candidate changes, and ends it. */
  const compose = {
    start() { event("compositionstart"); },
    type(spec: TransactionSpec) { view.dispatch({ ...spec, userEvent: "input.type.compose" }); },
    escape() { event("keydown", { key: "Escape" }); },
    async end() { event("compositionend"); await settle(); },
  };
  return { view, edit, check, errors, unsent, compose, event };
}

function network() {
  const server = createServer(Note);
  const batches: Batch[] = [];
  const doc = createClient(Note, { clientId: server.openClient(), onBatch(batch) { batches.push(batch); } });
  const peerBatches: Batch[] = [];
  const peer = createClient(Note, { clientId: server.openClient(), onBatch(batch) { peerBatches.push(batch); } });
  /** Submits every pending batch and delivers the commits to both writers. */
  function deliver(): void {
    for (const batch of [...batches.splice(0), ...peerBatches.splice(0)]) {
      const { commit } = server.receive(batch);
      doc.receive(commit);
      peer.receive(commit);
    }
  }
  return { server, doc, batches, peer, deliver };
}

function richNetwork() {
  const server = createServer(Rich);
  const outbox: ClientBatch<DocumentOperation<typeof Rich.definition>>[] = [];
  const writer = () => {
    const doc = createClient(Rich, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    let seen = 0;
    return { doc, deliver() {
      for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; }
    } };
  };
  const a = writer(), b = writer();
  const sync = () => { for (const batch of outbox.splice(0)) server.receive(batch); a.deliver(); b.deliver(); };
  return { a, b, sync };
}

const marks = (view: InstanceType<typeof EditorView>) => textFormatting(view.state).marks.map(({ from, to, attributes }) => [from, to, attributes]);
const lines = (view: InstanceType<typeof EditorView>) => textFormatting(view.state).lines.map(({ from, attributes }) => [from, attributes]);

describe("CodeMirror text sync", () => {
  it("edits ASCII, Chinese, emoji, combining characters and line breaks, one batch per transaction", (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    for (const input of ["Hello", "中文😀", "é", "\nline\nend", "\ud83d", "\ude00"]) {
      const before = batches.length;
      e.edit({ changes: { from: e.view.state.doc.length, insert: input } });
      e.check();
      assert.equal(batches.length, before + 1);
    }
    assert.equal(doc.state.body.toString(), "Hello中文😀é\nline\nend😀");
    assert.deepEqual([...doc.state.body].slice(-2), ["\ud83d", "\ude00"]);
    assert.deepEqual(e.errors, []);
  });

  it("replaces a whole surrogate pair when a change splits it, and merges overlapping regions", (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "A😀B" } });
    e.edit({ changes: { from: 2, insert: "x" } });
    e.check();
    assert.deepEqual([...doc.state.body], ["A", "\ud83d", "x", "\ude00", "B"]);
    assert.equal(batches[1]!.operations[0]!.type, "text/delete");
    e.edit({ changes: { from: 0, to: e.view.state.doc.length, insert: "😀 middle 😀" } });
    e.edit({ changes: [{ from: 0, to: 1, insert: "H" }, { from: 1, to: 2, insert: "L" }, { from: 11, to: 12, insert: "!" }] });
    e.check();
    assert.equal(batches.length, 4);
    assert.equal(doc.state.body.toString(), "HL middle \ud83d!");
  });

  it("updates the editor once per keystroke in a Text without marks", async (t) => {
    const { doc } = network();
    const e = editor(t, doc);
    let updates = 0;
    e.view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(() => { updates++; })) });
    updates = 0; // The listener also sees the update that adds it.
    for (const key of ["a", "b", "😀"]) e.edit({ changes: { from: e.view.state.doc.length, insert: key } });
    await settle();
    e.check();
    assert.equal(updates, 3);
  });

  it("sends nothing for selection-only, empty or same-content transactions", (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "AB" } });
    const saved = doc.checkpoint();
    e.edit({ selection: EditorSelection.cursor(1) });
    e.edit({});
    e.edit({ changes: { from: 0, to: 2, insert: "AB" } });
    e.check();
    assert.deepEqual(doc.checkpoint(), saved);
    assert.equal(batches.length, 1);
  });

  it("shows Text changes in UTF-16 offsets, maps the selection and sends no echo", (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    doc.state.body.insert(0, "A😀BC");
    e.edit({ selection: EditorSelection.cursor(5) });
    doc.transact(() => {
      doc.state.body.delete(1);
      doc.state.body.insert(1, "中");
      doc.state.body.insert(4, "!");
    });
    e.check();
    assert.equal(e.view.state.doc.toString(), "A中BC!");
    assert.equal(e.view.state.selection.main.head, 4);
    assert.equal(batches.length, 2);
  });

  it("leaves the editor alone for changes to another path and for its own acknowledgements", (t) => {
    const { doc, peer, deliver, server, batches } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "A" } });
    e.edit({ changes: { from: 1, insert: "😀" } });
    const state = e.view.state;
    const { commit } = server.receive(batches.shift()!);
    doc.receive(commit);
    assert.equal(e.view.state, state, "an acknowledgement does not touch the editor");
    peer.receive(commit);
    peer.state.count.value = 7;
    deliver();
    e.check();
    assert.equal(doc.state.count.value, 7);
  });

  it("does not materialize or checkpoint the Text for incremental edits", (t) => {
    const { doc } = network();
    const e = editor(t, doc);
    const materialize = mock.method(doc.state.body, "toString", () => { throw new Error("Unexpected materialization"); });
    const checkpoint = mock.method(doc, "checkpoint", () => { throw new Error("Unexpected checkpoint"); });
    e.edit({ changes: { from: 0, insert: "Hello😀" } });
    doc.state.body.delete(0);
    assert.equal(e.view.state.doc.toString(), "ello😀");
    assert.equal(materialize.mock.callCount(), 0);
    assert.equal(checkpoint.mock.callCount(), 0);
  });

  it("refuses local edits while the writer cannot edit, without stopping", (t) => {
    const { doc, batches } = network();
    let allowed = false;
    const e = editor(t, doc, { allowed: () => allowed });
    e.edit({ changes: { from: 0, insert: "x" } });
    assert.equal(e.view.state.doc.toString(), "");
    assert.equal(batches.length, 0);
    allowed = true;
    e.edit({ changes: { from: 0, insert: "ok" } });
    e.check();
    assert.deepEqual(e.errors, []);
  });

  it("refuses local edits and undo while the writer may only read, and still shows the Text", async (t) => {
    const { doc, peer, deliver, batches } = network();
    const history: UndoManager = createUndoManager(doc);
    t.after(() => { history.destroy(); });
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "ab" } });
    deliver();
    batches.length = 0;
    e.compose.start();
    e.compose.type({ changes: { from: 2, insert: "好" } });
    setReadOnly(doc, true);
    await e.compose.end();
    assert.deepEqual(e.unsent, ["好"]);
    e.edit({ changes: { from: 0, insert: "x" } });
    assert.equal(undo(history)(e.view), false);
    peer.state.body.insert(0, "peer"); deliver();
    e.check();
    assert.match(e.view.state.doc.toString(), /peer/);
    assert.deepEqual([batches, e.errors], [[], []]);
    setReadOnly(doc, false);
    e.edit({ changes: { from: 0, insert: "ok" } });
    e.check();
    assert.equal(undo(history)(e.view), true);
  });

  it("stops at the first error, keeps the Text's change and refuses later edits", (t) => {
    const failure = new Error("outbound callback failed");
    const server = createServer(Note);
    let fail = true;
    const doc = createClient(Note, { clientId: server.openClient(), onBatch() { if (fail) throw failure; } });
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "kept" } });
    assert.deepEqual(e.errors, [failure]);
    assert.equal(doc.state.body.toString(), "kept");
    fail = false;
    e.edit({ changes: { from: 0, insert: "refused" } });
    assert.equal(doc.state.body.toString(), "kept");
    assert.equal(e.errors.length, 1);
  });

  it("replaces an editor that did not start from the Text's content", async (t) => {
    const { doc } = network();
    doc.state.body.insert(0, "from the Text");
    const parent = window.document.createElement("div");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
    const view = new EditorView({ doc: "stale", parent: parent as unknown as HTMLElement, extensions: [textSync(doc, "body")] });
    t.after(() => { view.destroy(); });
    view.dispatch({ changes: { from: 0, insert: "refused" } });
    await settle();
    assert.equal(view.state.doc.toString(), "from the Text");
    view.dispatch({ changes: { from: 0, insert: "> " } });
    assert.equal(doc.state.body.toString(), "> from the Text");
  });

  it("serves one editor at a time, follows a new state, and refuses unknown or non-Text paths", (t) => {
    const { doc } = network();
    const extension = textSync(doc, "body");
    const first = new EditorView({ doc: "", extensions: [extension] });
    t.after(() => { first.destroy(); });
    // CodeMirror reports an extension that fails to start instead of throwing.
    const crashes: unknown[] = [];
    const second = new EditorView({ doc: "", extensions: [extension, EditorView.exceptionSink.of((error) => { crashes.push(error); })] });
    second.destroy();
    assert.match(String(crashes[0]), /already in an editor/);
    first.dispatch({ changes: { from: 0, insert: "still synced" } });
    assert.equal(doc.state.body.toString(), "still synced");
    // A new state for the same editor starts the extension again.
    first.setState(EditorState.create({ doc: doc.state.body.toString(), extensions: [extension] }));
    first.dispatch({ changes: { from: 0, insert: "> " } });
    doc.state.body.insert(doc.state.body.length, "!");
    assert.equal(first.state.doc.toString(), "> still synced!");
    assert.equal(doc.state.body.toString(), "> still synced!");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths a JavaScript caller could pass.
    assert.throws(() => textSync(doc, "missing" as "body"), /Unknown collection path/);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths a JavaScript caller could pass.
    assert.throws(() => textSync(doc, "count" as "body"), /Not a Text collection/);
  });

  it("matches the Text through random UTF-16 edits from both sides", (t) => {
    const { doc } = network();
    const e = editor(t, doc);
    let seed = 7;
    const random = (bound: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % bound; };
    const values = ["A", "😀", "中", "\ud83d", "\ude00", "𝄞x", "é", "\n", ""];
    const body = doc.state.body;
    for (let step = 0; step < 300; step++) {
      if (random(2) === 0) {
        doc.transact(() => {
          for (let count = random(3) + 1; count > 0; count--) {
            const index = random(body.length + 1);
            if (random(3) === 0 && index < body.length) body.delete(index, 1 + random(Math.min(3, body.length - index)));
            else body.insert(index, values[random(values.length)]!);
          }
        });
      } else {
        const length = e.view.state.doc.length;
        const from = random(length + 1), to = from + random(Math.min(4, length - from) + 1);
        e.edit({ changes: { from, to, insert: values[random(values.length)]! } });
      }
      e.check();
    }
    assert.deepEqual(e.errors, []);
  });
});

describe("CodeMirror compositions", () => {
  it("keeps candidates local until it writes the confirmed text once", async (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    const before = doc.checkpoint();
    e.compose.start();
    e.compose.type({ changes: { from: 0, insert: "ㄏ" } });
    e.compose.type({ changes: { from: 1, insert: "ㄠ" } });
    e.compose.type({ changes: { from: 0, to: 2, insert: "好" }, selection: { anchor: 1 } });
    assert.equal(e.view.state.doc.toString(), "好");
    assert.equal(isComposing(e.view), true);
    assert.equal(selectionCursors(e.view.state), undefined, "no selection to share while composing");
    assert.deepEqual(doc.checkpoint(), before);
    await e.compose.end();
    e.check();
    assert.equal(isComposing(e.view), false);
    assert.deepEqual(batches.map((batch) => batch.operations.map((op) => op.type === "text/insert" && op.value)), [["好"]]);
    assert.equal(doc.state.body.cursorIndex(selectionCursors(e.view.state)!.from), 1);
  });

  it("writes the browser's final text that arrives after compositionend in the same batch", async (t) => {
    const { doc, batches } = network();
    const e = editor(t, doc);
    e.compose.start();
    e.compose.type({ changes: { from: 0, insert: "ㄏ" } });
    e.event("compositionend");
    // Chrome confirms with the final text, which CodeMirror reads from the DOM after compositionend
    // and after the microtasks queued then.
    for (let tick = 0; tick < 3; tick++) await Promise.resolve();
    e.compose.type({ changes: { from: 0, to: 1, insert: "好" } });
    await settle();
    e.check();
    assert.equal(isComposing(e.view), false);
    assert.deepEqual(batches.map((batch) => batch.operations.map((op) => op.type === "text/insert" && op.value)), [["好"]]);
  });

  it("shows a peer's edit after the composition, ordered before the confirmed text", async (t) => {
    const { doc, peer, deliver, batches } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "😀ABC" } }); deliver();
    e.compose.start();
    e.compose.type({ changes: { from: 3, insert: "好" }, selection: { anchor: 4 } });
    const during = e.view.state;
    peer.state.body.insert(2, "X"); deliver();
    assert.equal(e.view.state, during, "the composing editor is left alone");
    await e.compose.end();
    e.check();
    assert.equal(e.view.state.doc.toString(), "😀AX好BC");
    assert.equal(batches.length, 1);
    deliver();
    assert.equal(peer.state.body.toString(), "😀AX好BC");
  });

  it("writes nothing for an Escape cancellation, even with phonetic text left in the editor", async (t) => {
    const { doc, peer, deliver, batches } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "ABC" } }); deliver();
    e.compose.start();
    e.compose.type({ changes: { from: 0, to: 2, insert: "ㄏㄠ" } });
    peer.state.body.insert(1, "X"); deliver();
    e.compose.escape();
    await e.compose.end();
    e.check();
    assert.equal(e.view.state.doc.toString(), "AXBC");
    assert.deepEqual(batches, []);
    assert.deepEqual(e.unsent, []);
  });

  it("gives back the text of a composition the writer can no longer send", async (t) => {
    const { doc, peer, deliver, batches } = network();
    let allowed = true;
    const e = editor(t, doc, { allowed: () => allowed });
    e.compose.start();
    e.compose.type({ changes: { from: 0, insert: "好" } });
    allowed = false;
    peer.state.body.insert(0, "peer"); deliver();
    await e.compose.end();
    e.check();
    assert.deepEqual(e.unsent, ["好"]);
    assert.equal(e.view.state.doc.toString(), "peer");
    assert.deepEqual(batches, []);
  });

  it("makes a confirmed composition its own undo step, and undo and redo wait for compositions", async (t) => {
    const { doc } = network();
    const history: UndoManager = createUndoManager(doc);
    t.after(() => { history.destroy(); });
    const e = editor(t, doc, { history });
    e.edit({ changes: { from: 0, insert: "ab" } });
    e.compose.start();
    e.compose.type({ changes: { from: 2, insert: "好" } });
    assert.equal(undo(history)(e.view), false, "not while composing");
    await e.compose.end();
    assert.equal(doc.state.body.toString(), "ab好");
    assert.equal(undo(history)(e.view), true);
    assert.equal(e.view.state.doc.toString(), "ab");
    assert.equal(redo(history)(e.view), true);
    assert.equal(e.view.state.doc.toString(), "ab好");
    e.check();
  });
});

describe("CodeMirror remote selections", () => {
  it("turns the selection into cursors and indices: a caret binds left, a range keeps its edges", (t) => {
    const { doc } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "a😀b😀c" } });
    e.edit({ selection: EditorSelection.cursor(3) });
    const caret = selectionCursors(e.view.state)!;
    assert.equal(caret.from, caret.to);
    assert.equal(caret.from.bind, "left");
    assert.equal(doc.state.body.cursorIndex(caret.from), 2);
    e.edit({ selection: EditorSelection.range(1, 6) });
    const range = selectionCursors(e.view.state)!;
    assert.deepEqual([range.from.bind, range.to.bind], ["right", "left"]);
    assert.deepEqual([doc.state.body.cursorIndex(range.from), doc.state.body.cursorIndex(range.to)], [1, 4]);
    assert.deepEqual(selectionIndices(e.view.state), { start: 1, end: 4 });
    assert.deepEqual(resolveSelection(e.view.state, range), { from: 1, to: 6 });
  });

  it("draws resolved selections and places them again after remote edits, local edits and deletions", async (t) => {
    const { doc, peer, deliver } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "Hello 😀 world" } });
    deliver();
    const selection = { from: peer.state.body.cursorAt(8, "right"), to: peer.state.body.cursorAt(13) };
    assert.deepEqual(setRemoteSelections(e.view, [{ label: "P", selection }]), [{ label: "P", resolved: true }]);
    const drawn = () => {
      const marked = e.view.contentDOM.querySelector(".articollab-selection");
      const caret = e.view.contentDOM.querySelector(".articollab-caret");
      return { text: marked?.textContent ?? "", caret: caret?.getAttribute("data-label") };
    };
    assert.deepEqual(drawn(), { text: "world", caret: "P" });
    peer.state.body.insert(13, "!");
    peer.state.body.insert(8, "new ");
    deliver();
    await settle();
    assert.equal(e.view.state.doc.toString(), "Hello 😀 new world!");
    assert.deepEqual(drawn(), { text: "world", caret: "P" }, "edge insertions stay outside");
    e.edit({ changes: { from: 0, insert: "¡" } });
    await settle();
    assert.deepEqual(drawn(), { text: "world", caret: "P" });
    peer.state.body.delete(12, 5);
    deliver();
    await settle();
    assert.equal(e.view.state.doc.toString(), "¡Hello 😀 new !");
    assert.deepEqual(drawn(), { text: "", caret: "P" }, "a deleted selection collapses to a caret");
    assert.deepEqual(e.errors, []);
  });

  it("leaves out selections in text that has not arrived, and draws none while composing", async (t) => {
    const { doc, peer, deliver } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "ab" } });
    deliver();
    peer.state.body.insert(1, "XY");
    const caret = peer.state.body.cursorAt(3);
    assert.deepEqual(setRemoteSelections(e.view, [{ label: "P", selection: { from: caret, to: caret } }]), [{ label: "P", resolved: false }]);
    assert.equal(e.view.contentDOM.querySelector(".articollab-caret"), null);
    deliver();
    await settle();
    assert.equal(e.view.state.doc.toString(), "aXYb");
    assert.notEqual(e.view.contentDOM.querySelector(".articollab-caret"), null);
    e.compose.start();
    e.compose.type({ changes: { from: 0, insert: "ㄏ" } });
    assert.equal(e.view.contentDOM.querySelector(".articollab-caret"), null);
    await e.compose.end();
    await settle();
    assert.notEqual(e.view.contentDOM.querySelector(".articollab-caret"), null);
  });

  it("needs both extensions", (t) => {
    const view = new EditorView({ doc: "" });
    t.after(() => { view.destroy(); });
    assert.throws(() => setRemoteSelections(view, []), /needs the textSync and remoteSelections/);
  });
});

describe("CodeMirror highlights", () => {
  it("marks ranges in UTF-16 offsets, follows edits, and drops a range whose text is deleted", async (t) => {
    const { doc, peer, deliver } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "Hi 😀 brave world" } });
    deliver();
    const body = peer.state.body;
    // "😀 brave" is elements 3 to 9, UTF-16 offsets 3 to 11; "world" is elements 11 to 15.
    assert.deepEqual(setHighlights(e.view, [{ id: "a", range: body.rangeAt(3, 7) }, { id: "b", range: body.rangeAt(11, 5), class: "active" }]),
      [{ id: "a", resolved: true }, { id: "b", resolved: true }]);
    const drawn = () => [...e.view.contentDOM.querySelectorAll(".articollab-highlight")]
      .map((element) => [element.getAttribute("data-highlight-id"), element.className, element.textContent]);
    assert.deepEqual(drawn(), [["a", "articollab-highlight", "😀 brave"], ["b", "articollab-highlight active", "world"]]);
    peer.state.body.insert(11, "new "); // At the start of "world": outside.
    peer.state.body.insert(17, "X"); // Inside "world".
    deliver();
    await settle();
    assert.equal(e.view.state.doc.toString(), "Hi 😀 brave new woXrld");
    assert.deepEqual(drawn().map((entry) => entry[2]), ["😀 brave", "woXrld"]);
    e.edit({ changes: { from: 0, insert: "¡" } }); // A local edit maps them.
    await settle();
    assert.deepEqual(drawn().map((entry) => entry[2]), ["😀 brave", "woXrld"]);
    e.edit({ selection: EditorSelection.cursor(5) }); // Inside "😀".
    assert.deepEqual(highlightsAt(e.view.state), ["a"]);
    e.edit({ selection: EditorSelection.cursor(12) }); // Right after "brave".
    assert.deepEqual(highlightsAt(e.view.state), []);
    e.edit({ selection: EditorSelection.range(10, 18) });
    assert.deepEqual(highlightsAt(e.view.state), ["a", "b"]);
    peer.state.body.delete(3, 8); // "😀 brave " goes.
    deliver();
    await settle();
    assert.deepEqual(drawn().map(([id]) => id), ["b"], "a range whose text is gone is not drawn");
    assert.deepEqual(e.errors, []);
  });

  it("leaves out ranges in text that has not arrived, draws none while composing, and needs both extensions", async (t) => {
    const { doc, peer, deliver } = network();
    const e = editor(t, doc);
    e.edit({ changes: { from: 0, insert: "ab" } });
    deliver();
    peer.state.body.insert(1, "XY");
    assert.deepEqual(setHighlights(e.view, [{ id: "x", range: peer.state.body.rangeAt(1, 2) }]), [{ id: "x", resolved: false }]);
    assert.equal(e.view.contentDOM.querySelector(".articollab-highlight"), null);
    deliver();
    await settle();
    assert.equal(e.view.contentDOM.querySelector(".articollab-highlight")?.textContent, "XY");
    e.compose.start();
    e.compose.type({ changes: { from: 2, insert: "ㄏ" } });
    assert.equal(e.view.contentDOM.querySelector(".articollab-highlight"), null);
    await e.compose.end();
    await settle();
    assert.equal(e.view.contentDOM.querySelector(".articollab-highlight")?.textContent, "XㄏY", "text composed inside joins it");
    const view = new EditorView({ doc: "" });
    t.after(() => { view.destroy(); });
    assert.throws(() => setHighlights(view, []), /needs the textSync and highlights/);
    assert.deepEqual(highlightsAt(view.state), []);
  });
});

describe("CodeMirror formatting", () => {
  it("starts from the Text's marks, lines and embeds, and follows remote formatting in UTF-16 offsets", async (t) => {
    const { a, b, sync } = richNetwork();
    a.doc.state.body.insert(0, "😀 bold link\nitem ");
    a.doc.state.body.insertEmbed(17, "image", "cat.png");
    a.doc.state.body.format(2, 4, "bold", true);
    a.doc.state.body.formatBlocks(12, 0, "list", "bullet");
    sync();
    const e = editor(t, b.doc, {
      decorate: {
        mark: (attributes) => attributes.bold === true ? Decoration.mark({ class: "bold" }) : null,
        line: (attributes) => typeof attributes.list === "string" ? Decoration.line({ class: "list-" + attributes.list }) : null,
        embed: () => Decoration.mark({ class: "embed" }),
      },
    });
    assert.deepEqual(marks(e.view), [[3, 7, { bold: true }]]);
    assert.deepEqual(lines(e.view), [[13, { list: "bullet" }]]);
    assert.deepEqual(textFormatting(e.view.state).embeds, [{ from: 18, embed: { image: "cat.png" } }]);
    assert.equal(e.view.contentDOM.querySelector(".bold")?.textContent, "bold");
    assert.equal(e.view.contentDOM.querySelector(".list-bullet")?.textContent, "item ￼");
    assert.equal(e.view.contentDOM.querySelector(".embed")?.textContent, "￼");
    a.doc.state.body.format(7, 4, "link", "https://example.com");
    a.doc.state.body.format(0, 1, "italic", true);
    a.doc.state.body.formatBlocks(0, 0, "heading", 1);
    a.doc.state.body.delete(17);
    sync();
    assert.deepEqual(marks(e.view), [[0, 2, { italic: true }], [3, 7, { bold: true }], [8, 12, { link: "https://example.com" }]]);
    assert.deepEqual(lines(e.view), [[0, { heading: 1 }], [13, { list: "bullet" }]]);
    assert.deepEqual(textFormatting(e.view.state).embeds, []);
  });

  it("formats typed text as the marks' expand rules say", async (t) => {
    const { a, sync } = richNetwork();
    const e = editor(t, a.doc);
    e.edit({ changes: { from: 0, insert: "bold link" } });
    a.doc.state.body.format(0, 4, "bold", true);
    a.doc.state.body.format(5, 4, "link", "https://example.com");
    e.edit({ changes: { from: 4, insert: "er" } });
    e.edit({ changes: { from: 11, insert: "s" } });
    await settle();
    assert.deepEqual(marks(e.view), [[0, 6, { bold: true }], [7, 11, { link: "https://example.com" }]]);
    sync();
    assert.deepEqual(marks(e.view), [[0, 6, { bold: true }], [7, 11, { link: "https://example.com" }]]);
  });

  it("keeps a peer's formatting out of the composing editor and shows it after", async (t) => {
    const { a, b, sync } = richNetwork();
    a.doc.state.body.insert(0, "😀Title");
    a.doc.state.body.format(1, 5, "italic", true);
    sync();
    const e = editor(t, b.doc);
    e.compose.start();
    e.compose.type({ changes: { from: 7, insert: "好" }, selection: { anchor: 8 } });
    const during = e.view.state;
    a.doc.transact(() => {
      a.doc.state.body.format(1, 5, "italic", null);
      a.doc.state.body.format(1, 5, "bold", true);
      a.doc.state.body.formatBlocks(0, 0, "heading", 1);
    });
    sync();
    assert.equal(e.view.state, during);
    await e.compose.end();
    assert.equal(e.view.state.doc.toString(), "😀Title好");
    assert.deepEqual(marks(e.view), [[2, 8, { bold: true }]]);
    assert.deepEqual(lines(e.view), [[0, { heading: 1 }]]);
    sync();
    assert.equal(a.doc.state.body.toString(), b.doc.state.body.toString());
  });

  it("drops an embed and a paragraph's attributes when an edit replaces their character", async (t) => {
    const { a } = richNetwork();
    a.doc.state.body.insert(0, "ab\ncd");
    a.doc.state.body.insertEmbed(1, "image", "cat.png");
    a.doc.state.body.formatBlocks(4, 0, "heading", 1);
    const e = editor(t, a.doc);
    assert.deepEqual(textFormatting(e.view.state).embeds, [{ from: 1, embed: { image: "cat.png" } }]);
    assert.deepEqual(lines(e.view), [[4, { heading: 1 }]]);
    // An input method replaces the embed's U+FFFC with one character.
    e.compose.start();
    e.compose.type({ changes: { from: 1, to: 2, insert: "好" } });
    await e.compose.end();
    // Typing over the "\n" joins the lines.
    e.edit({ changes: { from: 3, to: 4, insert: "x" } });
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "a好bxcd");
    assert.deepEqual(textFormatting(e.view.state).embeds, []);
    assert.deepEqual(lines(e.view), []);
  });

  it("lets an application format the selected text through its indices", (t) => {
    const { a } = richNetwork();
    const e = editor(t, a.doc);
    e.edit({ changes: { from: 0, insert: "😀 one two" }, selection: EditorSelection.single(3, 6) });
    const { start, end } = selectionIndices(e.view.state)!;
    a.doc.state.body.format(start, end - start, "bold", true);
    assert.deepEqual(marks(e.view), [[3, 6, { bold: true }]]);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "😀 " }, { insert: "one", attributes: { bold: true } }, { insert: " two" }]);
  });
});

describe("CodeMirror line moves", () => {
  type RichShape = typeof Rich.definition;
  type RichBatch = ClientBatch<DocumentOperation<RichShape>>;
  const follow: ServerResolver<RichShape> = ({ batch, concurrent }) => concurrent?.followMoves("body", batch.operations) ?? batch.operations;

  /** Writers on a server, each with its own outbox, which `send` submits. */
  function moveNetwork(resolve?: ServerResolver<RichShape>) {
    const server = createServer(Rich, resolve === undefined ? {} : { resolve });
    const writers: { doc: ClientDocument<RichShape>; seen: number }[] = [];
    const writer = () => {
      const outbox: RichBatch[] = [];
      const doc = createClient(Rich, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
      const entry = { doc, seen: 0 };
      writers.push(entry);
      return { doc, outbox, send() { for (const batch of outbox.splice(0)) server.receive(batch); } };
    };
    const deliver = () => {
      for (const entry of writers) {
        for (const commit of server.commitsSince(entry.seen) ?? []) { entry.doc.receive(commit); entry.seen = commit.serverSeq; }
      }
    };
    return { writer, deliver };
  }

  /** The text the last batch copied as a move, or undefined when it moved nothing. */
  const copied = (outbox: readonly RichBatch[]) => {
    const copies = (outbox.at(-1)?.operations ?? []).flatMap((operation) =>
      operation.type === "text/insert" && operation.copyOf !== undefined ? [operation.value] : []);
    return copies.length === 0 ? undefined : copies.join("");
  };

  /** Moves the text from `from` to `to` to position `at`, as CodeMirror's drop does, selecting it. */
  const drop = (e: ReturnType<typeof editor>, from: number, to: number, at: number) => {
    const changes = e.view.state.changes([{ from, to }, { from: at, insert: e.view.state.sliceDoc(from, to) }]);
    e.edit({ changes, selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) }, userEvent: "move.drop" });
  };

  it("writes whole lines dropped elsewhere as a move, which keeps their marks and line attributes", async (t) => {
    const { writer, deliver } = moveNetwork();
    const a = writer(), b = writer();
    a.doc.transact(() => {
      a.doc.state.body.insert(0, "One\nTwo\nThree");
      a.doc.state.body.format(4, 3, "bold", true);
      a.doc.state.body.formatBlocks(4, 0, "heading", 1);
    });
    a.send();
    deliver();
    const e = editor(t, a.doc);
    drop(e, 4, 8, 0);
    assert.equal(copied(a.outbox)?.trim(), "Two");
    await settle();
    e.check();
    assert.deepEqual(marks(e.view), [[0, 3, { bold: true }]]);
    assert.deepEqual(lines(e.view), [[0, { heading: 1 }]]);
    // Back down, then past the last line, which has no line break after it.
    drop(e, 0, 4, 8);
    assert.equal(copied(a.outbox)?.trim(), "Two");
    drop(e, 3, 7, 13);
    assert.equal(copied(a.outbox)?.trim(), "Two");
    await settle();
    e.check();
    assert.equal(e.view.state.doc.toString(), "One\nThree\nTwo");
    assert.deepEqual(marks(e.view), [[10, 13, { bold: true }]]);
    assert.deepEqual(lines(e.view), [[10, { heading: 1 }]]);
    a.send();
    deliver();
    assert.deepEqual(b.doc.state.body.toDelta(), a.doc.state.body.toDelta());
    assert.deepEqual(b.doc.state.body.blocks(), a.doc.state.body.blocks());
  });

  it("shows the marks of a moved line whose text joins the halves of a surrogate pair, in both editors", async (t) => {
    const { writer, deliver } = moveNetwork();
    const a = writer(), b = writer();
    // Each half typed on its own is an element of its own, which the Text's runs join into one emoji.
    a.doc.transact(() => {
      a.doc.state.body.insert(0, "x\n\ud83dy");
      a.doc.state.body.insert(3, "\ude00");
      a.doc.state.body.format(2, 3, "bold", true);
    });
    a.send();
    deliver();
    const ea = editor(t, a.doc), eb = editor(t, b.doc);
    ea.edit({ changes: { from: 0, to: 5, insert: "😀y\nx" }, selection: { anchor: 0 }, userEvent: "move.line" });
    assert.equal(copied(a.outbox)?.trim(), "😀y");
    a.send();
    deliver();
    await settle();
    for (const e of [ea, eb]) {
      e.check();
      assert.deepEqual(marks(e.view), [[0, 3, { bold: true }]]);
    }
  });

  it("writes lines moved up and down with the cursor in them as a move of those lines", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "A\nB\nC");
    a.doc.state.body.formatBlocks(4, 0, "list", "bullet");
    const e = editor(t, a.doc);
    // The last line up, as a move-line command writes it: the line above it goes below.
    e.edit({ changes: [{ from: 2, to: 4 }, { from: 5, insert: "\nB" }], selection: { anchor: 3 }, userEvent: "move.line" });
    assert.equal(copied(a.outbox)?.trim(), "C");
    assert.equal(a.doc.state.body.toString(), "A\nC\nB");
    // The first line down.
    e.edit({ changes: [{ from: 1, to: 3 }, { from: 0, insert: "C\n" }], selection: { anchor: 2 }, userEvent: "move.line" });
    assert.equal(copied(a.outbox)?.trim(), "A");
    assert.equal(a.doc.state.body.toString(), "C\nA\nB");
    // Two lines at once, past a third.
    e.edit({ changes: [{ from: 3, to: 5 }, { from: 0, insert: "B\n" }], selection: { anchor: 2, head: 5 }, userEvent: "move.line" });
    // The moved lines end the Text, so the line break before them is the one copied.
    assert.equal(copied(a.outbox), "\nC\nA");
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "B\nC\nA");
    assert.deepEqual(lines(e.view), [[2, { list: "bullet" }]]);
  });

  it("undoes and redoes a move in one step, as a move back", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "One\nTwo\nThree");
    a.doc.state.body.formatBlocks(4, 0, "heading", 2);
    const history: UndoManager = createUndoManager(a.doc);
    t.after(() => { history.destroy(); });
    const e = editor(t, a.doc, { history });
    drop(e, 4, 8, 0);
    assert.notEqual(copied(a.outbox), undefined);
    assert.equal(a.doc.state.body.toString(), "Two\nOne\nThree");
    assert.equal(undo(history)(e.view), true);
    assert.notEqual(copied(a.outbox), undefined);
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "One\nTwo\nThree");
    assert.deepEqual(lines(e.view), [[4, { heading: 2 }]]);
    assert.equal(redo(history)(e.view), true);
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "Two\nOne\nThree");
    assert.deepEqual(lines(e.view), [[0, { heading: 2 }]]);
  });

  it("with followMoves on the server, another writer's typing in the moved line follows it, in either order", (t) => {
    for (const first of ["move", "typing"] as const) {
      const { writer, deliver } = moveNetwork(follow);
      const a = writer(), b = writer();
      a.doc.state.body.insert(0, "One\nTwo\nThree");
      a.send();
      deliver();
      const ea = editor(t, a.doc), eb = editor(t, b.doc);
      drop(ea, 4, 8, 0);
      eb.edit({ changes: { from: 7, insert: "!" } });
      if (first === "move") { a.send(); b.send(); } else { b.send(); a.send(); }
      deliver();
      for (const e of [ea, eb]) {
        assert.equal(e.view.state.doc.toString(), "Two!\nOne\nThree", first);
        e.check();
      }
    }
  });

  it("finds a move past lines whose text repeats at its edges, and shows where their formatting went", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "x\nY\nx\nZ");
    a.doc.state.body.format(0, 1, "bold", true);
    const e = editor(t, a.doc);
    // The first two lines go to the end; the first line still reads "x", so the change starts later.
    e.edit({ changes: { from: 2, to: 7, insert: "Z\nx\nY" }, selection: { anchor: 6 }, userEvent: "move.line" });
    assert.equal(copied(a.outbox)?.trim(), "x\nY");
    await settle();
    e.check();
    assert.deepEqual(marks(e.view), [[4, 5, { bold: true }]]);
  });

  it("moves the twin the selection is in, when the move reaches past a repeated line", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "x\ny\nx");
    a.doc.state.body.format(0, 1, "bold", true);
    const e = editor(t, a.doc);
    // The bold first line goes to the end and stays selected. The last lines read "x" before and after.
    e.edit({ changes: [{ from: 0, to: 2 }, { from: 5, insert: "\nx" }], selection: { anchor: 4, head: 5 }, userEvent: "move.drop" });
    assert.equal(copied(a.outbox), "\nx");
    await settle();
    e.check();
    assert.deepEqual(marks(e.view), [[4, 5, { bold: true }]]);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "y\nx\n" }, { insert: "x", attributes: { bold: true } }]);
  });

  it("moves a line among lines with the same text, which leaves the text as it was", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "x\n\n\ny");
    a.doc.state.body.format(1, 3, "italic", true);
    const e = editor(t, a.doc);
    // The second line, empty, dropped before the fourth: the third, empty too, takes its place.
    drop(e, 2, 3, 4);
    assert.equal(copied(a.outbox), "\n");
    await settle();
    e.check();
    assert.deepEqual(marks(e.view), [[1, 4, { italic: true }]]);
  });

  it("moves the image of a line dropped past a line with the same text", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "y");
    a.doc.state.body.insertEmbed(1, "image", "a.png");
    a.doc.state.body.insert(2, "\ny");
    a.doc.state.body.insertEmbed(4, "image", "b.png");
    a.doc.state.body.insert(5, "\nz");
    const e = editor(t, a.doc);
    // The second line goes to the top, with its own image.
    drop(e, 3, 6, 0);
    assert.equal(copied(a.outbox), "y\n", "the text, and the image as an embed");
    await settle();
    e.check();
    assert.deepEqual(a.doc.state.body.toDelta(), [
      { insert: "y" }, { insert: { image: "b.png" } }, { insert: "\ny" }, { insert: { image: "a.png" } }, { insert: "\nz" },
    ]);
  });

  it("writes no move for lines with the same text that the editor rewrote in place", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "x\nx\nx");
    a.doc.state.body.format(0, 1, "bold", true);
    const e = editor(t, a.doc);
    const sent = a.outbox.length;
    e.edit({ changes: { from: 0, to: 3, insert: "x\nx" } });
    assert.equal(a.outbox.length, sent, "nothing to write");
    await settle();
    e.check();
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "x", attributes: { bold: true } }, { insert: "\nx\nx" }]);
  });

  it("keeps the formatting of text the editor replaced with the same text", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insertEmbed(0, "image", "a.png");
    a.doc.state.body.insert(1, "\nb");
    a.doc.state.body.insertEmbed(3, "image", "c.png");
    a.doc.state.body.format(2, 1, "bold", true);
    a.doc.state.body.formatBlocks(2, 0, "heading", 1);
    const e = editor(t, a.doc);
    const before = textFormatting(e.view.state), sent = a.outbox.length;
    e.edit({ changes: { from: 0, to: 4, insert: "\ufffc\nb\ufffc" } });
    assert.equal(a.outbox.length, sent, "nothing to write");
    await settle();
    assert.deepEqual(textFormatting(e.view.state), before);
  });

  it("keeps the marks, images and line attributes of text dropped within lines", async (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.transact(() => {
      a.doc.state.body.insert(0, "x bold y z");
      a.doc.state.body.format(2, 4, "bold", true);
    });
    const history: UndoManager = createUndoManager(a.doc);
    t.after(() => { history.destroy(); });
    const e = editor(t, a.doc, { history });
    // Bold dropped at the end, then plain text dropped at the end of the bold run, which typing there would join.
    drop(e, 2, 6, 10);
    assert.equal(a.doc.state.body.toString(), "x  y zbold");
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "x  y z" }, { insert: "bold", attributes: { bold: true } }]);
    history.stopCapturing();
    drop(e, 3, 5, 10);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "x  z" }, { insert: "bold", attributes: { bold: true } }, { insert: "y " }]);
    await settle();
    e.check();
    assert.deepEqual(marks(e.view), [[4, 8, { bold: true }]]);
    // Each drop undoes in one step.
    assert.equal(undo(history)(e.view), true);
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "x  y zbold");
    assert.deepEqual(marks(e.view), [[6, 10, { bold: true }]]);
    assert.equal(undo(history)(e.view), true);
    await settle();
    e.check();
    assert.equal(a.doc.state.body.toString(), "x bold y z");
    assert.deepEqual(marks(e.view), [[2, 6, { bold: true }]]);
    // An image and a line break with its heading, dropped into another line.
    const b = writer();
    b.doc.transact(() => {
      b.doc.state.body.insert(0, "ab\ncd\nef");
      b.doc.state.body.insertEmbed(1, "image", { src: "a.png" });
      b.doc.state.body.formatBlocks(4, 0, "heading", 1);
    });
    const f = editor(t, b.doc);
    drop(f, 1, 5, 8);
    assert.equal(b.doc.state.body.toString(), "ad\ne\ufffcb\ncf");
    assert.deepEqual(b.doc.state.body.embedAt(4), { image: { src: "a.png" } });
    assert.deepEqual(b.doc.state.body.blocks().map(({ attributes }) => attributes), [{}, {}, { heading: 1 }]);
    await settle();
    f.check();
    assert.deepEqual(lines(f.view), [[7, { heading: 1 }]]);
    assert.deepEqual(textFormatting(f.view.state).embeds.map(({ from }) => from), [4]);
    // Linked images dropped where the Text had the same before: its event shows no change there.
    const c = writer();
    c.doc.transact(() => {
      c.doc.state.body.insert(0, "ab\nc");
      for (const [at, src] of [[4, "6.png"], [5, "17.png"], [6, "19.png"]] as const) c.doc.state.body.insertEmbed(at, "image", { src });
      c.doc.state.body.format(4, 2, "link", "https://example.com");
    });
    const g = editor(t, c.doc);
    drop(g, 1, 6, 7);
    await settle();
    g.check();
    assert.deepEqual(marks(g.view), [[5, 7, { link: "https://example.com" }]]);
  });

  it("writes typing, a dropped run of text and rewritten lines as before", (t) => {
    const { writer } = moveNetwork();
    const a = writer();
    a.doc.state.body.insert(0, "One\nTwo");
    const e = editor(t, a.doc);
    e.edit({ changes: { from: 7, insert: "s" } });
    assert.equal(copied(a.outbox), undefined);
    drop(e, 4, 6, 0);
    assert.equal(a.doc.state.body.toString(), "TwOne\nos");
    assert.equal(copied(a.outbox), undefined);
    // The same lines, one of them changed.
    e.edit({ changes: { from: 0, to: 8, insert: "os\nTwOnf" } });
    assert.equal(a.doc.state.body.toString(), "os\nTwOnf");
    assert.equal(copied(a.outbox), undefined);
    e.check();
  });
});
