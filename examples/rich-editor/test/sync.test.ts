import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Window } from "happy-dom";
import { toggleMark } from "prosemirror-commands";
import { wrapInList } from "prosemirror-schema-list";
import { NodeSelection, TextSelection } from "prosemirror-state";
import { goToNextCell } from "prosemirror-tables";
import { createUndoManager } from "@articollab/core";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { selectionOf, selectionSchema } from "../../shared/presence.js";
import { readDocumentId } from "../../shared/writer-store.js";
import { Note, REMOVED_IMAGE } from "../schema.js";
import { startRichEditorServer } from "../server.ts";

// A DOM for the editors; prosemirror-view reads it when editor.js loads it.
const window = new Window();
Object.assign(globalThis, { window, document: window.document });
const { createRichEditor } = await import("../editor.js");
const { editorSchema } = await import("../editor-schema.js");

/** Waits for `condition` with real timers: writers synchronize on their own. */
async function until(condition: () => boolean, what: string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function host(t: TestContext) {
  const started = await startRichEditorServer();
  const cleanups: (() => void)[] = [];
  t.after(async () => { for (const cleanup of cleanups) cleanup(); await started.close(); });
  async function writer() {
    const sync = await connectSync(Note, { pollInterval: 0, presence: { schema: selectionSchema },
      transport: createWebSocketTransport({ url: started.url.replace("http:", "ws:") + "/sync/socket" }) });
    const history = createUndoManager(sync.doc);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
    const editor = createRichEditor(window.document.createElement("div") as unknown as HTMLElement, sync.doc, {
      label: "Writer text", history, canEdit: () => true, onError(error) { throw error; },
      onChange() {}, onCommand() {}, onUnsentComposition() {},
    });
    editor.setReadOnly(false);
    cleanups.push(() => { editor.destroy(); history.destroy(); sync.close(); });
    const view = editor.view;
    return { sync, view, editor, history, run: (command: import("prosemirror-state").Command) => command(view.state, (tr) => { view.dispatch(tr); }) };
  }
  return { url: started.url, writer };
}

describe("Rich text example host", () => {
  it("serves the page and every module its import map names, and nothing else", async (t) => {
    const { url } = await host(t);
    const html = await (await fetch(url)).text();
    assert.equal(html, readFileSync(new URL("../index.html", import.meta.url), "utf8"));
    const match = /<script type="importmap">\s*([\s\S]*?)\s*<\/script>/.exec(html);
    assert.ok(match);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This example's fixed import map; every target is fetched below.
    const map = JSON.parse(match[1]!) as { imports: Record<string, string> };
    for (const route of [...Object.values(map.imports), "/dist/sync/index.js", "/dist/prosemirror/sync.js", "/rich-editor/page.js",
      "/rich-editor/editor.js", "/rich-editor/editor-schema.js", "/rich-editor/schema.js", "/rich-editor/proposal-panel.js", "/shared/sync-ui.js", "/shared/presence.js", "/shared/writer-store.js"]) {
      const asset = await fetch(url + route);
      assert.equal(asset.status, 200, route);
      assert.equal(asset.headers.get("Content-Type"), "text/javascript; charset=utf-8");
      assert.ok((await asset.text()).length > 0);
    }
    for (const route of ["/server.ts", "/package.json", "/rich-editor/server.ts", "/rich-editor/binding.js",
      "/node_modules/prosemirror-model/dist/index.js"]) {
      const asset = await fetch(url + route); assert.equal(asset.status, 404, route); await asset.text();
    }
  });

  it("reports a stable document ID for each host without caching it", async (t) => {
    const { url } = await host(t);
    const response = await fetch(url + "/document");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const documentId = await readDocumentId(url);
    assert.deepEqual(await response.json(), { documentId });
    const other = await host(t);
    assert.notEqual(await readDocumentId(other.url), documentId);
  });

  it("keeps two writers' editors identical over WebSockets, and drops unsafe links", async (t) => {
    const { writer } = await host(t);
    const a = await writer(), b = await writer();
    a.view.dispatch(a.view.state.tr.insertText("Shopping"));
    a.run(wrapInList(editorSchema.nodes.bullet_list!));
    await until(() => b.view.state.doc.firstChild?.type.name === "bullet_list" &&
      b.sync.doc.state.body.toString() === "Shopping", "B to see A's list");
    b.view.dispatch(b.view.state.tr.setSelection(TextSelection.create(b.view.state.doc, 3, 11)));
    b.run(toggleMark(editorSchema.marks.link!, { href: "javascript:alert(1)" }));
    b.run(toggleMark(editorSchema.marks.strong!));
    await until(() => JSON.stringify(a.view.state.doc.toJSON()) === JSON.stringify(b.view.state.doc.toJSON()) &&
      a.view.state.doc.rangeHasMark(3, 11, editorSchema.marks.strong!), "both to converge");
    assert.equal(b.view.state.doc.rangeHasMark(3, 11, editorSchema.marks.link!), false);
    assert.deepEqual(a.sync.doc.state.body.blocks().map(({ attributes }) => attributes), [{ list: "bullet" }]);
  });

  it("shares images, describes one with a new value of its element, and empties an unsafe one", async (t) => {
    const { writer } = await host(t);
    const a = await writer(), b = await writer();
    const json = (view: typeof a.view) => JSON.stringify(view.state.doc.toJSON());
    a.view.dispatch(a.view.state.tr.insertText("Cats "));
    assert.equal(a.editor.insertImage("https://example.com/cat.png"), true);
    await until(() => json(b.view) === json(a.view), "B to see A's image");
    assert.deepEqual(b.sync.doc.state.body.embedAt(5), { image: { src: "https://example.com/cat.png" } });

    const sent: string[] = [];
    b.sync.doc.on("change", (event) => { if (event.origin === "local") sent.push(...event.batch.operations.map(({ type }) => type)); });
    b.view.dispatch(b.view.state.tr.setSelection(NodeSelection.create(b.view.state.doc, 6)));
    assert.deepEqual(b.editor.selectedImage()?.src, "https://example.com/cat.png");
    assert.equal(b.editor.describeImage("A cat"), true);
    assert.deepEqual(sent, ["text/set"]);
    await until(() => a.view.state.doc.firstChild?.child(1).attrs.alt === "A cat", "A to see the description");

    // The server keeps the place of an image it refuses, empty.
    a.view.dispatch(a.view.state.tr.setSelection(TextSelection.atEnd(a.view.state.doc)));
    assert.equal(a.editor.insertImage("data:image/png;base64,AAAA"), true);
    await until(() => b.sync.doc.state.body.length === 7 && json(b.view) === json(a.view), "both to converge");
    assert.deepEqual(a.sync.doc.state.body.embedAt(6), { image: REMOVED_IMAGE });
  });

  it("shares a horizontal rule as a line of its own, which the server keeps", async (t) => {
    const { writer } = await host(t);
    const a = await writer(), b = await writer();
    a.view.dispatch(a.view.state.tr.insertText("abovebelow"));
    a.view.dispatch(a.view.state.tr.setSelection(TextSelection.create(a.view.state.doc, 6)));
    assert.equal(a.editor.run("rule"), true);
    assert.equal(a.sync.doc.state.body.toString(), "above\n\uFFFC\nbelow");
    await until(() => b.view.state.doc.childCount === 3 && b.view.state.doc.child(1).type.name === "horizontal_rule", "B to see the rule");
    assert.deepEqual(b.sync.doc.state.body.embedAt(6), { rule: {} });
  });

  it("leaves a paragraph below a table in an empty editor and undoes both together", async (t) => {
    const { writer } = await host(t);
    const a = await writer(), b = await writer();
    const empty = a.view.state.doc;
    assert.ok(a.editor.run("table"));
    assert.ok(a.editor.inTable());
    await until(() => b.view.state.doc.firstChild?.type.name === "table", "B to see the table");
    for (const { view } of [a, b]) {
      assert.deepEqual(view.state.doc.children.map(node => node.type.name), ["table", "paragraph"]);
    }
    assert.ok(a.history.undo());
    await until(() => b.view.state.doc.childCount === 1, "B to see the undo");
    for (const { view } of [a, b]) assert.ok(view.state.doc.eq(empty));
  });

  it("shares a table: a row moves with what another writer types in it, and Undo takes back only one's own", async (t) => {
    const { writer } = await host(t);
    const a = await writer(), b = await writer();
    const cells = ({ view }: typeof a) => {
      const rows: string[][] = [];
      view.state.doc.descendants((node) => {
        if (node.type.spec.tableRole !== "row") return true;
        rows.push(node.children.map((cell) => cell.textContent));
        return false;
      });
      return rows;
    };
    const both = (rows: string[][]) => until(() => [a, b].every((each) => JSON.stringify(cells(each)) === JSON.stringify(rows)), JSON.stringify(rows));
    /** Types at the start of the caret's cell, then goes to the next cell. */
    const type = ({ view, editor }: typeof a, value: string) => {
      view.dispatch(view.state.tr.insertText(value));
      assert.equal(editor.inTable(), true);
      goToNextCell(1)(view.state, (tr) => { view.dispatch(tr); });
    };
    a.view.dispatch(a.view.state.tr.insertText("beforeafter"));
    a.view.dispatch(a.view.state.tr.setSelection(TextSelection.create(a.view.state.doc, 7)));
    assert.equal(a.editor.run("table"), true);
    assert.equal(a.editor.run("table"), false, "no table in a cell");
    for (const value of ["Item", "Price", "", "Tea", "3", "", "Rice", "5"]) type(a, value);
    await both([["Item", "Price", ""], ["Tea", "3", ""], ["Rice", "5", ""]]);
    assert.deepEqual(b.view.state.doc.children.map(({ type: { name } }) => name), ["paragraph", "table", "paragraph"]);

    // A is in the last row. B types in it while A moves it up.
    let rice = -1;
    b.view.state.doc.descendants((node, position) => { if (node.text === "Rice") rice = position; });
    assert.ok(rice > 0);
    b.view.dispatch(b.view.state.tr.insertText("Brown ", rice));
    a.history.stopCapturing(); // The test types and moves at once: keep the move a step of its own.
    assert.equal(a.editor.run("rowUp"), true);
    await both([["Item", "Price", ""], ["Brown Rice", "5", ""], ["Tea", "3", ""]]);
    a.history.undo();
    await both([["Item", "Price", ""], ["Tea", "3", ""], ["Brown Rice", "5", ""]]);

    // Cells hold images, and the server drops unsafe links in them too.
    b.view.dispatch(b.view.state.tr.setSelection(TextSelection.create(b.view.state.doc, rice, rice + 4)));
    b.run(toggleMark(editorSchema.marks.link!, { href: "javascript:alert(1)" }));
    b.run(toggleMark(editorSchema.marks.strong!));
    b.view.dispatch(b.view.state.tr.setSelection(TextSelection.create(b.view.state.doc, rice)));
    assert.equal(b.editor.insertImage("https://example.com/rice.png"), true);
    await until(() => JSON.stringify(a.view.state.doc) === JSON.stringify(b.view.state.doc) &&
      JSON.stringify(a.view.state.doc).includes("rice.png") && JSON.stringify(a.view.state.doc).includes("strong"), "both to converge");
    assert.equal(JSON.stringify(a.view.state.doc).includes("javascript:"), false);

    // A caret in a cell is shared with its cell.
    b.view.dispatch(b.view.state.tr.setSelection(TextSelection.create(b.view.state.doc, rice)));
    const cursor = b.editor.selectionCursors();
    assert.ok(cursor?.cell !== undefined);
    b.sync.presence.set({ selection: cursor });
    await until(() => a.sync.presence.peers.size === 1, "A to see B's caret");
    assert.equal(selectionOf([...a.sync.presence.peers.values()][0]!)?.cell, cursor.cell);
  });

  it("imports without DOM, fetch or listening side effects", async () => {
    const modules = ["server.ts", "page.js", "schema.js", "proposal.ts", "proposal-panel.js"];
    const script = `
      const { Server } = await import("node:http");
      Server.prototype.listen = () => { throw new Error("Unexpected listen"); };
      globalThis.fetch = () => { throw new Error("Unexpected fetch"); };
      Object.defineProperty(globalThis, "document", { get() { throw new Error("Unexpected DOM access"); } });
      for (const url of ${JSON.stringify(modules.map((name) => new URL("../" + name, import.meta.url).href))}) await import(url);
    `;
    await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script]);
  });
});
