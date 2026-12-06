import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Window } from "happy-dom";
import { createServer } from "@articollab/core";
import { notePolicy, Note, REMOVED_IMAGE } from "../schema.js";
import { startTiptapServer } from "../server.ts";

// A DOM for React, Tiptap and ProseMirror, and the flag that lets act() flush updates.
const window = new Window();
Object.assign(globalThis, { window, document: window.document, KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window) });
const { act } = await import("react");
const { mountEditors } = await import("../page.js");
// happy-dom's classes, typed as the DOM's: the page only sees the DOM's.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements these DOM classes.
const dom = window as unknown as {
  HTMLElement: typeof HTMLElement; HTMLSelectElement: typeof HTMLSelectElement; HTMLTextAreaElement: typeof HTMLTextAreaElement;
  HTMLInputElement: typeof HTMLInputElement; Event: typeof Event;
};

/** Types into a React text field, as the browser would. */
function fill(field: Element | null, value: string) {
  assert.ok(field instanceof dom.HTMLTextAreaElement || field instanceof dom.HTMLInputElement, "a text field");
  const prototype = field instanceof dom.HTMLTextAreaElement ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new dom.Event("input", { bubbles: true }));
  });
}

type Editor = import("@tiptap/core").Editor;

/** Waits for `condition`, letting React and the network run in between. */
async function until(condition: () => boolean, what: string, detail?: () => string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}${detail === undefined ? "" : ": " + detail()}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

/** The page with both writers, served by a fresh host. */
async function page(t: TestContext) {
  const server = createServer(Note, { resolve: notePolicy });
  const host = await startTiptapServer(server);
  const root = document.createElement("div");
  document.body.append(root);
  const mounted = await act(() => mountEditors(root, host.url));
  t.after(async () => { act(() => { mounted.destroy(); }); root.remove(); await host.close(); });
  const pane = (label: string) => {
    const element = root.querySelector(`[aria-label="${label}"]`);
    assert.ok(element !== null, label);
    return element;
  };
  /** The Tiptap editor a pane shows: Tiptap keeps it on the editor's element. */
  const editor = (label: string): Editor => {
    const element = pane(label).querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror");
    assert.ok(element?.editor !== undefined, label + " editor");
    return element.editor;
  };
  const button = (label: string, name: string) => {
    const found = [...pane(label).querySelectorAll("button")].find((element) => element.textContent === name);
    assert.ok(found instanceof dom.HTMLElement, name);
    return found;
  };
  const html = (label: string) => editor(label).getHTML();
  return { server, mounted, pane, editor, button, html };
}

describe("Tiptap React example", { timeout: 30_000 }, () => {
  it("serves the page and its own modules, and nothing else", async (t) => {
    const host = await startTiptapServer();
    t.after(() => host.close());
    const html = await (await fetch(host.url)).text();
    assert.equal(html, readFileSync(new URL("../index.html", import.meta.url), "utf8"));
    const match = /<script type="importmap">\s*([\s\S]*?)\s*<\/script>/.exec(html);
    assert.ok(match);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This example's fixed import map.
    const map = JSON.parse(match[1]!) as { imports: Record<string, string> };
    const local = Object.values(map.imports).filter((target) => target.startsWith("/"));
    for (const route of [...local, "/tiptap-react/page.js", "/tiptap-react/app.js", "/tiptap-react/schema.js", "/shared/sync-ui.js",
      "/shared/presence.js", "/dist/prosemirror/sync.js"]) {
      const asset = await fetch(host.url + route);
      assert.equal(asset.status, 200, route);
      assert.equal(asset.headers.get("Content-Type"), "text/javascript; charset=utf-8");
      await asset.text();
    }
    // React, Tiptap and ProseMirror come from one CDN, pinned, so the page loads one ProseMirror.
    for (const [name, target] of Object.entries(map.imports)) {
      if (!target.startsWith("/")) assert.match(target, /^https:\/\/esm\.sh\/(@[a-z]+\/)?[a-z-]+@\d+\.\d+\.\d+/, name);
    }
    // esm.sh resolves the version ranges inside Tiptap to the latest ProseMirror: every module that loads ProseMirror
    // leaves it to this map, so the page, Tiptap and @articollab/prosemirror share one copy.
    const prosemirror = ["prosemirror-model", "prosemirror-state", "prosemirror-transform", "prosemirror-view"];
    for (const [name, target] of Object.entries(map.imports)) {
      if (!name.startsWith("@tiptap/") && !name.startsWith("prosemirror-")) continue;
      const external = new URL(target).searchParams.get("external")?.split(",") ?? [];
      for (const each of prosemirror) if (each !== name) assert.ok(external.includes(each), name + " leaves " + each + " to the map");
    }
    for (const each of prosemirror) assert.match(map.imports[each] ?? "", /^https:\/\/esm\.sh\//, each);
    for (const route of ["/server.ts", "/package.json", "/tiptap-react/server.ts", "/node_modules/@tiptap/core/dist/index.js"]) {
      const asset = await fetch(host.url + route); assert.equal(asset.status, 404, route); await asset.text();
    }
  });

  it("keeps two writers' editors identical over WebSockets, drops unsafe links, and undoes this writer's edits", async (t) => {
    const { server, editor, button, html, pane } = await page(t);
    const a = () => editor("Writer A"), b = () => editor("Writer B");
    await until(() => pane("Writer A").querySelector(".badge")?.textContent === "Live" &&
      pane("Writer B").querySelector(".badge")?.textContent === "Live", "both writers to connect");
    act(() => { a().commands.insertContent("Shopping"); });
    act(() => { a().commands.selectAll(); });
    act(() => { button("Writer A", "B").click(); });
    act(() => { a().commands.setTextSelection(a().state.doc.content.size); });
    act(() => { a().commands.enter(); a().commands.insertContent("milk"); });
    act(() => { button("Writer A", "• List").click(); });
    await until(() => html("Writer B") === html("Writer A") && html("Writer B").includes("<ul>"), "B to see A's list", () => html("Writer A") + " / " + html("Writer B"));
    assert.equal(html("Writer B"), "<p><strong>Shopping</strong></p><ul><li><p>milk</p></li></ul>");

    // A code block with a language, from B.
    act(() => { b().commands.setTextSelection(b().state.doc.content.size); b().commands.enter(); });
    act(() => { b().commands.liftListItem("listItem"); b().commands.insertContent("let x = 1;"); });
    const language = pane("Writer B").querySelector(".language");
    assert.ok(language instanceof dom.HTMLSelectElement);
    act(() => {
      Object.getOwnPropertyDescriptor(dom.HTMLSelectElement.prototype, "value")?.set?.call(language, "js");
      language.dispatchEvent(new dom.Event("change", { bubbles: true }));
    });
    await until(() => html("Writer A").includes('<pre><code class="language-js">let x = 1;</code></pre>'), "A to see B's code block");

    // Tiptap's setLink refuses an unsafe address, but any writer can send one: it disappears once the server drops it.
    act(() => { b().commands.setTextSelection({ from: 1, to: 9 }); });
    assert.equal(b().commands.setLink({ href: "javascript:alert(1)" }), false);
    act(() => { b().commands.setMark("link", { href: "javascript:alert(1)" }); });
    assert.ok(html("Writer B").includes("<a "));
    await until(() => !html("Writer B").includes("<a ") && html("Writer A") === html("Writer B"), "the link to go");

    // Undo takes back only A's last edit; B's code block stays.
    const undo = button("Writer A", "Undo");
    assert.equal(undo.hasAttribute("disabled"), false);
    let milk = 0;
    a().state.doc.descendants((node, position) => { if (node.text === "milk") milk = position + node.nodeSize; });
    act(() => { a().commands.setTextSelection(milk); a().commands.insertContent("!"); });
    await until(() => html("Writer B").includes("milk!"), "B to see the exclamation mark");
    await new Promise((resolve) => setTimeout(resolve, 600)); // Past captureTimeout: "!" is its own step.
    act(() => { undo.click(); });
    await until(() => !html("Writer B").includes("milk!") && html("Writer A") === html("Writer B"), "the undo to reach B");
    assert.ok(html("Writer A").includes("language-js"));
    assert.ok((server.commitsSince(0) ?? []).length > 0);
  });

  it("shares a horizontal rule as a line of its own, which the server keeps", async (t) => {
    const { mounted, editor, button, html, pane } = await page(t);
    const a = () => editor("Writer A");
    await until(() => pane("Writer A").querySelector(".badge")?.textContent === "Live" &&
      pane("Writer B").querySelector(".badge")?.textContent === "Live", "both writers to connect");
    act(() => { a().commands.insertContent("above"); });
    act(() => { button("Writer A", "Rule").click(); });
    act(() => { a().commands.insertContent("below"); });
    await until(() => html("Writer B") === html("Writer A") && html("Writer B").includes("<hr>"), "B to see the rule",
      () => html("Writer A") + " / " + html("Writer B"));
    assert.equal(html("Writer B"), "<p>above</p><hr><p>below</p>");
    const body = mounted.writers[1]!.sync.doc.state.body;
    assert.equal(body.toString(), "above\n\uFFFC\nbelow");
    assert.deepEqual(body.embedAt(6), { rule: {} });
  });

  it("shares a task list, and checks a task with its box in either writer", async (t) => {
    const { mounted, editor, button, pane } = await page(t);
    const a = () => editor("Writer A");
    await until(() => pane("Writer A").querySelector(".badge")?.textContent === "Live" &&
      pane("Writer B").querySelector(".badge")?.textContent === "Live", "both writers to connect");
    act(() => { a().commands.insertContent("buy milk"); });
    act(() => { button("Writer A", "☐ Tasks").click(); });
    act(() => { a().commands.splitListItem("taskItem"); });
    act(() => { a().commands.insertContent("post letter"); });
    act(() => { a().commands.sinkListItem("taskItem"); });
    const boxes = (label: string) => [...pane(label).querySelectorAll<HTMLInputElement>('.rich-text input[type="checkbox"]')];
    const body = (index: number) => mounted.writers[index]!.sync.doc.state.body;
    const lines = (index: number) => body(index).blocks().map(({ attributes }) => attributes);
    await until(() => boxes("Writer B").length === 2, "B to see two tasks");
    act(() => { boxes("Writer B")[1]!.click(); });
    await until(() => boxes("Writer A")[1]?.checked === true, "A to see the check");
    assert.equal(boxes("Writer A")[0]!.checked, false);
    assert.deepEqual(lines(0), [{ list: "task" }, { checked: true, indent: 1, list: "task" }]);
    act(() => { boxes("Writer A")[1]!.click(); });
    await until(() => boxes("Writer B")[1]?.checked === false, "B to see the uncheck");
    assert.deepEqual(lines(1), [{ list: "task" }, { indent: 1, list: "task" }]);
    assert.equal(body(1).toString(), "buy milk\npost letter");
  });

  it("shares inline images, describes one with a new value of its element, and empties an unsafe one", async (t) => {
    const { mounted, editor, button, html, pane } = await page(t);
    const a = () => editor("Writer A"), b = () => editor("Writer B");
    await until(() => pane("Writer A").querySelector(".badge")?.textContent === "Live" &&
      pane("Writer B").querySelector(".badge")?.textContent === "Live", "both writers to connect");
    const answers: string[] = [];
    Object.assign(globalThis, { prompt: () => answers.shift() ?? null });
    t.after(() => { Reflect.deleteProperty(globalThis, "prompt"); });
    act(() => { a().commands.insertContent("Cats "); });
    answers.push("https://example.com/cat.png");
    act(() => { button("Writer A", "Image").click(); });
    await until(() => html("Writer B") === html("Writer A") && html("Writer B").includes("<img"), "B to see A's image");
    assert.equal(html("Writer B"), '<p>Cats <img src="https://example.com/cat.png"></p>');

    // With the image selected, Image asks for its description.
    const sent: string[] = [];
    const doc = mounted.writers[1]!.sync.doc;
    doc.on("change", (event) => { if (event.origin === "local") sent.push(...event.batch.operations.map(({ type }) => type)); });
    act(() => { b().commands.setNodeSelection(6); });
    answers.push("A cat");
    act(() => { button("Writer B", "Image").click(); });
    assert.deepEqual(sent, ["text/set"]);
    await until(() => html("Writer A").includes('alt="A cat"'), "A to see the description");

    // The server keeps the place of an image it refuses, empty.
    act(() => { a().commands.setTextSelection(a().state.doc.content.size); a().commands.setImage({ src: "data:image/png;base64,AAAA" }); });
    await until(() => doc.state.body.length === 7 && html("Writer A") === html("Writer B"), "both to converge");
    assert.deepEqual(doc.state.body.embedAt(6), { image: REMOVED_IMAGE });
  });

  it("comments on text: the highlight follows it, replies reach both writers, and a thread outlives its text", async (t) => {
    const { mounted, editor, button, pane } = await page(t);
    const a = () => editor("Writer A"), b = () => editor("Writer B");
    await until(() => pane("Writer A").querySelector(".badge")?.textContent === "Live" &&
      pane("Writer B").querySelector(".badge")?.textContent === "Live", "both writers to connect");
    const highlighted = (label: string) => [...pane(label).querySelectorAll(".ProseMirror .comment")].map((element) => element.textContent).join("|");
    const threads = (label: string) => [...pane(label).querySelectorAll(".thread")];
    act(() => { a().commands.insertContent("The meeting is on Friday."); });
    await until(() => b().getText() === "The meeting is on Friday.", "B to see the text");

    // A selects "Friday" and starts a thread.
    act(() => { a().commands.setTextSelection({ from: 19, to: 25 }); });
    act(() => { button("Writer A", "Comment").click(); });
    fill(pane("Writer A").querySelector("textarea"), "Can we make it Monday?");
    act(() => { button("Writer A", "Post").click(); });
    await until(() => highlighted("Writer B") === "Friday" && threads("Writer B").length === 1, "B to see the thread",
      () => highlighted("Writer B") + " / " + String(threads("Writer B").length));
    assert.equal(threads("Writer B")[0]?.querySelector("blockquote")?.textContent, "Friday");
    assert.match(threads("Writer B")[0]?.textContent ?? "", /Writer A Can we make it Monday\?/);
    assert.equal(highlighted("Writer A"), "Friday");

    // B types right before "Friday": the highlight stays on it.
    act(() => { b().commands.setTextSelection(19); b().commands.insertContent("next "); });
    await until(() => a().getText() === "The meeting is on next Friday.", "A to see B's edit");
    assert.equal(highlighted("Writer A"), "Friday");

    // B replies.
    fill(threads("Writer B")[0]!.querySelector("input"), "Monday works.");
    act(() => { [...threads("Writer B")[0]!.querySelectorAll("button")].find((each) => each.textContent === "Reply")?.click(); });
    await until(() => (threads("Writer A")[0]?.textContent ?? "").includes("Writer B Monday works."), "A to see the reply");

    // Clicking the commented text in B shows its thread as active.
    act(() => { b().commands.setTextSelection(28); });
    await until(() => threads("Writer B")[0]?.getAttribute("data-active") === "true", "B's thread to become active");
    assert.match(pane("Writer B").querySelector(".ProseMirror .comment")?.className ?? "", /comment-active/);

    // A deletes "Friday": the thread stays, under "Original text deleted", with its quote.
    act(() => { a().commands.setTextSelection({ from: 24, to: 30 }); a().commands.deleteSelection(); });
    await until(() => highlighted("Writer B") === "" && (pane("Writer B").querySelector(".comments h4")?.textContent ?? "") === "Original text deleted",
      "the thread to lose its text");
    assert.equal(threads("Writer B")[0]?.querySelector("blockquote")?.textContent, "Friday");
    assert.equal([...threads("Writer B")[0]!.querySelectorAll("button")].some((each) => each.textContent === "Attach to selection"), false,
      "only its author can move it");

    // A attaches it to "meeting".
    act(() => { a().commands.setTextSelection({ from: 5, to: 12 }); });
    act(() => { [...threads("Writer A")[0]!.querySelectorAll("button")].find((each) => each.textContent === "Attach to selection")?.click(); });
    await until(() => highlighted("Writer B") === "meeting", "B to see the thread on meeting");

    // B resolves it: the highlight goes, and the thread folds away in both.
    act(() => { [...threads("Writer B")[0]!.querySelectorAll("button")].find((each) => each.textContent === "Resolve")?.click(); });
    await until(() => highlighted("Writer A") === "" && pane("Writer A").querySelector(".comments summary")?.textContent === "Resolved (1)",
      "A to see it resolved");
    const doc = mounted.writers[0]!.sync.doc;
    assert.equal(Object.values(doc.state.threads.toObject()).length, 1);
    assert.equal(Object.values(doc.state.comments.toObject()).length, 2);
  });

  it("imports its host and page without DOM, fetch or listening side effects", async () => {
    const modules = ["server.ts", "page.js", "schema.js"];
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
