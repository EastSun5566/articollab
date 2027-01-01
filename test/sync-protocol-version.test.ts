import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { WebSocket, WebSocketServer, type RawData } from "ws";

import { createServer, defineDocument, list } from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, createWebSocketTransport, SYNC_PROTOCOL, SyncRequestError,
  type SyncTransport, type WebSocketLike,
} from "@articollab/sync";
import { toFetchRequest } from "@articollab/sync/node";

const Board = defineDocument({ items: list<string>() });
const bytes = (data: RawData) => Array.isArray(data) ? Buffer.concat(data) : data;

/**
 * One handler over in-process HTTP and a real WebSocket. Setting `speak.version` stands in for a
 * client of another release: it rewrites the protocol version that every later request names.
 */
async function host(t: TestContext) {
  const speak: { version?: string } = {};
  const server = createServer(Board);
  const handle = createSyncHandler(Board, server);
  const seen: { requests: string[]; sockets: string[] } = { requests: [], sockets: [] };
  const http = createHttpServer((_request, response) => { response.writeHead(404).end(); });
  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (incoming, socket, head) => {
    seen.sockets.push(incoming.url ?? "");
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      let request = toFetchRequest(incoming);
      const { version } = speak;
      if (version !== undefined) request = new Request(request.url.replace(/articollab-protocol=\d+/, `articollab-protocol=${version}`), request);
      const connection = handle.accept(ws, request);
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
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    seen.requests.push(`${url.pathname.slice(url.pathname.lastIndexOf("/") + 1)}${url.search}`);
    assert.equal(request.headers.has("articollab-protocol"), false, "no header that would need a CORS preflight");
    if (speak.version !== undefined) url.searchParams.set("articollab-protocol", speak.version);
    return handle(new Request(url, request));
  };
  const transports: Record<string, () => SyncTransport> = {
    http: () => createHttpTransport({ url: "http://sync.test/api/", fetch }),
    socket: () => createWebSocketTransport({ url: `ws://127.0.0.1:${port}/sync/socket?token=a%20b+c` }),
  };
  /** Ends the open sockets, as a server restart does: clients reconnect with a new upgrade request. */
  const restart = () => { for (const ws of sockets.clients) ws.terminate(); };
  return { server, handle, port, seen, speak, restart, transports };
}

/** A raw socket request, as any client may send it, and its reply. */
async function socketReply(port: number, query: string, message: Record<string, unknown>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/sync/socket${query}`);
  await once(ws, "open");
  ws.send(JSON.stringify(message));
  const data = await new Promise<RawData>((resolve) => { ws.once("message", resolve); });
  ws.close();
  return JSON.parse(new TextDecoder().decode(bytes(data))) as unknown;
}

describe("sync protocol versions", () => {
  it("names protocol 5 on every request of both transports", { timeout: 10_000 }, async (t) => {
    assert.equal(SYNC_PROTOCOL, 5);
    const { seen, transports } = await host(t);
    for (const kind of ["http", "socket"]) {
      const sync = await connectSync(Board, { transport: transports[kind]!(), pollInterval: 0 });
      t.after(() => { sync.close(); });
      sync.doc.state.items.push(kind);
      assert.equal(await sync.sync(), true);
    }
    for (const route of ["clients?", "batches?", "commits?", "events?"]) {
      assert.ok(seen.requests.some((request) => request.startsWith(route)), route);
    }
    for (const request of seen.requests) assert.match(request, /^(clients\?|(batches|commits|events)\?since=\d+&)articollab-protocol=5$/, request);
    // The rest of the socket URL is kept as written, so a signed token in it still verifies.
    assert.deepEqual(seen.sockets, ["/sync/socket?token=a%20b+c&articollab-protocol=5"]);
  });

  it("adds the protocol to any WebSocket URL without changing the rest", async () => {
    const opened: string[] = [];
    class Recorder implements WebSocketLike {
      private onClose?: (event: unknown) => void;
      constructor(url: string) { opened.push(url); queueMicrotask(() => this.onClose?.({})); }
      send() {}
      close() {}
      addEventListener(type: string, listener: (event: unknown) => void) { if (type === "close") this.onClose = listener; }
    }
    for (const url of ["ws://h/s", "ws://h/s?", "ws://h/s?a=1&", "ws://h/s?a=%2B#f", "/relative/socket", "/relative?x=y#f"]) {
      await assert.rejects(createWebSocketTransport({ url: () => url, WebSocket: Recorder }).register());
    }
    assert.deepEqual(opened, [
      "ws://h/s?articollab-protocol=5", "ws://h/s?articollab-protocol=5", "ws://h/s?a=1&articollab-protocol=5",
      "ws://h/s?a=%2B&articollab-protocol=5#f", "/relative/socket?articollab-protocol=5", "/relative?x=y&articollab-protocol=5#f",
    ]);
  });

  for (const kind of ["http", "socket"]) {
    it(`refuses a new client of a protocol the server does not serve, over ${kind}`, { timeout: 10_000 }, async (t) => {
      const { speak, transports } = await host(t);
      speak.version = "6";
      await assert.rejects(connectSync(Board, { transport: transports[kind]!(), pollInterval: 0, push: false }), (error) => {
        assert.ok(error instanceof SyncRequestError);
        assert.deepEqual([error.status, error.code, error.retryable], [409, "protocol_version", false]);
        assert.match(error.message, /sync protocol version/);
        return true;
      });
    });

    it(`stops a writer once the server no longer serves its protocol, over ${kind}, and keeps its edits`, { timeout: 10_000 }, async (t) => {
      const { server, speak, restart, transports } = await host(t);
      let saved: unknown;
      const sync = await connectSync(Board, { transport: transports[kind]!(), pollInterval: 0, push: false,
        retry: { initialDelay: 10 }, save(checkpoint) { saved = checkpoint; } });
      t.after(() => { sync.close(); });
      sync.doc.state.items.push("sent");
      assert.equal(await sync.sync(), true);
      // The server is replaced by one that no longer serves this client's protocol.
      speak.version = "6";
      restart();
      sync.doc.state.items.push("kept");
      // Over a socket, the request that finds it closed is retried, on a new socket.
      await sync.sync().catch(() => {});
      for (let wait = 0; sync.status !== "failed" && wait < 200; wait++) await new Promise((resolve) => { setTimeout(resolve, 10); });
      assert.equal(sync.status, "failed");
      assert.ok(sync.error instanceof SyncRequestError);
      assert.deepEqual([sync.error.status, sync.error.code, sync.error.retryable], [409, "protocol_version", false]);
      assert.deepEqual(sync.doc.state.items.toArray(), ["sent", "kept"]);
      assert.equal(sync.doc.checkpoint().pendingBatches.length, 1);
      assert.deepEqual(saved, sync.doc.checkpoint(), "the pending edit is saved");
      assert.equal(server.snapshot().serverSeq, 1, "only the edit sent before was applied");
    });
  }

  it("refuses missing and unsupported versions before routing or registering a writer", async (t) => {
    const { handle, port, server } = await host(t);
    const before = server.checkpoint();
    const refusal = { error: "The client speaks a sync protocol version the server does not serve", code: "protocol_version",
      protocol: { oldest: 5, newest: 5 } };
    for (const version of ["", "1", "2", "3", "4", "6"]) {
      const query = version ? `?articollab-protocol=${version}` : "";
      for (const path of ["clients", "batches", "no-such-route"]) {
        const response = await handle(new Request(`http://sync.test/api/${path}${query}`, { method: "POST", body: "{}" }));
        assert.equal(response.status, 409, path);
        assert.deepEqual(await response.json(), refusal);
      }
      assert.deepEqual(await socketReply(port, query, { id: 7, type: "register" }), { id: 7, status: 409, body: refusal });
    }
    assert.deepEqual(server.checkpoint(), before);
  });

  it("refuses a protocol version it cannot read", async (t) => {
    const { handle, port } = await host(t);
    const invalid: [string, Record<string, string>][] = [
      ["", { "Articollab-Protocol": "abc" }], ["", { "Articollab-Protocol": "0" }], ["", { "Articollab-Protocol": "1.0" }],
      ["", { "Articollab-Protocol": "01" }], ["", { "Articollab-Protocol": "1, 2" }],
      ["?articollab-protocol=1&articollab-protocol=2", {}], ["?articollab-protocol=5", { "Articollab-Protocol": "3" }],
      ["?articollab-protocol=3", { "Articollab-Protocol": "5" }], ["?articollab-protocol=5&articollab-protocol=3", {}],
    ];
    for (const [query, headers] of invalid) {
      const response = await handle(new Request(`http://sync.test/api/commits${query ? `${query}&` : "?"}since=0`, { headers }));
      assert.equal(response.status, 400, `${query} ${JSON.stringify(headers)}`);
    }
    // The same version in both places is one version.
    const both = await handle(new Request("http://sync.test/api/commits?articollab-protocol=5&since=0", { headers: { "Articollab-Protocol": "5" } }));
    assert.equal(both.status, 200);
    // Fetch joins a repeated header with ", ": the same version sent twice is still one version.
    const repeated = (...values: string[]) => {
      const headers = new Headers();
      for (const value of values) headers.append("Articollab-Protocol", value);
      return handle(new Request("http://sync.test/api/commits?since=0", { headers }));
    };
    assert.equal((await repeated("5", "5")).status, 200);
    assert.equal((await repeated("1", "2")).status, 400);
    assert.equal((await repeated("1", "")).status, 400);
    const reply = await socketReply(port, "?articollab-protocol=x", { id: 2, type: "register" });
    assert.ok(typeof reply === "object" && reply !== null && "status" in reply);
    assert.equal(reply.status, 400);
  });
});
