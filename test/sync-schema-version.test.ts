import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { WebSocketServer, type RawData } from "ws";

import { createClient, createServer, decodeClientCheckpoint, defineDocument, list, type ServerDocument } from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, createWebSocketTransport, SyncRequestError,
  type CheckpointStore, type SyncTransport,
} from "@articollab/sync";
import { toFetchRequest } from "@articollab/sync/node";

const shape = { items: list<string>() };
const V1 = defineDocument(shape, { version: 1 });
const V2 = defineDocument(shape, { version: 2 });

/** The server's items, read through a client of its snapshot. */
const items = (server: ServerDocument<typeof shape>) =>
  createClient(V2, { clientId: "check", snapshot: server.snapshot(), onBatch() {} }).state.items.toArray();

/** A checkpoint store kept in memory across "reloads"; closing it keeps what it saved. */
function memoryStore() {
  let saved: unknown;
  return (): CheckpointStore => ({
    async load() { return saved === undefined ? undefined : structuredClone(saved); },
    async save(checkpoint) { saved = structuredClone(checkpoint); },
    async clear() { saved = undefined; },
    close() {},
  });
}

const bytes = (data: RawData) => Array.isArray(data) ? Buffer.concat(data) : data;

/** A V2 server behind one handler, reachable over in-process HTTP and over a real WebSocket. */
async function host(t: TestContext) {
  const server = createServer(V2);
  const handle = createSyncHandler(V2, server);
  const http = createHttpServer((_request, response) => { response.writeHead(404).end(); });
  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (incoming, socket, head) => {
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      const connection = handle.accept(ws, toFetchRequest(incoming));
      ws.on("message", (data) => { connection.message(bytes(data)); });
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
  const transports: Record<string, () => SyncTransport> = {
    http: () => createHttpTransport({ url: "http://sync.test/api/", fetch: (input, init) => handle(new Request(input, init)) }),
    socket: () => createWebSocketTransport({ url: `ws://127.0.0.1:${port}/sync/socket` }),
  };
  return { server, transports };
}

describe("schema versions over sync", () => {
  for (const kind of ["http", "socket"]) {
    it(`stops a writer on another schema version at its first edit, over ${kind}, and serves a current one`, { timeout: 10_000 }, async (t) => {
      const { server, transports } = await host(t);
      const old = await connectSync(V1, { transport: transports[kind]!(), pollInterval: 0, push: false, retry: { initialDelay: 10 } });
      t.after(() => { old.close(); });
      assert.equal(await old.sync(), true, "reading needs no version check");
      old.doc.state.items.push("from old code");
      await assert.rejects(old.sync(), SyncRequestError);
      assert.equal(old.status, "failed");
      assert.ok(old.error instanceof SyncRequestError);
      assert.deepEqual([old.error.status, old.error.code, old.error.retryable], [409, "schema_version", false]);
      assert.match(old.error.message, /another schema version/);
      assert.deepEqual(items(server), [], "nothing from the old writer was applied");

      // After a reload with the new code, a writer on the current version edits as usual.
      const current = await connectSync(V2, { transport: transports[kind]!(), pollInterval: 0, push: false });
      t.after(() => { current.close(); });
      current.doc.state.items.push("from new code");
      assert.equal(await current.sync(), true);
      assert.deepEqual(items(server), ["from new code"]);
    });
  }

  it("drops edits saved by old code before connecting, as recovery.md shows", { timeout: 10_000 }, async (t) => {
    const { server, transports } = await host(t);
    const open = memoryStore();
    const old = await connectSync(V1, { transport: transports.http!(), store: open(), pollInterval: 0, push: false });
    old.doc.state.items.push("from old code");
    await assert.rejects(old.sync(), SyncRequestError);
    old.close();

    // The reload, with the new code: the store still holds the old edit.
    const store = open();
    const saved = await store.load();
    assert.notEqual(saved, undefined);
    const { pendingBatches } = decodeClientCheckpoint(V2, saved);
    assert.ok(pendingBatches.some((batch) => batch.version !== V2.version));
    await store.clear();
    const current = await connectSync(V2, { transport: transports.http!(), store, pollInterval: 0, push: false });
    t.after(() => { current.close(); });
    current.doc.state.items.push("from new code");
    assert.equal(await current.sync(), true);
    assert.deepEqual(items(server), ["from new code"]);
  });
});
