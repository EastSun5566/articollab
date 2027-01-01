import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Window } from "happy-dom";
import { act } from "react";
import { mountTodos } from "../page.js";
import { startTodoServer } from "../server.ts";
import { createSessions } from "../auth.ts";

// A DOM for react-dom, and the flag that lets act() flush updates.
const window = new Window();
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
// happy-dom's classes, typed as the DOM's: the page only sees the DOM's.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements these DOM classes.
const dom = window as unknown as { Event: typeof Event; FocusEvent: typeof FocusEvent; HTMLInputElement: typeof HTMLInputElement; HTMLElement: typeof HTMLElement };

/** Types into an input the way a browser does, so React sees the change. */
function type(input: Element | null | undefined, value: string) {
  assert.ok(input instanceof dom.HTMLInputElement);
  act(() => {
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }));
  });
}

function click(element: Element | null | undefined) {
  assert.ok(element instanceof dom.HTMLElement);
  act(() => { element.click(); });
}

/** A batch that renames the list. */
const rename = (clientId: string, seq = 1) => ({ clientId, seq, baseSeq: 0, operations: [{ type: "value/set", path: "title", value: `Title ${seq}` }] });

/** Waits for `condition`, letting React and the network run in between. */
async function until(condition: () => boolean, what: string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

/** The page with both writers on one list, served by a fresh host or `existing`. */
async function page(t: TestContext, { list = "groceries", existing }: { list?: string; existing?: Awaited<ReturnType<typeof startTodoServer>> } = {}) {
  const host = existing ?? await startTodoServer();
  const root = document.createElement("div");
  document.body.append(root);
  const mounted = await act(() => mountTodos(root, host.url, list));
  let unmounted = false;
  const unmount = () => { if (!unmounted) { unmounted = true; act(() => { mounted.destroy(); }); root.remove(); } };
  t.after(async () => { unmount(); if (existing === undefined) await host.close(); });
  const panes = () => [...root.querySelectorAll(".writer")];
  const pane = (index: number) => {
    const element = panes()[index];
    assert.ok(element !== undefined);
    return element;
  };
  const titles = (index: number) => [...pane(index).querySelectorAll<HTMLInputElement>(".item .title")].map((input) => input.value);
  const likes = (index: number) => pane(index).querySelector(".like")?.textContent;
  function add(index: number, title: string) {
    type(pane(index).querySelector(".add input"), title);
    const form = pane(index).querySelector(".add");
    assert.ok(form !== null);
    act(() => { form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })); });
  }
  const button = (index: number, name: string) =>
    [...pane(index).querySelectorAll("button")].find((element) => element.textContent === name || element.getAttribute("aria-label") === name);
  const offline = (index: number) => [...pane(index).querySelectorAll(".controls input")].at(-1);
  return { host, pane, titles, likes, add, button, offline, unmount };
}

describe("React todo example", { timeout: 30_000 }, () => {
  it("serves the page and every local module it imports, and nothing else", async (t) => {
    const host = await startTodoServer();
    t.after(() => host.close());
    const html = await (await fetch(host.url)).text();
    assert.equal(html, readFileSync(new URL("../index.html", import.meta.url), "utf8"));
    for (const route of ["/react-todo/page.js", "/react-todo/app.js", "/react-todo/schema.js", "/shared/sync-ui.js", "/dist/react/index.js",
      "/dist/sync/index.js", "/vendor/articulated/index.js"]) {
      const asset = await fetch(host.url + route);
      assert.equal(asset.status, 200, route);
      assert.equal(asset.headers.get("Content-Type"), "text/javascript; charset=utf-8");
      await asset.text();
    }
    for (const route of ["/server.ts", "/react-todo/server.ts", "/react-todo/auth.ts", "/package.json"]) {
      const asset = await fetch(host.url + route);
      assert.equal(asset.status, 404, route);
      await asset.text();
    }
  });

  it("keeps two writers' lists, likes and presence in step", async (t) => {
    const p = await page(t);
    await until(() => p.pane(1).querySelector(".badge")?.textContent === "Live", "B's push channel");
    p.add(0, "Milk");
    p.add(0, "Eggs");
    await until(() => p.titles(1).join() === "Milk,Eggs", "B to see A's items");
    click(p.pane(1).querySelector("input[type=checkbox]"));
    await until(() => p.pane(0).querySelector(".item.done") !== null, "A to see B tick Milk");
    assert.equal(p.pane(0).querySelector(".summary")?.textContent, "2 items, 1 left");

    // Both like at once: B offline, A online, then B back.
    click(p.offline(1));
    click(p.pane(1).querySelector(".like"));
    click(p.pane(0).querySelector(".like"));
    click(p.offline(1));
    await until(() => p.likes(0) === "👍 2" && p.likes(1) === "👍 2", "both likes to count");
    assert.equal(await p.host.host.use("groceries", (server) => server.snapshot().data.likes), 2);

    // A edits Eggs: B shows who is editing it.
    const eggs = p.pane(0).querySelectorAll(".item .title")[1];
    act(() => { eggs?.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true })); });
    await until(() => p.pane(1).querySelector(".editing")?.textContent === "Writer A (Ana) editing", "B to see A editing");
    act(() => { eggs?.dispatchEvent(new dom.FocusEvent("focusout", { bubbles: true })); });
    await until(() => p.pane(1).querySelector(".editing") === null, "the marker to go");
  });

  it("converges offline edits, and undoes only this writer's own last action", async (t) => {
    const p = await page(t);
    p.add(0, "Milk");
    p.add(0, "Eggs");
    await until(() => p.titles(1).join() === "Milk,Eggs", "B to see the items");
    click(p.offline(1));
    type(p.pane(1).querySelectorAll(".item .title")[1] ?? null, "Eggs (12)");
    click(p.button(0, "Delete Milk"));
    click(p.pane(0).querySelector(".like"));
    click(p.offline(1));
    await until(() => p.titles(0).join() === "Eggs (12)" && p.titles(1).join() === "Eggs (12)", "both to converge");

    // Quick button presses are separate steps: Undo takes back the like, then the deletion.
    click(p.button(0, "Undo"));
    await until(() => p.likes(1) === "👍 0", "the like to be undone");
    assert.equal(p.titles(0).join(), "Eggs (12)");
    click(p.button(0, "Undo"));
    await until(() => p.titles(1).join() === "Milk,Eggs (12)", "Milk to come back, B's rename kept");
    click(p.button(0, "Redo"));
    await until(() => p.titles(1).join() === "Eggs (12)", "redo");
  });

  it("keeps each list its own document, unloads idle lists and opens them again from their store", async (t) => {
    const host = await startTodoServer({ idleTimeout: 50 });
    t.after(() => host.close());
    const groceries = await page(t, { existing: host });
    groceries.add(0, "Milk");
    await until(() => groceries.titles(1).join() === "Milk", "B to see Milk");
    const work = await page(t, { list: "work", existing: host });
    work.add(0, "Report");
    await until(() => work.titles(1).join() === "Report", "B to see Report");
    assert.deepEqual(groceries.titles(0), ["Milk"], "the lists stay apart");
    assert.deepEqual((await (await fetch(host.url + "/lists")).json() as { loaded: string[] }).loaded, ["groceries", "work"]); // oxlint-disable-line typescript/no-unsafe-type-assertion -- The example's own reply.

    // Everyone leaves: the lists unload, then open again from their directories.
    groceries.unmount();
    work.unmount();
    await until(() => host.host.documents.length === 0, "both lists to unload");
    const again = await page(t, { existing: host });
    await until(() => again.titles(0).join() === "Milk", "Milk to come back");
    assert.equal((await fetch(host.url + "/sync/not%20a%20list/commits?since=0&articollab-protocol=5")).status, 404);
  });

  it("refuses requests without a session, edits from read-only users and writer IDs another user opened", async (t) => {
    const host = await startTodoServer();
    t.after(() => host.close());
    const login = async (user: string) => {
      const response = await fetch(host.url + "/login", { method: "POST", body: JSON.stringify({ user }) });
      return { status: response.status, token: response.ok ? ((await response.json()) as { token: string }).token : "" }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The example's own reply.
    };
    const post = (list: string, route: string, body: unknown, token?: string) =>
      fetch(`${host.url}/sync/${list}/${route}?articollab-protocol=5`, {
        method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }) },
      });
    const register = async (list: string, token: string) => {
      const response = await post(list, "clients", {}, token);
      assert.equal(response.status, 201);
      return ((await response.json()) as { clientId: string }).clientId; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's registration reply.
    };

    assert.equal((await login("eve")).status, 400);
    const ana = (await login("ana")).token, ben = (await login("ben")).token, cy = (await login("cy")).token;
    assert.equal((await post("groceries", "clients", {})).status, 403, "no session");
    assert.equal((await post("groceries", "clients", {}, ana.slice(0, -2) + "xx")).status, 403, "a forged signature");

    const anaWriter = await register("groceries", ana);
    assert.equal((await post("groceries", "batches", rename(anaWriter), ben)).status, 403, "Ben using Ana's writer");
    assert.equal((await post("groceries", "presence", { clientId: anaWriter, state: { editing: null } }, ben)).status, 403);
    assert.equal((await post("groceries", "resume", { clientId: anaWriter }, ben)).status, 403, "Ben resuming Ana's writer");
    assert.equal((await post("groceries", "batches", rename(anaWriter), ana)).status, 204);

    // Cy can follow the list but not change it.
    const cyWriter = await register("groceries", cy);
    const refused = await post("groceries", "batches", rename(cyWriter), cy);
    assert.equal(refused.status, 403);
    assert.equal((await refused.json() as { code: string }).code, "read_only"); // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's refusal.
    assert.equal((await fetch(`${host.url}/sync/groceries/commits?since=0&articollab-protocol=5`, { headers: { Authorization: `Bearer ${cy}` } })).status, 200);
    assert.equal((await post("groceries", "resume", { clientId: cyWriter }, cy)).status, 200, "a reader resumes its own writer");

    // A private list is for its owner only, and stays out of /lists.
    await register("private-ana-notes", ana);
    assert.equal((await post("private-ana-notes", "clients", {}, ben)).status, 403);
    assert.deepEqual((await (await fetch(host.url + "/lists")).json() as { loaded: string[] }).loaded, ["groceries"]); // oxlint-disable-line typescript/no-unsafe-type-assertion -- The example's own reply.
  });

  it("keeps serving after a sign-in request is cut off mid-body", async (t) => {
    const host = await startTodoServer();
    t.after(() => host.close());
    const { port } = new URL(host.url);
    const socket = connect(Number(port), "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write("POST /login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"us");
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await fetch(host.url + "/login", { method: "POST", body: JSON.stringify({ user: "ana" }) });
    assert.equal(response.status, 200);
    await response.text();
  });

  it("keeps who opened each writer across a restart", async (t) => {
    const sessions = createSessions();
    const first = await startTodoServer({ sessions });
    const token = sessions.issue("ana");
    const post = (url: string, route: string, body: unknown) => fetch(`${url}/sync/groceries/${route}?articollab-protocol=5`, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    });
    const { clientId } = await (await post(first.url, "clients", {})).json() as { clientId: string }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's registration reply.
    await first.close();
    const second = await startTodoServer({ sessions, directory: first.directory });
    t.after(() => second.close());
    const response = await post(second.url, "batches", { clientId, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "title", value: "Shop" }] });
    assert.equal(response.status, 204);
  });

  it("shows a read-only writer and keeps it in step", async (t) => {
    const host = await startTodoServer();
    const root = document.createElement("div");
    document.body.append(root);
    const mounted = await act(() => mountTodos(root, host.url, "groceries", ["ana", "cy"]));
    t.after(async () => { act(() => { mounted.destroy(); }); root.remove(); await host.close(); });
    const [a, b] = [...root.querySelectorAll(".writer")];
    assert.ok(a !== undefined && b !== undefined);
    assert.equal(b.querySelector(".user")?.textContent, "Cy");
    assert.equal(b.querySelector(".read-only")?.textContent, " Read only");
    assert.equal(a.querySelector(".read-only"), null);
    const add = [...b.querySelectorAll("button")].find((button) => button.textContent === "Add");
    assert.ok(add instanceof dom.HTMLElement && add.hasAttribute("disabled"));
    type(a.querySelector(".add input"), "Milk");
    act(() => { a.querySelector(".add")?.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })); });
    await until(() => [...b.querySelectorAll<HTMLInputElement>(".item .title")].map((input) => input.value).join() === "Milk", "Cy to see Milk");
    // The controls are off, and the document refuses the edit too.
    assert.throws(() => { mounted.writers[1]?.sync.doc.state.likes.add(1); }, /may only read/);
  });

  it("imports without DOM, fetch or listening side effects", async () => {
    const modules = ["server.ts", "page.js", "app.js", "schema.js"];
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
