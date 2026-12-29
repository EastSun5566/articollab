import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { describe, it, type TestContext } from "node:test";

import { PGlite } from "@electric-sql/pglite";
import { WebSocket, WebSocketServer } from "ws";
import { defineDocument, list } from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHost, createWebSocketTransport, forwardRequest, openServer,
  type SyncHost, type SyncHostOptions,
} from "@articollab/sync";
import { forwardUpgrade, toFetchRequest, toNodeListener } from "@articollab/sync/node";
import { syncRequest } from "./fixtures/sync-request.ts";
import { openPostgresServerStore, type PostgresClient } from "@articollab/sync/postgres";

const Board = defineDocument({ items: list<string>() });
type Shape = typeof Board.definition;

/** Starts listening and returns the address other hosts reach this one at. */
async function listen(http: Server): Promise<string> {
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A TCP listener.
}

/**
 * A host on its own HTTP server and its own pool of one shared database, as on its own machine. Its
 * upgrade handler forwards sockets for documents another host holds.
 */
async function startHost(t: TestContext, database: PGlite, options: Partial<SyncHostOptions<Shape>> = {}) {
  const pool: PostgresClient = { query: database.query.bind(database) };
  const http = createHttpServer();
  const address = await listen(http);
  const host: SyncHost<Shape> = createSyncHost(Board, {
    open: async (id) => openServer(Board, await openPostgresServerStore({ pool, document: id, address, leaseTtl: 60_000 })),
    ...options,
  });
  const sockets = new WebSocketServer({ noServer: true });
  http.on("request", toNodeListener(host));
  http.on("upgrade", (incoming, socket, head) => {
    void (async () => {
      const holder = await host.holderOf(toFetchRequest(incoming));
      if (holder !== undefined) { forwardUpgrade(incoming, socket, head, holder); return; }
      sockets.handleUpgrade(incoming, socket, head, (ws) => {
        const connection = host.accept(ws, toFetchRequest(incoming));
        ws.on("message", (data) => { connection.message(Array.isArray(data) ? Buffer.concat(data) : data); });
        ws.on("close", () => { connection.close(); });
      });
    })();
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await host.close();
    for (const ws of sockets.clients) ws.terminate();
    http.closeAllConnections();
    await new Promise((resolve) => { http.close(resolve); });
  };
  t.after(stop);
  return { host, address, url: `${address}/sync/board/`, stop };
}

const connect = (url: string) => connectSync(Board, { transport: createHttpTransport({ url }), pollInterval: 0, push: false });
const items = (sync: { doc: { state: { items: { toArray(): string[] } } } }) => sync.doc.state.items.toArray();

describe("several hosts", () => {
  it("says which host holds a document, with 421, when it does not forward", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await startHost(t, database), b = await startHost(t, database);
    const first = await connect(a.url);
    t.after(() => { first.close(); });
    const answer = await fetch(syncRequest(`${b.url}commits?since=0`));
    assert.equal(answer.status, 421);
    assert.equal(answer.headers.get("Retry-After"), "1");
    assert.deepEqual(await answer.json(), { error: "The document is held by another host", holder: a.address });
    assert.deepEqual(b.host.documents, [], "B did not open it");
    assert.equal(await b.host.holderOf(new Request(`${b.url}socket`)), a.address);
    assert.equal(await a.host.holderOf(new Request(`${a.url}socket`)), undefined);
    assert.equal(await b.host.holderOf(new Request(`${b.url}socket`, { headers: { "Articollab-Forwarded": "1" } })), undefined);
  });

  it("forwards HTTP requests and event streams to the holder, so writers on either host converge", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await startHost(t, database, { forward: forwardRequest }), b = await startHost(t, database, { forward: forwardRequest });
    const onA = await connect(a.url);
    const onB = await connectSync(Board, { transport: createHttpTransport({ url: b.url }), pollInterval: 0 }); // With push, over SSE.
    t.after(() => { onA.close(); onB.close(); });
    onB.doc.state.items.push("from B");
    assert.equal(await onB.sync(), true);
    onA.doc.state.items.push("from A");
    assert.equal(await onA.sync(), true);
    // B's event stream, forwarded to A, pushes A's commit.
    const deadline = Date.now() + 5000;
    while (items(onB).length < 2) {
      assert.ok(Date.now() < deadline, "the pushed commit");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(items(onB), items(onA));
    assert.deepEqual(b.host.documents, []);
    assert.deepEqual(a.host.documents, ["board"]);
  });

  it("enforces the front host's byte limit before forwarding, even while a body is still arriving", { timeout: 10_000 }, async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const cookies: (string | null)[] = [];
    const a = await startHost(t, database, {
      maxBodySize: 128,
      authorize: (request) => { cookies.push(request.headers.get("cookie")); return true; },
    });
    const b = await startHost(t, database, { maxBodySize: 16, forward: forwardRequest });
    const first = await connect(a.url);
    t.after(() => { first.close(); });
    cookies.length = 0;

    const body = "{}".padEnd(16);
    const headers = { "content-type": "application/json", cookie: "session=demo" };
    const accepted = await fetch(syncRequest(b.url + "clients", { method: "POST", headers, body }));
    assert.equal(accepted.status, 201);
    await accepted.json();
    assert.deepEqual(cookies, ["session=demo"]);

    const response = await fetch(syncRequest(b.url + "clients", { method: "POST", headers, body: body + " " }));
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "Body exceeds 16 bytes" });

    // The sender leaves the body open. The front must answer once the byte limit is crossed.
    for (const [url, limit] of [[b.url, 16], [a.url, 128]] as const) {
      const { promise, resolve, reject } = Promise.withResolvers<{ status: number | undefined; body: string }>();
      const request = httpRequest(url + "clients?articollab-protocol=4", { method: "POST", headers }, (reply) => {
        reply.setEncoding("utf8");
        let received = "";
        reply.on("data", (chunk: string) => { received += chunk; });
        reply.on("end", () => { resolve({ status: reply.statusCode, body: received }); });
        reply.on("error", reject);
      });
      t.after(() => { request.destroy(); });
      request.on("error", reject);
      request.write("😀".repeat(limit / 4));
      request.write("😀");
      const rejected = await promise;
      assert.equal(rejected.status, 413);
      assert.equal(rejected.body, JSON.stringify({ error: `Body exceeds ${limit} bytes` }));
    }
    assert.deepEqual(cookies, ["session=demo"], "neither over-limit request reached registration");
  });

  it("does not forward a forwarded request again, and answers 502 when the holder is gone", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await startHost(t, database, { forward: forwardRequest }), b = await startHost(t, database, { forward: forwardRequest });
    const first = await connect(a.url);
    t.after(() => { first.close(); });
    const forwarded = await fetch(syncRequest(`${b.url}commits?since=0`, { headers: { "Articollab-Forwarded": "1" } }));
    assert.equal(forwarded.status, 503);
    await forwarded.text();
    // A's lease, but no A to answer: as when its process died before the lease expired.
    await database.query("UPDATE articollab_leases SET address = 'http://127.0.0.1:1' WHERE document = 'board'");
    const unreachable = await fetch(syncRequest(`${b.url}commits?since=0`));
    assert.equal(unreachable.status, 502);
    assert.equal(unreachable.headers.get("Retry-After"), "1");
    await unreachable.text();
  });

  it("forwards WebSocket upgrades with their headers, and refuses a socket for a document held elsewhere", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const seen: (string | null)[] = [];
    const a = await startHost(t, database, { authorize: (request) => { seen.push(request.headers.get("authorization")); return true; } });
    const b = await startHost(t, database);
    const onA = await connect(a.url);
    t.after(() => { onA.close(); });
    // A browser-like socket through B, with a header the holder must see.
    class Authorized extends WebSocket {
      constructor(url: string | URL) { super(url, { headers: { Authorization: "Bearer token" } }); }
    }
    const socketUrl = `${b.url.replace("http", "ws")}socket`;
    const onB = await connectSync(Board, {
      transport: createWebSocketTransport({ url: socketUrl, WebSocket: Authorized }),
      pollInterval: 0, push: false,
    });
    t.after(() => { onB.close(); });
    onB.doc.state.items.push("over a forwarded socket");
    assert.equal(await onB.sync(), true);
    await onA.sync();
    assert.deepEqual(items(onA), ["over a forwarded socket"]);
    assert.ok(seen.includes("Bearer token"), "the holder saw the header");
    // A socket B accepts itself, as when an application forwards nothing: B closes it.
    const closes: [number, string][] = [];
    const refused = b.host.accept({ send() {}, close(code = 0, reason = "") { closes.push([code, reason]); } }, new Request(`${b.url}socket`));
    const deadline = Date.now() + 5000;
    while (closes.length === 0) {
      assert.ok(Date.now() < deadline, "the close");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    refused.close();
    assert.deepEqual(closes, [[1013, `Held by ${a.address}`]]);
  });

  it("lets another host take a document over once its holder stops", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await startHost(t, database, { forward: forwardRequest }), b = await startHost(t, database, { forward: forwardRequest });
    const opened = await connect(a.url); // A holds it first.
    t.after(() => { opened.close(); });
    const writer = await connect(b.url);
    t.after(() => { writer.close(); });
    writer.doc.state.items.push("before");
    assert.equal(await writer.sync(), true);
    assert.deepEqual(a.host.documents, ["board"]);
    await a.stop(); // Releases the lease.
    writer.doc.state.items.push("after");
    assert.equal(await writer.sync(), true);
    assert.deepEqual(b.host.documents, ["board"]);
    assert.deepEqual(items(writer), ["before", "after"]);
  });

  it("answers a forwarded upgrade with 502 when the holder is unreachable, closes without answering, or stalls", async (t) => {
    // Holders that do not answer the handshake: one that is gone, one that hangs up, one that says nothing.
    const silent = createNetServer((connection) => { connection.on("error", () => {}); });
    const hangUp = createNetServer((connection) => { connection.on("data", () => { connection.end(); }); });
    const holders: string[] = ["http://127.0.0.1:1"];
    for (const server of [hangUp, silent]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      holders.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); // oxlint-disable-line typescript/no-unsafe-type-assertion -- A TCP listener.
      t.after(() => { server.close(); });
    }
    let holder = "";
    const front = createHttpServer();
    front.on("upgrade", (incoming, socket, head) => { forwardUpgrade(incoming, socket, head, holder, { timeout: 200 }); });
    const address = await listen(front);
    t.after(() => { front.closeAllConnections(); front.close(); });
    const port = Number(new URL(address).port);
    /** What the client hears back before the connection closes. */
    const upgrade = (): Promise<string> => new Promise((resolve, reject) => {
      const client: Socket = netConnect({ host: "127.0.0.1", port }, () => {
        client.write("GET /sync/board/socket HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
          + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
      });
      let heard = "";
      client.on("data", (chunk) => { heard += chunk.toString(); });
      client.on("error", reject);
      client.on("close", () => { resolve(heard); });
      setTimeout(() => { client.destroy(); reject(new Error("The client socket still hangs")); }, 3000).unref();
    });
    for (holder of holders) assert.match(await upgrade(), /^HTTP\/1\.1 502 Bad Gateway\r\n/, holder);
  });
});
