import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { createClient, createServer, createUndoManager, defineActions, defineDocument, list, value, type ClientBatch, type ServerDocument, type StandardSchemaV1 } from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, createSyncHost, createWebSocketTransport, openServer, SyncRequestError,
  type ConnectSyncOptions, type ServerStore, type SyncAction, type SyncAuthorization, type SyncClient, type SyncHandlerOptions, type SyncStatus,
  type SyncSubscription, type SyncTransport, type WebSocketLike,
} from "@articollab/sync";
import { syncRequest } from "./fixtures/sync-request.ts";

const Board = defineDocument({ items: list<string>(), count: value(0) });
type Shape = typeof Board.definition;
type Role = "editor" | "viewer";
const kinds = ["http", "socket", "polling"] as const;
type Kind = typeof kinds[number];

/** Waits for `condition` with real timers. */
async function until(condition: () => boolean, what: string, timeout = 3000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise((resolve) => setImmediate(resolve)); };
/** The server's own content. */
const saved = (server: ServerDocument<Shape>) => {
  const { state } = createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} });
  return { items: state.items.toArray(), count: state.count.value };
};
const items = (sync: SyncClient<Shape>) => sync.doc.state.items.toArray();
/** A request like the ones `user`'s page sends. */
const as = (user: string, url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("x-user", user);
  return new Request(url, { ...init, headers });
};
const userOf = (request: Request) => request.headers.get("x-user") ?? "";

const emptyStore = (): ServerStore => ({ load: async () => undefined, append: async () => {}, compact: async () => {}, close: async () => {} });

const anything: StandardSchemaV1<null> = { "~standard": { version: 1, vendor: "test", validate: () => ({ value: null }) } };

interface Served {
  (request: Request): Promise<Response>;
  accept: ReturnType<typeof createSyncHandler>["accept"];
}

/** A transport to `handle` as `user`, over in-process HTTP or a stand-in for the browser's WebSocket. */
function transportTo(handle: Served, user: string, kind: Kind, path = "/sync/"): SyncTransport {
  if (kind !== "socket") {
    return createHttpTransport({ url: `http://sync.test${path}`, fetch: (input, init) => handle(as(user, input instanceof Request ? input.url : String(input), init)) });
  }
  class Socket implements WebSocketLike {
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
    private open = true;
    private peer: ReturnType<Served["accept"]> | undefined;
    constructor(url: string) {
      queueMicrotask(() => {
        this.peer = handle.accept({
          send: (data) => { queueMicrotask(() => { if (this.open) this.emit("message", { data }); }); },
          close: (code, reason) => { queueMicrotask(() => { this.ended({ code, reason }); }); },
        }, as(user, url.replace("ws:", "http:")));
        this.emit("open", {});
      });
    }
    private emit(type: string, event: unknown) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    private ended(event: unknown) { if (this.open) { this.open = false; this.emit("close", event); } }
    addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
    send(data: string) { this.peer?.message(data); }
    close() { this.peer?.close(); this.ended({}); }
  }
  return createWebSocketTransport({ url: `ws://sync.test${path}socket`, WebSocket: Socket });
}

/** One document whose users have a role each, or none. */
function world(t: TestContext, options: Omit<SyncHandlerOptions<Shape>, "registered"> = {}, server: ServerDocument<Shape> = createServer(Board)) {
  const roles = new Map<string, Role>(), owners = new Map<string, string>();
  const asked: SyncAction[] = [];
  const handle = createSyncHandler(Board, server, {
    allowRejections: true,
    registered: (request, { clientId }) => { owners.set(clientId, userOf(request)); },
    authorize: (request, { action, clientId }) => {
      asked.push(action);
      const role = roles.get(userOf(request));
      if (role === undefined || (clientId !== undefined && owners.get(clientId) !== userOf(request))) return false;
      return { readOnly: role === "viewer" };
    },
    ...options,
  });
  const clients: SyncClient<Shape>[] = [];
  t.after(async () => { for (const client of clients) client.close(); await handle.close(); });
  /** Opens a page for `user`, connected and caught up. */
  async function open(user: string, role: Role, kind: Kind, more: Partial<ConnectSyncOptions<Shape>> = {}): Promise<SyncClient<Shape>> {
    roles.set(user, role);
    const sync = await connectSync(Board, {
      transport: transportTo(handle, user, kind), retry: { initialDelay: 5, maxDelay: 20 },
      ...(kind === "polling" ? { push: false, pollInterval: 5 } : { pollInterval: 0 }), ...more,
    });
    clients.push(sync);
    if (kind !== "polling") await until(() => sync.push === "open", `${user}'s subscription`);
    return sync;
  }
  return { server, handle, roles, asked, open };
}

describe("read-only writers", () => {
  for (const kind of kinds) {
    it(`read, and cannot edit, over ${kind}`, async (t) => {
      const { open, asked } = world(t);
      const ana = await open("ana", "editor", kind), vic = await open("vic", "viewer", kind);
      assert.deepEqual([ana.readOnly, ana.doc.readOnly, vic.readOnly, vic.doc.readOnly], [false, false, true, true]);
      assert.throws(() => { vic.doc.state.items.push("no"); }, /may only read the document/);
      assert.throws(() => { vic.doc.transact(() => { vic.doc.state.count.set(3); }); }, /may only read the document/);
      ana.doc.state.items.push("a");
      await until(() => items(vic).length === 1, "the viewer to receive");
      await until(() => vic.status === "idle", "the viewer to be idle");
      assert.equal(await vic.sync(), true);
      assert.equal(vic.doc.state.count.value, 0);
      assert.ok(!asked.slice(asked.lastIndexOf("submit") + 1).includes("submit"));
    });

    it(`keep unsent edits when they lose the right to edit, and send them when it returns, over ${kind}`, async (t) => {
      const { open, roles, handle } = world(t);
      const ana = await open("ana", "editor", kind), dee = await open("dee", "editor", kind);
      const heard: boolean[] = [], statuses = new Set<SyncStatus>();
      dee.on("readOnly", (readOnly) => { heard.push(readOnly); });
      dee.on("status", (status) => {
        statuses.add(status);
        // As the guide shows: it must not drop the edits kept here.
        if (status === "blocked") void dee.rejectConflicting().catch(() => {});
      });
      roles.set("dee", "viewer");
      dee.doc.state.items.push("kept");
      await until(() => dee.status === "read-only", "the refusal");
      assert.deepEqual([heard, dee.readOnly, dee.error], [[true], true, undefined]);
      assert.throws(() => { dee.doc.state.items.push("more"); }, /may only read/);
      ana.doc.state.items.push("a");
      await until(() => items(dee).includes("a"), "commits to arrive meanwhile");
      assert.ok(items(dee).includes("kept"));
      assert.equal(dee.doc.checkpoint().pendingBatches.length, 1);
      assert.equal(await dee.sync(), false);
      assert.equal(dee.status, "read-only");

      roles.set("dee", "editor");
      await handle.reauthorize();
      await until(() => items(ana).includes("kept"), "the edit to be sent");
      await until(() => dee.status === "idle", "idle");
      assert.deepEqual([heard, dee.readOnly], [[true, false], false]);
      assert.ok(!statuses.has("failed") && !statuses.has("blocked"));
      dee.doc.state.items.push("later");
      await until(() => items(ana).includes("later"), "an edit after that");
    });

    it(`can drop their unsent edits, over ${kind}`, async (t) => {
      const { open, roles, server } = world(t);
      const ana = await open("ana", "editor", kind), dee = await open("dee", "editor", kind);
      roles.set("dee", "viewer");
      dee.doc.state.items.push("dropped");
      dee.doc.state.count.set(9);
      await until(() => dee.status === "read-only", "the refusal");
      assert.equal(await dee.rejectPending(), true);
      assert.deepEqual([dee.status, dee.readOnly, items(dee), dee.doc.state.count.value], ["idle", true, [], 0]);
      ana.doc.state.items.push("a");
      await until(() => items(dee).length === 1, "commits after that");
      assert.deepEqual(saved(server), { items: ["a"], count: 0 });
    });

    it(`hear while idle that they may edit, or no longer, over ${kind}`, async (t) => {
      const { open, roles, handle } = world(t);
      const ana = await open("ana", "editor", kind), vic = await open("vic", "viewer", kind);
      roles.set("vic", "editor").set("ana", "viewer");
      await handle.reauthorize();
      await until(() => !vic.readOnly && ana.readOnly, "both to hear");
      vic.doc.state.items.push("v");
      await until(() => items(ana).length === 1, "the promoted writer's edit");
      assert.deepEqual([ana.status, kind === "polling" || ana.push === "open"], ["idle", true], "the connection stayed open");
    });

    it(`receive nothing more once access is revoked, over ${kind}`, async (t) => {
      const { open, roles, handle } = world(t);
      const ana = await open("ana", "editor", kind), vic = await open("vic", "viewer", kind);
      roles.delete("vic");
      await handle.reauthorize();
      ana.doc.state.items.push("secret");
      assert.equal(await ana.sync(), true);
      await until(() => vic.status === "failed", "the revoked page to stop");
      assert.ok(vic.error instanceof SyncRequestError && vic.error.status === 403 && vic.error.code === undefined);
      assert.deepEqual(items(vic), []);
    });
  }

  it("cancel only conflicting edits with rejectConflicting(), and keep the others", async (t) => {
    // The new item is refused, so the edit of it cannot apply.
    const server = createServer(Board, { resolve: ({ batch }) => batch.operations.filter(({ type }) => type !== "list/insert") });
    const { open, roles, handle } = world(t, {}, server);
    const dee = await open("dee", "editor", "http");
    dee.doc.state.items.push("base");
    dee.doc.state.items.set(0, "edited");
    dee.doc.state.count.set(5);
    await until(() => dee.status === "blocked", "the conflict");
    roles.set("dee", "viewer");
    await handle.reauthorize();
    await until(() => dee.status === "read-only", "the lost access");
    assert.notEqual(dee.doc.replayConflict, null);
    assert.equal(await dee.rejectConflicting(), false, "the other edit still waits");
    assert.deepEqual([dee.status, dee.doc.replayConflict, dee.doc.state.count.value, saved(server).count], ["read-only", null, 5, 0]);
    roles.set("dee", "editor");
    await handle.reauthorize();
    await until(() => saved(server).count === 5, "the edit to be sent");
  });

  it("cannot undo or act", async (t) => {
    const actions = defineActions(Board, { count: { args: anything, run: (state) => { state.count.set(state.count.value + 1); } } });
    const { open, roles, handle } = world(t, {}, createServer(Board, { actions }));
    const dee = await open("dee", "editor", "http");
    const history = createUndoManager(dee.doc, { captureTimeout: 0 });
    dee.doc.state.count.set(4);
    assert.equal(await dee.sync(), true);
    roles.set("dee", "viewer");
    await handle.reauthorize();
    await until(() => dee.readOnly, "the lost access");
    assert.throws(() => history.undo(), /may only read/);
    assert.throws(() => dee.doc.act(actions.count, null), /may only read/);
    assert.equal(dee.doc.state.count.value, 4);
    roles.set("dee", "editor");
    await handle.reauthorize();
    await until(() => !dee.readOnly, "the returned access");
    assert.equal(history.undo(), true, "the refused undo kept its step");
    assert.equal(dee.doc.state.count.value, 0);
  });

  it("learn it from the first catch-up when restored from a checkpoint", async (t) => {
    const { open, roles } = world(t);
    const first = await open("dee", "editor", "polling");
    first.doc.state.items.push("sent");
    assert.equal(await first.sync(), true);
    first.close();
    first.doc.state.items.push("offline");
    const checkpoint = first.doc.checkpoint();
    const dee = await open("dee", "viewer", "polling", { checkpoint });
    await until(() => dee.status === "read-only", "the first catch-up");
    assert.deepEqual(items(dee), ["sent", "offline"]);
    roles.set("dee", "editor");
    await until(() => dee.status === "idle", "polling to hear of the returned access");
    assert.equal(dee.doc.checkpoint().pendingBatches.length, 0);
  });
});

describe("asking again about open connections", () => {
  for (const kind of ["http", "socket"] as const) {
    it(`happens every reauthorizeInterval, over ${kind}`, async (t) => {
      const { open, roles, asked } = world(t, { reauthorizeInterval: 20 });
      const vic = await open("vic", "viewer", kind), ana = await open("ana", "editor", kind);
      roles.set("vic", "editor");
      await until(() => !vic.readOnly, "the new role");
      roles.delete("vic");
      await until(() => vic.status === "failed", "the revoked access");
      ana.doc.state.items.push("secret");
      assert.equal(await ana.sync(), true);
      assert.deepEqual(items(vic), []);
      ana.close();
      const before = asked.length;
      await pause(60);
      assert.equal(asked.length, before, "nobody is asked about once closed");
    });
  }

  it("is off with 0, and by default comes after five minutes", async (t) => {
    const timer = t.mock.method(globalThis, "setInterval"), clear = t.mock.method(globalThis, "clearInterval");
    for (const [reauthorizeInterval, expected] of [[0, []], [undefined, [300_000]]] as const) {
      timer.mock.resetCalls();
      const { open } = world(t, { heartbeatInterval: 0, ...(reauthorizeInterval === undefined ? {} : { reauthorizeInterval }) });
      const ana = await open("ana", "editor", "http");
      assert.deepEqual(timer.mock.calls.map((call) => call.arguments[1]), expected);
      clear.mock.resetCalls();
      ana.close();
      await settle();
      const started = timer.mock.calls.map((call) => call.result);
      assert.ok(started.every((one) => clear.mock.calls.some((call) => call.arguments[0] === one)), "its timer ends with it");
    }
    timer.mock.resetCalls();
    const handle = createSyncHandler(Board, createServer(Board), { heartbeatInterval: 0 });
    const open = await handle(syncRequest("http://sync.test/events?since=0"));
    assert.equal(timer.mock.callCount(), 0, "nothing to ask without authorize");
    await open.body?.cancel();
    assert.throws(() => createSyncHandler(Board, createServer(Board), { reauthorizeInterval: -1 }), /reauthorizeInterval/);
  });

  it("leaves a connection open when authorize throws, and asks again later", async (t) => {
    let down = false;
    let role: Role | undefined = "viewer";
    const { open, handle } = world(t, { reauthorizeInterval: 0, authorize: async () => {
      if (down) throw new Error("database down");
      return role !== undefined && { readOnly: role === "viewer" };
    } });
    const vic = await open("vic", "viewer", "http"), ben = await open("ben", "viewer", "socket");
    down = true;
    await assert.rejects(handle.reauthorize(), (error) => error instanceof Error && /could not be checked/.test(error.message) &&
      error.cause instanceof Error && error.cause.message === "database down");
    await settle();
    assert.deepEqual([vic.push, ben.push, vic.status, ben.status], ["open", "open", "idle", "idle"]);
    down = false;
    role = undefined;
    await handle.reauthorize();
    await until(() => vic.status === "failed" && ben.status === "failed", "the refusal");
  });

  it("closes a connection for which authorize no longer names a valid user", async (t) => {
    const Owned = defineDocument({ count: value(0) }, { user: { "~standard": { version: 1, vendor: "test",
      validate: (input: unknown) => typeof input === "string" ? { value: input } : { issues: [{ message: "Expected a name" }] } } } });
    let user: string | undefined = "ana";
    const handle = createSyncHandler(Owned, createServer(Owned), { authorize: () => ({ user }) });
    const response = await handle(syncRequest("http://sync.test/events?since=0"));
    t.after(() => handle.close());
    assert.equal(response.status, 200);
    user = undefined;
    await assert.rejects(handle.reauthorize(), /could not be checked/);
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: access/);
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
  });

  it("takes the answer to the latest question, whichever comes first", async (t) => {
    const answers: PromiseWithResolvers<SyncAuthorization>[] = [];
    let manual = false;
    const { open, handle } = world(t, { reauthorizeInterval: 0, authorize: () => {
      if (!manual) return { readOnly: true };
      const answer = Promise.withResolvers<SyncAuthorization>();
      answers.push(answer);
      return answer.promise;
    } });
    const vic = await open("vic", "viewer", "http");
    manual = true;
    const first = handle.reauthorize(), second = handle.reauthorize();
    await settle();
    answers[1]!.resolve({ readOnly: true });
    await second;
    answers[0]!.resolve(false);
    await first;
    await settle();
    assert.deepEqual([vic.push, vic.status, vic.readOnly], ["open", "idle", true]);
  });

  it("does not miss a connection that opens meanwhile", async (t) => {
    const gate = Promise.withResolvers<void>(), saving = Promise.withResolvers<void>();
    let allowed = true, hold = false;
    const server = createServer(Board);
    const handle = createSyncHandler(Board, server, {
      reauthorizeInterval: 0, authorize: () => allowed,
      saveCheckpoint: async () => { if (hold) { saving.resolve(); await gate.promise; } },
    });
    t.after(() => handle.close());
    const clientId = server.openClient();
    hold = true;
    const write = handle(syncRequest("http://sync.test/batches", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 1 }] }) }));
    await saving.promise;
    // Let in, and waiting for the save, when the access is revoked.
    const stream = handle(syncRequest("http://sync.test/events?since=1"));
    await settle();
    allowed = false;
    await handle.reauthorize();
    hold = false;
    gate.resolve();
    assert.equal((await write).status, 204);
    const reader = (await stream).body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: access/);
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
  });

  const viewer = (url: string, init?: RequestInit) => {
    const request = syncRequest(url, init);
    request.headers.set("x-user", "vic");
    return request;
  };

  it("refuses a viewer's edits itself, and tells each new subscription its access", async (t) => {
    const { handle, roles, server } = world(t);
    roles.set("vic", "viewer");
    const post = (path: string, body: unknown) => handle(viewer(`http://sync.test/${path}`, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
    }));
    const registered: unknown = await (await post("clients", {})).json();
    assert.ok(typeof registered === "object" && registered !== null && "clientId" in registered && "readOnly" in registered);
    assert.equal(registered.readOnly, true);
    const batch = { clientId: registered.clientId, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 1 }] };
    const refused = await post("batches", batch);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "This writer may only read the document", code: "read_only" });
    assert.equal(saved(server).count, 0);
    assert.equal((await post("rejections", batch)).status, 204, "cancelling only drops the writer's own edit");
    const stream = await handle(viewer("http://sync.test/events?since=1"));
    const reader = stream.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'event: access\ndata: {"readOnly":true}\n\n');
  });

  it("includes access in catch-up and sends it before the first commit", async (t) => {
    const { handle, roles, server } = world(t);
    roles.set("vic", "viewer");
    const get = (path: string) => handle(viewer(`http://sync.test/${path}`));
    server.write((state) => { state.count.set(1); });
    assert.deepEqual(await (await get("commits?since=1")).json(), { commits: [], readOnly: true });
    const stream = await get("events?since=0");
    const reader = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: access/);
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: commits/);
    await handle.reauthorize();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: access/);
    await handle.notify();
    roles.delete("vic");
    await handle.reauthorize();
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
    const body = JSON.stringify({ clientId: "client-9", seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 1 }] });
    assert.equal((await handle(viewer("http://sync.test/batches", { method: "POST", body, headers: { "Content-Type": "application/json" } }))).status, 403);
  });
});

describe("a host asked again", () => {
  it("asks authorizeDocument and authorize of one document, or of all", async (t) => {
    const members = new Map([["one", new Set(["ana", "vic"])], ["two", new Set(["ana", "vic"])]]);
    const errors: unknown[] = [];
    let readOnly = false, opened = 0, broken = false;
    const host = createSyncHost(Board, {
      reauthorizeInterval: 0, onError: (error) => { errors.push(error); },
      open: async () => {
        opened++;
        return openServer(Board, emptyStore());
      },
      authorizeDocument: (request, id) => {
        if (broken) throw new Error("database down");
        return members.get(id)?.has(userOf(request)) === true;
      },
      authorize: (request) => ({ readOnly: readOnly && userOf(request) === "vic" }),
    });
    const clients: SyncClient<Shape>[] = [];
    t.after(async () => { for (const client of clients) client.close(); await host.close(); });
    const connect = async (user: string, id: string, kind: Kind) => {
      const sync = await connectSync(Board, { transport: transportTo(host, user, kind, `/sync/${id}/`), pollInterval: 0, retry: { initialDelay: 5, maxDelay: 20 } });
      clients.push(sync);
      await until(() => sync.push === "open", "the subscription");
      return sync;
    };
    const ana = await connect("ana", "one", "http"), one = await connect("vic", "one", "http"),
      socket = await connect("vic", "one", "socket"), two = await connect("vic", "two", "socket");
    assert.equal(opened, 2);
    await host.reauthorize("three");
    assert.equal(opened, 2, "asking opens no document");
    readOnly = true;
    await host.reauthorize("two");
    await until(() => two.readOnly, "the document asked about");
    assert.equal(one.readOnly, false);
    await host.reauthorize();
    await until(() => one.readOnly, "every document");
    assert.equal(ana.readOnly, false);
    broken = true;
    await assert.rejects(host.reauthorize(), /could not be checked/);
    broken = false;
    assert.equal(one.push, "open");
    members.get("one")!.delete("vic");
    await host.reauthorize("one");
    await until(() => one.status === "failed" && socket.status === "failed", "authorizeDocument to end both");
    assert.ok(socket.error instanceof SyncRequestError && socket.error.status === 403);
    await assert.rejects(connect("vic", "one", "socket"), (error) => error instanceof SyncRequestError && error.status === 403);
    ana.doc.state.items.push("secret");
    assert.equal(await ana.sync(), true);
    assert.deepEqual([items(one), items(socket), two.push, errors], [[], [], "open", []]);
  });

  for (const kind of ["http", "socket"] as const) {
    it(`lets a page back in whose request expired and comes with a new one, over ${kind}`, async (t) => {
      const seen = new Set<Request>(), expired = new Set<Request>();
      const host = createSyncHost(Board, {
        reauthorizeInterval: 0, open: async () => openServer(Board, emptyStore()),
        authorizeDocument: (request) => { seen.add(request); return !expired.has(request); },
      });
      const sync = await connectSync(Board, { transport: transportTo(host, "ana", kind, "/sync/one/"), pollInterval: 0, retry: { initialDelay: 5, maxDelay: 20 } });
      t.after(async () => { sync.close(); await host.close(); });
      await until(() => sync.push === "open", "the subscription");
      const statuses = new Set<SyncStatus>();
      let ends = 0;
      sync.on("status", (status) => { statuses.add(status); });
      sync.on("push", (push) => { if (push !== "open") ends++; });
      for (const request of seen) expired.add(request);
      await host.reauthorize("one");
      await until(() => ends > 0 && sync.push === "open", "the new connection");
      sync.doc.state.items.push("a");
      assert.equal(await sync.sync(), true);
      assert.ok(!statuses.has("failed"));
    });
  }

  it("reports an authorize that throws on its own round to onError", async (t) => {
    const errors: [unknown, string][] = [];
    let broken = false;
    const host = createSyncHost(Board, {
      reauthorizeInterval: 10, onError: (error, id) => { errors.push([error, id]); },
      open: async () => openServer(Board, emptyStore()),
      authorizeDocument: () => { if (broken) throw new Error("database down"); return true; },
    });
    const sync = await connectSync(Board, { transport: transportTo(host, "ana", "http", "/sync/one/"), pollInterval: 0 });
    t.after(async () => { sync.close(); await host.close(); });
    await until(() => sync.push === "open", "the subscription");
    broken = true;
    await until(() => errors.length > 1, "two failed rounds");
    broken = false;
    assert.ok(errors.every(([error, id]) => error instanceof Error && error.message === "database down" && id === "one"));
    assert.deepEqual([sync.push, sync.status], ["open", "idle"]);
  });
});

describe("what a transport says about access", () => {
  /** A transport whose answers the test gives. */
  function manual(server = createServer(Board)) {
    let handlers: SyncSubscription | undefined;
    const state = { readOnly: false, refuse: false, submitted: 0, rejectFails: false, beforeRefusal: () => {}, duringCatchUp: undefined as (() => Promise<void>) | undefined };
    const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
    const transport: SyncTransport = {
      register: async () => ({ clientId: server.openClient(), snapshot: wire(server.snapshot()) }),
      submit: async (batch: ClientBatch) => {
        state.submitted++;
        if (state.refuse) { state.beforeRefusal(); throw new SyncRequestError(403, "read_only"); }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Made by this document's client.
        server.receive(batch as Parameters<typeof server.receive>[0]);
      },
      reject: async () => { if (state.rejectFails) throw new Error("offline"); },
      commitsSince: async (watermark) => {
        const answer = { commits: wire(server.commitsSince(watermark)), readOnly: state.readOnly };
        await state.duringCatchUp?.();
        return answer;
      },
      subscribe(_watermark, given) { handlers = given; queueMicrotask(() => { given.onOpen(); }); return () => {}; },
    };
    return { state, transport, server, push: () => handlers! };
  }
  const connect = async (t: TestContext, transport: SyncTransport) => {
    const sync = await connectSync(Board, { transport, pollInterval: 0, retry: { initialDelay: 5, maxDelay: 5 } });
    t.after(() => { sync.close(); });
    await until(() => sync.push === "open", "the subscription");
    return sync;
  };

  it("ignores a catch-up answer older than a pushed change", async (t) => {
    const { state, transport, push } = manual();
    const sync = await connect(t, transport);
    state.readOnly = true;
    state.duringCatchUp = async () => { push().onAccess!({ readOnly: false }); };
    assert.equal(await sync.sync(), true);
    assert.equal(sync.readOnly, false);
  });

  it("keeps a newer access event when a submission returns commits", async (t) => {
    const { server, transport, push } = manual();
    const sync = await connect(t, { ...transport, async submit(batch, watermark) {
      assert.equal(watermark, 0);
      await transport.submit(batch);
      push().onAccess!({ readOnly: true });
      return { commits: server.commitsSince(0), readOnly: false };
    } });
    sync.doc.state.items.push("a");
    assert.equal(await sync.sync(), true);
    assert.equal(sync.readOnly, true);
    assert.deepEqual(sync.doc.checkpoint().pendingBatches, []);
  });

  it("sends again when the access returned while a refusal was on its way", async (t) => {
    const { state, transport, push, server } = manual();
    const sync = await connect(t, transport);
    state.refuse = true;
    state.beforeRefusal = () => { state.refuse = false; push().onAccess!({ readOnly: false }); };
    sync.doc.state.items.push("a");
    await until(() => saved(server).items.length === 1, "the edit");
    assert.deepEqual([state.submitted, sync.readOnly], [2, false]);
  });

  it("hears a change that comes just as its last pass ends", async (t) => {
    const { state, transport, push, server } = manual();
    const sync = await connect(t, transport);
    state.refuse = true;
    state.readOnly = true;
    // The pass that ends "read-only" still runs when its status changes.
    sync.on("status", (status) => {
      if (status !== "read-only" || !state.refuse) return;
      state.refuse = false;
      state.readOnly = false;
      push().onAccess!({ readOnly: false });
    });
    sync.doc.state.items.push("a");
    await until(() => saved(server).items.length === 1, "the edit");
    await until(() => sync.status === "idle", "idle");
  });

  it("is still read-only after a rejection that did not get through", async (t) => {
    const { state, transport } = manual();
    const sync = await connect(t, transport);
    state.refuse = true;
    state.readOnly = true;
    state.rejectFails = true;
    sync.doc.state.items.push("a");
    await until(() => sync.status === "read-only", "the refusal");
    await assert.rejects(sync.rejectPending(), /offline/);
    assert.deepEqual([sync.status, items(sync)], ["read-only", ["a"]]);
  });

  it("applies nothing more once a listener closed the client", async (t) => {
    const { state, transport, server } = manual();
    const sync = await connect(t, transport);
    server.write((draft) => { draft.items.push("late"); });
    state.readOnly = true;
    sync.on("readOnly", () => { sync.close(); });
    assert.equal(await sync.sync(), false);
    assert.deepEqual([sync.status, items(sync)], ["closed", []]);

    // Nor does it ask to resume after a gap.
    let resumed = 0;
    const gap = manual(), other = await connect(t, { ...gap.transport,
      commitsSince: async () => gap.state.readOnly ? { commits: null, readOnly: true } : [],
      resume: async () => { resumed++; throw new Error("offline"); } });
    gap.state.readOnly = true;
    other.on("readOnly", () => { other.close(); });
    assert.equal(await other.sync(), false);
    assert.equal(resumed, 0);
  });

  it("fails on access it cannot read, and when a listener throws", async (t) => {
    const first = manual(), a = await connect(t, first.transport);
    first.push().onAccess!({ readOnly: "yes" });
    assert.equal(a.status, "failed");
    assert.match(String(a.error), /Invalid access/);

    const second = manual(), b = await connect(t, second.transport);
    const heard: boolean[] = [];
    b.on("readOnly", () => { throw new Error("bug"); });
    b.on("readOnly", (readOnly) => { heard.push(readOnly); });
    second.push().onAccess!({ readOnly: true });
    assert.equal(b.status, "failed");
    assert.match(String(b.error), /readOnly listener threw/);
    assert.deepEqual([heard, b.readOnly], [[true], true]);
  });

  it("stops telling a removed listener, and lets one close the client", async (t) => {
    const { transport, push } = manual();
    const sync = await connect(t, transport);
    const heard: boolean[] = [];
    const stop = sync.on("readOnly", (readOnly) => { heard.push(readOnly); });
    push().onAccess!({ readOnly: true });
    push().onAccess!({ readOnly: true });
    stop();
    push().onAccess!({ readOnly: false });
    assert.deepEqual(heard, [true]);
    sync.on("readOnly", () => { sync.close(); });
    push().onAccess!({ readOnly: true });
    assert.equal(sync.status, "closed");
    // @ts-expect-error -- Not an event.
    assert.throws(() => sync.on("access", () => {}), /Unknown event/);
  });
});
