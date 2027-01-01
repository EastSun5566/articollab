import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { createServer, defineDocument, list, text, type ClientBatch, type CursorRange } from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, createSyncHost, createWebSocketTransport, openServer,
  type ServerStore, type SyncHandler, type SyncHost, type SyncHostOptions, type SyncTransport, type WebSocketLike,
} from "@articollab/sync";
import { syncRequest } from "./fixtures/sync-request.ts";

const Note = defineDocument({ body: text(), items: list<string>() });
type Shape = typeof Note.definition;
const base = "http://sync.test/sync/note/";

/** A browser's WebSocket joined to `accept` in memory. */
function socketTo(accept: (...args: Parameters<SyncHandler["accept"]>) => ReturnType<SyncHandler["accept"]>) {
  return class implements WebSocketLike {
    private readonly listeners: [string, (event: never) => void][] = [];
    private readonly connection: ReturnType<SyncHandler["accept"]>;
    constructor(url: string) {
      this.connection = accept({
        send: (data) => { setTimeout(() => { this.emit("message", { data }); }); },
        close: (code, reason) => { setTimeout(() => { this.emit("close", { code, reason }); }); },
      }, new Request(url.replace("ws:", "http:")));
      setTimeout(() => { this.emit("open", {}); });
    }
    private emit(type: string, event: unknown) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each listener gets the event of its own type.
      for (const [name, listener] of this.listeners) if (name === type) listener(event as never);
    }
    addEventListener(type: string, listener: (event: never) => void) { this.listeners.push([type, listener]); }
    send(data: string) { this.connection.message(data); }
    close() { this.connection.close(); this.emit("close", {}); }
  };
}

const transportTo = {
  http: (to: SyncHandler | SyncHost<Shape>) => createHttpTransport({ url: base, fetch: (input, init) => to(new Request(input, init)) }),
  socket: (to: SyncHandler | SyncHost<Shape>) =>
    createWebSocketTransport({ url: `${base.replace("http:", "ws:")}socket`, WebSocket: socketTo((socket, request) => to.accept(socket, request)) }),
};
const connect = (transport: SyncTransport) =>
  connectSync(Note, { transport, pollInterval: 0, push: false, retry: { initialDelay: 1, maxDelay: 5 } });

for (const kind of ["http", "socket"] as const) {
  describe(`server.clean over ${kind}`, () => {
    it("sends an edit that met a cleaning again, as it is after the rebase", { timeout: 10_000 }, async () => {
      const server = createServer(Note), handle = createSyncHandler(Note, server);
      const inner = transportTo[kind](handle), sent: [ClientBatch, number | undefined][] = [];
      let before = () => {};
      const ann = await connect({ ...inner, submit(batch, since) { before(); sent.push([batch, since]); return inner.submit(batch, since); } });
      const bo = await connect(transportTo[kind](handle));
      ann.doc.state.body.insert(0, "ABC");
      await ann.sync();
      await bo.sync();
      bo.doc.state.body.delete(1, 1);
      await bo.sync();
      sent.length = 0;
      ann.doc.state.body.insert(2, "x");
      // The cleaning comes after Ann caught up and before her edit arrives.
      before = () => { before = () => {}; assert.equal(server.clean(), true); };
      assert.equal(await ann.sync(), true);
      assert.equal(ann.status, "idle");
      assert.equal(ann.doc.state.body.toString(), "AxC");
      assert.deepEqual(sent.map(([batch, since]) => [batch.seq, since]), [[2, 2], [2, 3]], "the same edit twice");
      assert.notDeepEqual(sent[0]![0].operations, sent[1]![0].operations);
      assert.equal(server.snapshot().serverSeq, 4, "processed once");
      await bo.sync();
      assert.equal(bo.doc.state.body.toString(), "AxC");
      ann.close(); bo.close();
    });

    it("ends a cancellation that met a cleaning", { timeout: 10_000 }, async () => {
      const server = createServer(Note, { maxHistory: 0, resolve: ({ batch }) =>
        batch.operations.filter((operation) => operation.type !== "list/insert" || operation.value !== "no") });
      const handle = createSyncHandler(Note, server, { allowRejections: true });
      const inner = transportTo[kind](handle), rejected: number[] = [];
      let before = () => {};
      const ann = await connect({ ...inner, reject(batch) { before(); rejected.push(batch.seq); return inner.reject(batch); } });
      const bo = await connect(transportTo[kind](handle));
      bo.doc.state.body.insert(0, "ABC");
      await bo.sync();
      ann.doc.state.items.push("no");
      ann.doc.state.items.set(0, "depends on it");
      await ann.sync();
      assert.equal(ann.status, "blocked");
      bo.doc.state.body.delete(1, 1);
      await bo.sync();
      await ann.sync();
      before = () => { before = () => {}; assert.equal(server.clean(), true); };
      assert.equal(await ann.rejectPending(), true);
      assert.deepEqual([rejected, ann.status], [[2], "idle"]);
      assert.equal(server.listClients()[0]?.lastSeq, 2);
      assert.equal(ann.doc.checkpoint().pendingBatches.length, 0);
      assert.equal(ann.doc.state.body.toString(), "AC");
      ann.close(); bo.close();
    });
  });
}

describe("a batch from before a cleaning", () => {
  it("is refused until its writer resumes", async () => {
    const server = createServer(Note), handle = createSyncHandler(Note, server);
    const clientId = server.openClient();
    server.write(({ body }) => { body.insert(0, "ABC"); });
    server.write(({ body }) => { body.delete(1, 1); });
    server.clean();
    const before = server.checkpoint();
    const batch = { clientId, seq: 1, baseSeq: 2, operations: [{ type: "text/insert", path: "body", before: null, id: { bunchId: JSON.stringify([clientId, "body", 1]), counter: 0 }, value: "x" }] };
    const post = (route: string) => handle(syncRequest(base + route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(batch),
    }));
    const reply = await post("batches?since=2");
    assert.equal(reply.status, 409);
    assert.deepEqual(await reply.json(), { error: "The server no longer has every commit since the writer's last one", code: "history_gap" });
    assert.deepEqual(server.checkpoint(), before);
    assert.equal((await post("batches?since=3")).status, 200);
    assert.equal(server.snapshot().data.body.value, "xAC");
  });
});

/** One document's store in memory, which outlives the host. */
function memory() {
  const saved: { data?: { checkpoint: unknown; entries: unknown[] } } = {}, calls: string[] = [];
  const store = (): ServerStore => ({
    load: () => Promise.resolve(structuredClone(saved.data)),
    append: (entries) => { calls.push("append"); saved.data!.entries.push(...structuredClone(entries)); return Promise.resolve(); },
    compact: (checkpoint) => { calls.push("compact"); saved.data = { checkpoint: structuredClone(checkpoint), entries: [] }; return Promise.resolve(); },
    close() { calls.push("close"); },
  });
  return { saved, calls, store };
}

describe("openServer", () => {
  it("replaces the store's checkpoint right after a cleaning", async () => {
    const { saved, calls, store } = memory();
    const opened = await openServer(Note, store()), { server } = opened;
    server.write(({ body }) => { body.insert(0, "ABC"); });
    server.write(({ body }) => { body.delete(1, 1); });
    await opened.flush();
    assert.equal(saved.data?.entries.length, 2);
    calls.length = 0;
    server.clean();
    await opened.flush();
    assert.deepEqual([calls, saved.data?.entries], [["append", "compact"], []]);
    await opened.close();
    const reopened = await openServer(Note, store());
    assert.deepEqual(reopened.server.checkpoint(), server.checkpoint());
  });
});

describe("createSyncHost with clean", () => {
  /** A host whose one document has `ranges` deleted ranges, and a comment on one of them. */
  async function setup(t: TestContext, ranges: number, options: Partial<SyncHostOptions<Shape>>) {
    const { calls, store } = memory(), errors: unknown[] = [];
    const host = createSyncHost(Note, {
      open: () => openServer(Note, store()), idleTimeout: 20, onError(error) { errors.push(error); }, ...options,
    });
    t.after(() => host.close());
    const comment = await host.use("note", (server) => {
      let range: CursorRange | undefined;
      server.write(({ body }) => { body.insert(0, "ab".repeat(ranges)); range = body.rangeAt(1, 1); });
      server.write(({ body }) => { for (let index = ranges; index > 0; index--) body.delete(2 * index - 1, 1); });
      return range!;
    });
    const unloaded = async () => {
      const deadline = Date.now() + 5000;
      while (host.documents.length > 0) {
        assert.ok(Date.now() < deadline, "the document unloads");
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
    };
    /** What is left after the host reopened the document. */
    const deleted = () => host.use("note", (server) => {
      const { idList, value } = server.snapshot().data.body;
      assert.equal(value, "a".repeat(ranges));
      return idList.filter(({ isDeleted }) => isDeleted);
    });
    return { host, calls, errors, comment, unloaded, deleted };
  }

  it("cleans a document nobody uses before unloading it, once enough would go", { timeout: 10_000 }, async (t) => {
    const few = await setup(t, 999, { clean: true }), many = await setup(t, 1000, { clean: true }), off = await setup(t, 1000, {});
    await Promise.all([few.unloaded(), many.unloaded(), off.unloaded()]);
    assert.deepEqual([(await few.deleted()).length, (await many.deleted()).length, (await off.deleted()).length], [999, 0, 1000]);
    assert.deepEqual(many.calls.slice(0, 4), ["compact", "append", "append", "compact"]);
  });

  it("moves the edits of a page that was away", { timeout: 10_000 }, async (t) => {
    const { host, unloaded, deleted } = await setup(t, 1000, { clean: true });
    await unloaded();
    // A page connects, sees everything and goes away with an edit next to text that then goes.
    const page = await connect(transportTo.http(host));
    await host.use("note", (server) => { server.write(({ body }) => { body.insert(1, "b"); }); });
    await page.sync();
    page.doc.state.body.insert(2, "x");
    await host.use("note", (server) => {
      server.write(({ body }) => { body.delete(1, 1); });
      assert.equal(server.clean(), true);
    });
    assert.equal(await page.sync(), true);
    assert.equal(page.doc.state.body.toString(), `ax${"a".repeat(999)}`);
    page.close();
    await host.use("note", (server) => { server.write(({ body }) => { body.delete(1, 1); }); });
    assert.equal((await deleted()).length, 1);
  });

  it("keeps what the app's own cursors name", { timeout: 10_000 }, async (t) => {
    const comments: CursorRange[] = [], asked: string[] = [];
    const h = await setup(t, 1100, { clean: async (id) => { asked.push(id); await Promise.resolve(); return comments; } });
    comments.push(h.comment);
    await h.unloaded();
    assert.deepEqual(asked, ["note"]);
    assert.deepEqual((await h.deleted()).map(({ bunchId, startCounter }) => ({ bunchId, counter: startCounter })), [h.comment.from.anchor]);
  });

  it("does not clean when it cannot tell what to keep, when a save failed, or while the host closes", { timeout: 10_000 }, async (t) => {
    const failure = new Error("No database");
    const failing = await setup(t, 1000, { clean() { throw failure; } });
    await failing.unloaded();
    assert.deepEqual(failing.errors, [failure]);
    assert.equal((await failing.deleted()).length, 1000);
    let asked = 0;
    // Its storage fails, which unloads it at once.
    const { store } = memory(), broken = new Error("The disk failed");
    let fails = false;
    const unsaved = await setup(t, 1000, {
      idleTimeout: 60_000, clean() { asked++; return []; },
      open: () => {
        const inner = store();
        return openServer(Note, { ...inner, append: (entries) => (fails ? Promise.reject(broken) : inner.append(entries)) });
      },
    });
    const page = await connect(transportTo.socket(unsaved.host));
    fails = true;
    page.doc.state.body.insert(0, "x");
    await page.sync();
    page.close();
    await unsaved.unloaded();
    assert.equal(asked, 0);
    assert.ok(unsaved.errors.some((error) => error instanceof Error && error.cause === broken));
    fails = false;
    const closing = await setup(t, 1000, { idleTimeout: 60_000, clean() { asked++; return []; } });
    await closing.host.close();
    assert.equal(asked, 0);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deliberately invalid.
    assert.throws(() => createSyncHost(Note, { open: () => Promise.resolve(undefined), clean: 1 as unknown as boolean }), /clean must be/);
  });
});
