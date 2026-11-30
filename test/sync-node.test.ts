import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { WebSocket as NodeWebSocket, WebSocketServer, type RawData } from "ws";

import { createServer, defineDocument, list } from "@articollab/core";
import { connectSync, createSyncHost, createWebSocketTransport } from "@articollab/sync";
import { toFetchRequest, toNodeListener } from "@articollab/sync/node";

const Board = defineDocument({ items: list<string>() });

const settle = async () => { for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve)); };

/** Listens on a free localhost port until the test ends; returns its `http://` origin. */
async function listen(t: TestContext, http: Server): Promise<string> {
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => new Promise<void>((resolve) => {
    http.close(() => { resolve(); });
    http.closeAllConnections();
  }));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A TCP listener.
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

/** Serves `handle` through `toNodeListener`. */
function serve(t: TestContext, handle: (request: Request) => Response | Promise<Response>) {
  return listen(t, createHttpServer(toNodeListener(handle)));
}

/** The Request `toFetchRequest` builds for one request to a server, sent with `headers`. */
async function received(t: TestContext, path: string, headers: Record<string, string> = {}) {
  const seen = Promise.withResolvers<Request>();
  const origin = await listen(t, createHttpServer((incoming, outgoing) => {
    seen.resolve(toFetchRequest(incoming));
    outgoing.end();
  }));
  const { port } = new URL(origin);
  // fetch() sets Host itself, so send the request with node:http.
  const { request } = await import("node:http");
  await new Promise<void>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers }, (response) => { response.resume(); response.on("end", resolve); })
      .on("error", reject).end();
  });
  return seen.promise;
}

describe("toNodeListener", () => {
  it("passes the method, headers and body to the handler and answers with its response", async (t) => {
    const origin = await serve(t, async (request) => Response.json({
      method: request.method,
      path: new URL(request.url).pathname,
      type: request.headers.get("content-type"),
      body: await request.text(),
    }, { status: 201 }));
    const response = await fetch(`${origin}/sync/a/batches?x=1`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{\"n\":1}",
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { method: "POST", path: "/sync/a/batches", type: "application/json", body: "{\"n\":1}" });
  });

  it("sends every Set-Cookie header", async (t) => {
    const origin = await serve(t, () => {
      const headers = new Headers({ "Cache-Control": "no-store" });
      headers.append("Set-Cookie", "a=1; Path=/");
      headers.append("Set-Cookie", "b=2; Path=/");
      return new Response("ok", { headers });
    });
    const response = await fetch(origin);
    assert.deepEqual(response.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), "ok");
  });

  it("answers 500 when the handler throws or rejects", async (t) => {
    for (const handle of [() => { throw new Error("thrown"); }, () => Promise.reject(new Error("rejected"))]) {
      const origin = await serve(t, handle);
      const response = await fetch(origin);
      assert.equal(response.status, 500);
      assert.equal(await response.text(), "Internal Server Error");
    }
  });

  it("streams each chunk as the handler produces it", async (t) => {
    const encoder = new TextEncoder();
    const next = Promise.withResolvers<void>();
    const origin = await serve(t, () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode("data: one\n\n"));
        await next.promise;
        controller.enqueue(encoder.encode("data: two\n\n"));
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const response = await fetch(origin);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    assert.equal(decoder.decode((await reader.read()).value), "data: one\n\n");
    next.resolve();
    assert.equal(decoder.decode((await reader.read()).value), "data: two\n\n");
    assert.equal((await reader.read()).done, true);
  });

  it("aborts the request's signal when the client disconnects", async (t) => {
    const aborted = Promise.withResolvers<void>();
    const origin = await serve(t, (request) => {
      request.signal.addEventListener("abort", () => { aborted.resolve(); });
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
    });
    const client = new AbortController();
    const response = await fetch(origin, { signal: client.signal });
    await response.body!.getReader().read();
    client.abort();
    await aborted.promise;
  });

  for (const disconnect of [false, true]) {
    it(`waits for ${disconnect ? "disconnect" : "drain"} before pulling again after a backed-up write`, async (t) => {
      const blocked = Promise.withResolvers<ServerResponse>();
      const cancelled = Promise.withResolvers<void>();
      const encoder = new TextEncoder();
      const chunks = ["first", "second"];
      let pulls = 0;
      const listener = toNodeListener(async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[pulls++];
          assert.ok(chunk !== undefined);
          controller.enqueue(encoder.encode(chunk));
          if (pulls === chunks.length) controller.close();
        },
        cancel() { cancelled.resolve(); },
      }, { highWaterMark: 0 })));
      const origin = await listen(t, createHttpServer((request: IncomingMessage, response: ServerResponse) => {
        const write = response.write.bind(response);
        let writes = 0;
        t.mock.method(response, "write", (chunk: Uint8Array) => {
          const ready = write(chunk);
          if (++writes === 1) { blocked.resolve(response); return false; }
          return ready;
        });
        listener(request, response);
      }));
      const response = await fetch(origin);
      t.after(async () => { if (!response.body?.locked) await response.body?.cancel().catch(() => {}); });
      const outgoing = await blocked.promise;
      await settle();
      assert.equal(pulls, 1);
      assert.equal(outgoing.listenerCount("drain"), 1);
      if (disconnect) {
        outgoing.destroy();
        await cancelled.promise;
        assert.equal(pulls, 1);
      } else {
        outgoing.emit("drain");
        assert.equal(await response.text(), "firstsecond");
        assert.equal(pulls, 2);
      }
      assert.equal(outgoing.listenerCount("drain"), 0);
    });
  }
});

describe("toFetchRequest", () => {
  it("keeps every header, repeated ones included", async (t) => {
    const request = await received(t, "/sync/a/socket", { Cookie: "session=1", Authorization: "Bearer token", "X-Tag": "one" });
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("cookie"), "session=1");
    assert.equal(request.headers.get("authorization"), "Bearer token");
    assert.equal(request.headers.get("x-tag"), "one");
    assert.equal(request.body, null);
  });

  it("takes the URL's host from the Host header and keeps the path as sent", async (t) => {
    assert.equal((await received(t, "/sync/a/socket?x=1", { Host: "notes.example:8080" })).url, "http://notes.example:8080/sync/a/socket?x=1");
    assert.equal((await received(t, "//other.example/sync", { Host: "notes.example" })).url, "http://notes.example//other.example/sync");
  });

  it("falls back to localhost for a Host that would change the path", async (t) => {
    for (const host of ["other.example/sync", "user@other.example", "a b"]) {
      assert.equal((await received(t, "/sync/a/socket", { Host: host })).url, "http://localhost/sync/a/socket", host);
    }
  });

  it("gives a WebSocket upgrade's headers to the host's authorization", async (t) => {
    const host = createSyncHost(Board, {
      open: async () => ({ server: createServer(Board), flush: async () => {}, close: async () => {} }),
      authorizeDocument: (request) => request.headers.get("cookie") === "session=ok",
    });
    t.after(() => host.close());
    const http = createHttpServer(toNodeListener(host));
    const sockets = new WebSocketServer({ noServer: true });
    http.on("upgrade", (incoming, socket, head) => {
      sockets.handleUpgrade(incoming, socket, head, (ws) => {
        const connection = host.accept(ws, toFetchRequest(incoming));
        ws.on("message", (data: RawData) => { connection.message(Array.isArray(data) ? Buffer.concat(data) : data); });
        ws.on("close", () => { connection.close(); });
      });
    });
    t.after(() => { for (const ws of sockets.clients) ws.terminate(); });
    const url = `${(await listen(t, http)).replace("http", "ws")}/sync/board/socket`;

    const refused = new NodeWebSocket(url);
    const code = await new Promise<number>((resolve) => { refused.once("close", resolve); });
    assert.equal(code, 1008);

    const cookie = "session=ok";
    class SignedIn extends NodeWebSocket { constructor(target: string) { super(target, { headers: { cookie } }); } }
    const client = await connectSync(Board, { transport: createWebSocketTransport({ url, WebSocket: SignedIn }) });
    t.after(() => { client.close(); });
    client.doc.state.items.push("hello");
    await client.sync();
    assert.equal(client.status, "idle");
  });
});
