// Actions over the sync transports and in a client's saved data: protocol 3 and saved-data format 3.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { WebSocketServer, type RawData } from "ws";

import {
  createClient, createServer, createUndoManager, decodeClientBatch, decodeClientCheckpoint, decodeServerLogEntry, defineActions,
  defineDocument, list, map, WireDecodeError, type JsonValue, type PayloadSchema, type ServerLogEntry,
} from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, createWebSocketTransport, SyncRequestError, type ConnectSyncOptions,
} from "@articollab/sync";
import { toFetchRequest } from "@articollab/sync/node";

const Board = defineDocument({ order: list<string>(), cards: map<{ name: string }>() });

const title: PayloadSchema<{ title: string }> = {
  "~standard": {
    version: 1, vendor: "test",
    validate: (value) => typeof value === "object" && value !== null && typeof Reflect.get(value, "title") === "string" ? { value } : { issues: [{ message: "needs a title" }] },
  },
};
const actions = defineActions(Board, {
  /** On the page it updates the card; on a server without the card it makes one. */
  rename: {
    args: title,
    run(state, args) {
      if (state.cards.has("#1")) state.cards.update("#1", { name: args.title });
      else state.cards.set("#1", { name: args.title });
    },
  },
  /** Takes the first free number, so two writers who do not see each other take the same one. */
  addNumbered: {
    args: title,
    run(state, args, { refuse }) {
      if (state.order.length === 3) refuse("boardFull", { limit: 3 });
      let number = 1;
      while (state.cards.has(`#${number}`)) number++;
      state.cards.set(`#${number}`, { name: args.title });
      state.order.push(`#${number}`);
    },
  },
});

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The same JSON.
const textOf = (data: RawData) => (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)).toString(); // oxlint-disable-line typescript/no-unsafe-type-assertion -- ws sends Buffers here.
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * One handler over in-process HTTP and a real WebSocket. While `release.old`, it answers as 0.19 and
 * 0.20 do: protocol 3 is refused, and the socket message `act` is unknown.
 */
async function host(t: TestContext) {
  const release = { old: false };
  const server = createServer(Board, { actions });
  const handle = createSyncHandler(Board, server, { allowRejections: true, presence: {} });
  /** Every request that carried a batch: its route or message type, protocol and action. */
  const sent: { readonly as: string; readonly protocol: string | null; readonly action: unknown }[] = [];
  const upgrades: string[] = [];
  const http = createHttpServer((_request, response) => { response.writeHead(404).end(); });
  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (incoming, socket, head) => {
    const protocol = new URL(incoming.url ?? "", "http://sync.test").searchParams.get("articollab-protocol");
    upgrades.push(String(protocol));
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      const connection = handle.accept(ws, toFetchRequest(incoming));
      ws.on("message", (data) => {
        const message: unknown = JSON.parse(textOf(data));
        assert.ok(isRecord(message));
        if (isRecord(message.batch)) sent.push({ as: String(message.type), protocol, action: message.batch.action });
        if (release.old && message.type === "act") {
          ws.send(JSON.stringify({ id: message.id, status: 404, body: { error: "Unknown message type" } }));
        } else connection.message(textOf(data));
      });
      ws.on("close", () => { connection.close(); });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const port = (http.address() as AddressInfo).port; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A TCP listener.
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    http.closeAllConnections();
    await new Promise((resolve) => { http.close(resolve); });
  });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const protocol = url.searchParams.get("articollab-protocol");
    const as = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    if (as === "batches" || as === "rejections") {
      const batch: unknown = await request.clone().json();
      sent.push({ as, protocol, action: isRecord(batch) ? batch.action : undefined });
    }
    if (release.old && Number(protocol) > 2) {
      return Response.json({ error: "not served", code: "protocol_version", protocol: { oldest: 1, newest: 2 } }, { status: 409 });
    }
    return handle(request);
  };
  const connect = async (kind: "http" | "socket", options: Partial<ConnectSyncOptions<typeof Board.definition>> = {}) => {
    const transport = kind === "http" ? createHttpTransport({ url: "http://sync.test/api/", fetch })
      : createWebSocketTransport({ url: `ws://127.0.0.1:${port}/sync` });
    const sync = await connectSync(Board, { transport, pollInterval: 0, push: false, retry: { initialDelay: 5 }, ...options });
    t.after(() => { sync.close(); });
    return sync;
  };
  return { server, release, sent, upgrades, connect };
}

describe("actions over sync", () => {
  for (const kind of ["http", "socket"] as const) {
    describe(kind, () => {
      it("sends an action for the server to run, and names protocol 3 only there", { timeout: 10_000 }, async (t) => {
        const { server, sent, upgrades, connect } = await host(t);
        const first = await connect(kind), second = await connect(kind);
        const one = first.doc.act(actions.addNumbered, { title: "milk" });
        assert.equal(await first.sync(), true);
        const two = second.doc.act(actions.addNumbered, { title: "bread" });
        assert.deepEqual(second.doc.state.order.toArray(), ["#1"], "the second writer has not seen the first");
        for (const sync of [second, first]) assert.equal(await sync.sync(), true);
        for (const { doc } of [first, second]) {
          assert.deepEqual(doc.state.order.toArray(), ["#1", "#2"]);
          assert.deepEqual(doc.state.cards.toObject(), { "#1": { name: "milk" }, "#2": { name: "bread" } });
        }
        assert.equal((await one.settled)?.status, "accepted");
        assert.equal((await two.settled)?.status, "transformed");
        first.doc.state.order.push("plain");
        assert.equal(await first.sync(), true);
        const [act, submit, protocol] = kind === "http" ? ["batches", "batches", "3"] : ["act", "submit", "2"];
        assert.deepEqual(sent, [
          { as: act, protocol, action: { name: "addNumbered", args: { title: "milk" } } },
          { as: act, protocol, action: { name: "addNumbered", args: { title: "bread" } } },
          { as: submit, protocol: "2", action: undefined },
        ]);
        // The first action reuses the socket that is open.
        assert.deepEqual(upgrades, kind === "http" ? [] : ["2", "2"]);
        assert.equal(server.snapshot().serverSeq, 3);
      });

      it("brings back the reason when the server's run refuses", { timeout: 10_000 }, async (t) => {
        const { connect } = await host(t);
        const late = await connect(kind), other = await connect(kind);
        for (const name of ["a", "b", "c"]) other.doc.act(actions.addNumbered, { title: name });
        assert.equal(await other.sync(), true);
        const change = late.doc.act(actions.addNumbered, { title: "d" });
        assert.deepEqual(late.doc.state.order.toArray(), ["#1"], "it has not seen the full board");
        assert.equal(await late.sync(), true);
        const outcome = await change.settled;
        assert.deepEqual([outcome?.status, outcome?.reason], ["rejected", { code: "boardFull", detail: { limit: 3 } }]);
        assert.deepEqual(late.doc.state.order.toArray(), ["#1", "#2", "#3"]);
      });

      it("keeps the action when the server is too old for it, and sends it once the server is updated", { timeout: 10_000 }, async (t) => {
        const { server, release, connect } = await host(t);
        release.old = true;
        let saved: unknown;
        const sync = await connect(kind, { save(checkpoint) { saved = json(checkpoint); } });
        sync.doc.state.order.push("plain");
        assert.equal(await sync.sync(), true, "an app without actions works with the old server");
        sync.doc.act(actions.addNumbered, { title: "kept" });
        await assert.rejects(sync.sync(), (error) => {
          assert.ok(error instanceof SyncRequestError);
          assert.deepEqual([error.status, error.code, error.retryable], [409, "protocol_version", false]);
          return true;
        });
        assert.equal(sync.status, "failed");
        assert.equal(server.snapshot().serverSeq, 1);
        assert.ok(isRecord(saved));
        assert.equal(saved.format, 3);
        sync.close();

        release.old = false;
        const restored = await connect(kind, { checkpoint: decodeClientCheckpoint(Board, saved) });
        assert.equal(await restored.sync(), true);
        assert.deepEqual(restored.doc.state.cards.toObject(), { "#1": { name: "kept" } });
        assert.deepEqual(server.commitsSince(1)!.length, 1);
        assert.equal(Object.hasOwn(restored.doc.checkpoint(), "format"), false, "nothing pending needs the new format");
      });

      it("finishes an undo made offline, once the edit that no longer fits is cancelled", { timeout: 10_000 }, async (t) => {
        const { server, connect } = await host(t);
        const ann = await connect(kind), bob = await connect(kind);
        const undo = createUndoManager(ann.doc);
        bob.doc.act(actions.addNumbered, { title: "Bob's" });
        assert.equal(await bob.sync(), true);
        ann.doc.act(actions.addNumbered, { title: "Ann's" });
        undo.undo();
        // The undo names what the page showed as "#1", which the server made "#2".
        assert.equal(await ann.sync(), false);
        assert.equal(ann.status, "blocked");
        assert.equal(await ann.rejectConflicting(), true);
        assert.equal(await ann.sync(), true);
        assert.deepEqual(ann.doc.state.cards.toObject(), { "#1": { name: "Bob's" } });
        const seen = createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} });
        assert.deepEqual([seen.state.order.toArray(), seen.state.cards.size], [["#1"], 1]);
        assert.deepEqual([undo.canUndo, undo.redo()], [false, true]);
        assert.equal(await ann.sync(), true);
        assert.deepEqual(ann.doc.state.order.toArray(), ["#1", "#2"]);
      });

      it("rejects a pending action without running it, on an old server too", { timeout: 10_000 }, async (t) => {
        const { server, release, sent, connect } = await host(t);
        release.old = true;
        const sync = await connect(kind);
        sync.doc.act(actions.addNumbered, { title: "never mind" });
        assert.equal(await sync.rejectPending(), true);
        assert.deepEqual(sync.doc.state.order.toArray(), []);
        assert.deepEqual(sent, [{ as: kind === "http" ? "rejections" : "reject", protocol: "2", action: undefined }]);
        assert.deepEqual(server.commitsSince(0)!.map((commit) => commit.operations), [[]]);
      });
    });
  }
});

describe("actions in saved data", () => {
  function pending() {
    const server = createServer(Board, { actions });
    const log: ServerLogEntry[] = [];
    server.on("entry", (entry) => { log.push(entry); });
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    doc.act(actions.addNumbered, { title: "offline" });
    return { server, log, doc };
  }

  it("saves a pending action as format 3, and the restored writer sends it again", () => {
    const { server, doc } = pending();
    const saved = json(doc.checkpoint());
    assert.equal(saved.format, 3);
    assert.deepEqual(saved.pendingBatches[0]?.action, { name: "addNumbered", args: { title: "offline" } });
    const checkpoint = decodeClientCheckpoint(Board, saved);
    assert.deepEqual(json(checkpoint), saved);
    const restored = createClient(Board, { clientId: checkpoint.clientId, checkpoint, onBatch() {} });
    assert.deepEqual(json(restored.checkpoint()), saved);
    assert.deepEqual(restored.state.order.toArray(), ["#1"]);

    const other = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    other.act(actions.addNumbered, { title: "online" });
    server.receive(decodeClientBatch(Board, json(restored.checkpoint().pendingBatches[0])));
    for (const commit of server.commitsSince(0)!) restored.receive(commit);
    assert.deepEqual(restored.state.cards.toObject(), { "#1": { name: "online" }, "#2": { name: "offline" } });
    assert.equal(Object.hasOwn(restored.checkpoint(), "format"), false);
  });

  it("restores a pending action that no longer fits, with the edits after it", () => {
    const { server, doc: other } = pending();
    server.receive(other.checkpoint().pendingBatches[0]!);
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    doc.act(actions.rename, { title: "renamed" });
    doc.state.order.push("later");
    server.write((state) => { state.cards.delete("#1"); });
    for (const commit of server.commitsSince(1)!) doc.receive(commit);
    assert.equal(doc.replayConflict, null);
    assert.equal(doc.state.cards.has("#1"), false, "the action is hidden, as its card is gone");

    const saved = json(doc.checkpoint());
    assert.equal(saved.pendingBatches.length, 2);
    const restored = createClient(Board, { clientId: doc.clientId, checkpoint: decodeClientCheckpoint(Board, saved), onBatch() {} });
    assert.equal(restored.replayConflict, null);
    assert.deepEqual(json(restored.checkpoint()), saved);
    for (const batch of saved.pendingBatches) server.receive(decodeClientBatch(Board, batch));
    for (const commit of server.commitsSince(2)!) restored.receive(commit);
    assert.deepEqual(restored.state.cards.toObject(), { "#1": { name: "renamed" } }, "the server ran it on its own state");
    assert.deepEqual(restored.state.order.toArray(), ["#1", "later"]);
  });

  it("saves no action on the server, whose data keeps its format", () => {
    const { server, log, doc } = pending();
    server.receive(doc.checkpoint().pendingBatches[0]!);
    assert.equal(log.at(-1)?.type, "batch");
    for (const value of [server.checkpoint(), ...log]) {
      assert.equal(Object.hasOwn(value, "format"), false);
      assert.equal(JSON.stringify(value).includes("addNumbered"), false);
    }
    const entry = json(log.at(-1)!) as unknown as { batch: Record<string, JsonValue> }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A batch entry, as asserted.
    entry.batch.action = { name: "addNumbered", args: {} };
    assert.throws(() => decodeServerLogEntry(Board, entry), { name: "WireDecodeError", path: "/batch/action" });
  });

  it("refuses an action it cannot read", () => {
    const { doc } = pending();
    const batch = json(doc.checkpoint().pendingBatches[0]!);
    const decoded = decodeClientBatch(Board, batch);
    assert.ok(Object.isFrozen(decoded.action) && Object.isFrozen(decoded.action?.args));
    for (const [action, path] of [
      [null, "/action"], [{ name: "a" }, "/action/args"], [{ args: 1 }, "/action/name"], [{ name: "", args: 1 }, "/action/name"],
      [{ name: 1, args: 1 }, "/action/name"], [{ name: "a", args: 1, more: 1 }, "/action/more"], [{ name: "a", args: { deep: [undefined] } }, "/action/args/deep/0"],
    ] as const) {
      assert.throws(() => decodeClientBatch(Board, { ...batch, action }), (error) => error instanceof WireDecodeError && error.path === path, path);
      const checkpoint = { ...json(doc.checkpoint()), pendingBatches: [{ ...batch, action }] };
      assert.throws(() => decodeClientCheckpoint(Board, checkpoint), (error) => error instanceof WireDecodeError && error.path === `/pendingBatches/0${path}`, path);
    }
  });
});
