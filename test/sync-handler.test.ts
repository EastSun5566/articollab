import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
  createClient, createServer, decodeServerCommit, decodeSnapshot, defineDocument, list, value, WireDecodeError,
  type ServerCheckpoint,
} from "@articollab/core";
import {
  connectSync, createHttpTransport, createSyncHandler, SyncRequestError,
  type SyncAction, type SyncHandlerOptions,
} from "@articollab/sync";
import { runSyncAdapterDemo, serveFetch } from "../examples/sync-adapter.ts";
import { readServerSentEvents, type ServerSentEvent } from "../packages/sync/dist/sse.js";
import { syncRequest } from "./fixtures/sync-request.ts";
import { handlerInternals } from "../packages/sync/dist/http-handler.js";

const Board = defineDocument({ items: list<string>(), count: value(0) });
type Shape = typeof Board.definition;
const base = "http://sync.test/api/";

function setup(options: SyncHandlerOptions<Shape> = {}) {
  const server = createServer(Board);
  const handle = createSyncHandler(Board, server, options);
  const post = (route: string, body: unknown, headers: HeadersInit = { "Content-Type": "application/json" }) =>
    handle(syncRequest(base + route, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const get = (route: string) => handle(syncRequest(base + route));
  return { server, handle, post, get };
}
const batch = (clientId: string, seq: number, count = seq) =>
  ({ clientId, seq, baseSeq: 0, operations: [{ type: "value/set" as const, path: "count" as const, value: count }] });
const insert = (clientId: string, item: string) => ({
  clientId, seq: 1, baseSeq: 0, operations: [{
    type: "list/insert" as const, path: "items" as const, before: null,
    id: { bunchId: JSON.stringify([clientId, "items", 1]), counter: 0 }, value: item,
  }],
});

/** Serves a Fetch handler through the example's node:http bridge for real-socket tests. */
async function serve(t: TestContext, handle: (request: Request) => Promise<Response>): Promise<string> {
  const host = await serveFetch(handle);
  t.after(() => host.close());
  return host.url;
}

async function httpWriter(t: TestContext, handle: (request: Request) => Promise<Response>) {
  const transport = createHttpTransport({ url: base, fetch: (input, init) => handle(new Request(input, init)) });
  const writer = await connectSync(Board, { transport, pollInterval: 0, push: false, retry: { initialDelay: 60_000 } });
  t.after(() => writer.close());
  return writer;
}

describe("createSyncHandler", () => {
  it("registers, accepts batches and serves catch-up under any prefix", async () => {
    const h = setup();
    const registration = await h.post("clients", {});
    assert.equal(registration.status, 201);
    assert.equal(registration.headers.get("Cache-Control"), "no-store");
    const registered: unknown = await registration.json();
    assert.ok(typeof registered === "object" && registered !== null && "clientId" in registered && "snapshot" in registered);
    const { clientId } = registered;
    assert.equal(typeof clientId, "string");
    assert.equal(decodeSnapshot(Board, registered.snapshot).serverSeq, 0);
    const accepted = await h.post("batches", batch(String(clientId), 1));
    assert.equal(accepted.status, 204);
    assert.equal((await h.post("batches", batch(String(clientId), 1))).status, 204, "an identical retry replays");
    assert.deepEqual(await (await h.get("commits?since=0")).json(), { commits: h.server.commitsSince(0), readOnly: false });
    assert.deepEqual(await (await h.get("commits?since=1")).json(), { commits: [], readOnly: false });
  });

  it("gets concurrent commits and acknowledgements on the POSTs without another GET", async (t) => {
    const h = setup();
    const since: string[] = [];
    const writer = await httpWriter(t, request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/batches") && h.server.snapshot().serverSeq === 0) {
        h.server.write(({ items }) => { items.push("concurrent"); });
      }
      if (url.searchParams.has("since")) since.push(url.pathname + ":" + url.searchParams.get("since"));
      return h.handle(request);
    });
    writer.doc.state.count.value = 1;
    writer.doc.state.count.value = 2;
    assert.equal(await writer.sync(), true);
    assert.deepEqual(since, ["/api/commits:0", "/api/batches:0", "/api/batches:2"]);
    assert.deepEqual(writer.doc.state.items.toArray(), ["concurrent"]);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0);
    assert.deepEqual(writer.doc.checkpoint().snapshot, h.server.snapshot());
  });

  it("rejects a missing baseSeq without consuming the writer's sequence", async () => {
    const h = setup();
    const edit = batch(h.server.openClient(), 1);
    const { baseSeq: _, ...missing } = edit;
    const before = h.server.checkpoint();
    assert.equal((await h.post("batches", missing)).status, 400);
    assert.deepEqual(h.server.checkpoint(), before);
    assert.equal((await h.post("batches", edit)).status, 204);
  });

  it("validates the catch-up watermark before applying the batch", async () => {
    const h = setup();
    const edit = batch(h.server.openClient(), 1);
    for (const since of ["", "01", "0&since=1", "-1", "9007199254740992"]) {
      assert.equal((await h.post("batches?since=" + since, edit)).status, 400);
    }
    assert.equal((await h.post("batches?since=1", edit)).status, 409);
    assert.equal(h.server.snapshot().serverSeq, 0);
  });

  it("checks read access separately after saving, including for a replay", async () => {
    const events: string[] = [];
    let readable = false;
    const h = setup({
      authorize(_request, { action }) {
        events.push(action);
        return action === "catchUp" ? readable && { readOnly: true } : true;
      },
      saveCheckpoint() { events.push("save"); },
    });
    const edit = batch(h.server.openClient(), 1);
    const first = await h.post("batches?since=0", edit);
    assert.equal(first.status, 204);
    assert.equal(await first.text(), "");
    assert.deepEqual(events, ["submit", "save", "catchUp"]);
    readable = true;
    const retry = await h.post("batches?since=0", edit);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { commits: h.server.commitsSince(0), readOnly: true });
    assert.deepEqual(events, ["submit", "save", "catchUp", "submit", "catchUp"]);
    assert.equal(h.server.snapshot().serverSeq, 1);
  });

  it("uses a GET when the POST cannot return commits", async (t) => {
    const h = setup({ authorize: (req, { action }) => action !== "catchUp" || req.method === "GET" });
    const routes: string[] = [];
    const writer = await httpWriter(t, request => {
      routes.push(new URL(request.url).pathname);
      return h.handle(request);
    });
    writer.doc.state.count.value = 1;
    assert.equal(await writer.sync(), true);
    assert.deepEqual(routes, ["/api/clients", "/api/commits", "/api/batches", "/api/commits"]);
    assert.deepEqual(writer.doc.checkpoint().snapshot, h.server.snapshot());
  });

  it("recovers a lost POST response without submitting the saved edit twice", async (t) => {
    const h = setup();
    const replies: number[] = [];
    const writer = await httpWriter(t, async request => {
      const response = await h.handle(request);
      if (new URL(request.url).pathname.endsWith("/batches")) {
        replies.push(response.status);
        throw new Error("connection lost");
      }
      return response;
    });
    writer.doc.state.count.value = 1;
    assert.equal(await writer.sync(), false);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 1);
    assert.equal(await writer.sync(), true);
    assert.deepEqual(replies, [200]);
    assert.equal(h.server.snapshot().serverSeq, 1);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0);
  });

  it("resumes from a history gap reported by the POST", async (t) => {
    const server = createServer(Board, { maxHistory: 0 });
    const handle = createSyncHandler(Board, server);
    const routes: string[] = [];
    const writer = await httpWriter(t, request => {
      routes.push(new URL(request.url).pathname);
      return handle(request);
    });
    writer.doc.state.count.value = 1;
    assert.equal(await writer.sync(), true);
    assert.deepEqual(routes, ["/api/clients", "/api/commits", "/api/batches", "/api/resume"]);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0);
    assert.deepEqual(writer.doc.checkpoint().snapshot, server.snapshot());
  });

  it("keeps pending edits on malformed, incomplete or out-of-order POST replies", async (t) => {
    for (const invalid of [null, { commits: [] }, { commits: [], readOnly: false },
      { commits: [{ serverSeq: 99, source: { clientId: "other", seq: 1 }, operations: [] }], readOnly: false }]) {
      const h = setup();
      const writer = await httpWriter(t, request => new URL(request.url).pathname.endsWith("/batches")
        ? Promise.resolve(Response.json(invalid)) : h.handle(request));
      writer.doc.state.count.value = 1;
      await assert.rejects(writer.sync());
      assert.equal(writer.status, "failed");
      assert.equal(writer.doc.checkpoint().pendingBatches.length, 1);
    }
  });

  it("checks numeric options: TypeError for a non-number, RangeError for a bad number", async () => {
    const server = createServer(Board);
    for (const name of ["maxBodySize", "heartbeatInterval", "maxEventStreams", "maxSockets"] as const) {
      assert.throws(() => createSyncHandler(Board, server, { [name]: -1 }), RangeError, name);
      assert.throws(() => createSyncHandler(Board, server, { [name]: 1.5 }), RangeError, name);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong type on purpose.
      assert.throws(() => createSyncHandler(Board, server, { [name]: "1" as unknown as number }), TypeError, name);
    }
    const transport = createHttpTransport({ url: "http://sync.test/", fetch: () => Promise.reject(new Error("unused")) });
    for (const options of [{ pollInterval: -1 }, { pushTimeout: 0.5 }, { retry: { initialDelay: -1 } }, { retry: { maxDelay: Infinity } }]) {
      await assert.rejects(connectSync(Board, { transport, ...options }), RangeError, JSON.stringify(options));
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong type on purpose.
    await assert.rejects(connectSync(Board, { transport, pollInterval: "1" as unknown as number }), TypeError);
  });

  it("rejects invalid requests with fixed messages and no echo", async () => {
    const h = setup({ maxBodySize: 256 });
    const clientId = h.server.openClient();
    const cases: [Promise<Response>, number][] = [
      [h.get("unknown"), 404],
      [h.get("rejections"), 404],
      [h.get("clients"), 405],
      [h.post("commits", {}), 405],
      [h.get("commits"), 400],
      [h.get("commits?since=-1"), 400],
      [h.get("commits?since=01"), 400],
      [h.get("commits?since=1&since=2"), 400],
      [h.get("commits?since=9007199254740992"), 400],
      [h.post("batches", batch(clientId, 1), { "Content-Type": "text/plain" }), 415],
      [h.post("batches", "{<script>"), 400],
      [h.post("batches", { clientId, seq: 1, baseSeq: 0, operations: [{ type: "evil", path: "<script>" }] }), 400],
      [h.post("clients", { extra: true }), 400],
      [h.post("batches", { clientId, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: "x".repeat(300) }] }), 413],
      [h.post("batches", batch(clientId, 3)), 409],
      [h.post("batches", batch("client-99", 1)), 409],
    ];
    for (const [response, status] of cases) {
      const result = await response;
      assert.equal(result.status, status);
      const body = await result.text();
      assert.ok(!body.includes("<script>") && !body.includes("evil"), body);
    }
    const wrongMethod = await h.handle(syncRequest(base + "batches", { method: "PUT" }));
    assert.equal(wrongMethod.headers.get("Allow"), "POST");
    assert.equal(h.server.snapshot().serverSeq, 0);
  });

  it("reports an ahead watermark separately on catch-up and SSE, including Last-Event-ID", async (t) => {
    const h = setup({ maxEventStreams: 1 });
    for (const request of [
      syncRequest(base + "commits?since=1"),
      syncRequest(base + "events?since=1"),
      syncRequest(base + "events?since=0", { headers: { "Last-Event-ID": "1" } }),
    ]) {
      const response = await h.handle(request);
      assert.equal(response.status, 409);
      const body: unknown = await response.json();
      assert.deepEqual(body, { error: "Catch-up watermark is ahead of the server", code: "watermark_ahead" });
    }

    const transport = createHttpTransport({ url: base, fetch: (input, init) => h.handle(new Request(input, init)) });
    await assert.rejects(new Promise<void>((_resolve, reject) => {
      t.after(transport.subscribe!(1, {
        onOpen() { reject(new Error("An ahead stream must not open")); },
        onGap() { reject(new Error("An ahead watermark is not a history gap")); },
        onCommits() {}, onActivity() {}, onEnd: reject,
      }));
    }), { name: "SyncRequestError", status: 409, code: "watermark_ahead", retryable: false });
    const current = await h.get("events?since=0");
    assert.equal(current.status, 200, "a refused stream consumes no slot");
    await current.body?.cancel();
  });

  it("keeps a restored draft when the server rolls back behind its saved watermark", async (t) => {
    const original = createServer(Board);
    const clientId = original.openClient();
    const draftId = original.openClient();
    const earlier = original.checkpoint();
    original.receive(batch(clientId, 1));
    const draft = createClient(Board, { clientId: draftId, snapshot: original.snapshot(), onBatch() {} });
    draft.state.items.push("unsent");
    const checkpoint = draft.checkpoint();
    assert.equal(checkpoint.snapshot.serverSeq, 1);

    const rolledBack = createServer(Board, { checkpoint: earlier });
    const handle = createSyncHandler(Board, rolledBack, { allowRejections: true });
    const requests: string[] = [];
    const saves: typeof checkpoint[] = [];
    const sync = await connectSync(Board, {
      checkpoint, save: (saved) => { saves.push(saved); }, pollInterval: 0, push: false,
      transport: createHttpTransport({ url: base, fetch(input, init) {
        const request = new Request(input, init);
        const { pathname, search } = new URL(request.url);
        requests.push(`${request.method} ${pathname}${search}`);
        return handle(request);
      } }),
    });
    t.after(() => sync.close());
    await assert.rejects(sync.sync(), { name: "SyncRequestError", status: 409, code: "watermark_ahead", retryable: false });
    assert.equal(sync.status, "failed");
    await assert.rejects(sync.rejectPending(), (error) => error === sync.error);
    await assert.rejects(sync.restartFromSnapshot(), /requires a history gap/);
    assert.deepEqual(requests, ["GET /api/commits?since=1&articollab-protocol=5"]);
    assert.deepEqual(saves, [checkpoint]);
    assert.deepEqual(sync.doc.checkpoint(), checkpoint);
    assert.deepEqual(sync.doc.state.items.toArray(), ["unsent"]);
    assert.deepEqual(rolledBack.checkpoint(), earlier);
  });

  it("enables rejections only on request and asks authorize with the batch's writer", async () => {
    const asked: { action: SyncAction; clientId?: string }[] = [];
    const h = setup({ allowRejections: true, authorize: (_request, context) => { asked.push(context); return context.clientId !== "client-2"; } });
    const a = h.server.openClient(), b = h.server.openClient();
    assert.equal((await h.post("rejections", batch(a, 1))).status, 204);
    assert.equal((await h.post("batches", batch(b, 1))).status, 403);
    await h.get("commits?since=0");
    await h.post("clients", {});
    assert.deepEqual(asked, [
      { action: "reject", clientId: a }, { action: "submit", clientId: b }, { action: "catchUp" }, { action: "register" },
    ]);
    assert.deepEqual(h.server.snapshot().data.count, 0, "the rejection committed nothing");
  });

  it("saves before answering, serves no unsaved commit and fails closed when saving fails", async () => {
    const saves: number[] = [];
    let release: (() => void) | undefined;
    let failNext = false;
    const h = setup({ async saveCheckpoint(checkpoint: ServerCheckpoint<Shape>) {
      saves.push(checkpoint.snapshot.serverSeq);
      if (checkpoint.snapshot.serverSeq === 1) await new Promise<void>((resolve) => { release = resolve; });
      if (failNext) throw new Error("disk full");
    } });
    const clientId = h.server.openClient();
    const submitted = h.post("batches", batch(clientId, 1));
    await new Promise((resolve) => setImmediate(resolve));
    const catchUp = h.get("commits?since=0");
    let served = false;
    void catchUp.then(() => { served = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(served, false, "catch-up waits for the pending save");
    release!();
    assert.equal((await submitted).status, 204);
    const served1: unknown = await (await catchUp).json();
    assert.deepEqual(served1, { commits: h.server.commitsSince(0), readOnly: false });
    failNext = true;
    assert.equal((await h.post("batches?since=1", batch(clientId, 2))).status, 500);
    assert.equal((await h.get("commits?since=0")).status, 503);
    assert.equal((await h.post("clients", {})).status, 503);
    assert.deepEqual(saves, [1, 2]);
  });

  it("keeps two connectSync writers converged over real HTTP and maps statuses to retryability", async (t: TestContext) => {
    const server = createServer(Board);
    let outage = false;
    const handle = createSyncHandler(Board, server);
    const url = await serve(t, async (request) => {
      if (outage) return new Response("down", { status: 503 });
      if (request.headers.get("authorization") === "bad") return new Response("no", { status: 401 });
      return handle(request);
    });
    const a = await connectSync(Board, { transport: createHttpTransport({ url }), pollInterval: 0, retry: { initialDelay: 60_000 } });
    const b = await connectSync(Board, { transport: createHttpTransport({ url: new URL(url) }), pollInterval: 0 });
    a.doc.state.items.push("from A");
    b.doc.state.items.push("from B");
    assert.equal(await a.sync(), true);
    assert.equal(await b.sync(), true);
    assert.equal(await a.sync(), true);
    assert.deepEqual(a.doc.state.items.toArray(), b.doc.state.items.toArray());
    assert.equal(a.doc.state.items.length, 2);

    outage = true;
    a.doc.state.count.value = 1;
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "retrying");
    outage = false;
    assert.equal(await a.sync(), true);

    const denied = await connectSync(Board, { pollInterval: 0,
      transport: createHttpTransport({ url, headers: () => ({ authorization: "bad" }) }), checkpoint: b.doc.checkpoint() });
    await assert.rejects(denied.sync(), (error) => error instanceof SyncRequestError && error.status === 401 && !error.retryable);
    assert.equal(denied.status, "failed");
    for (const client of [a, b]) client.close();
  });

  it("carries each batch's baseSeq to the resolver, which sees the commits its writer had not", async () => {
    const seen: { baseSeq: number; concurrent: number[] | undefined }[] = [];
    const server = createServer(Board, { resolve(context) {
      seen.push({ baseSeq: context.batch.baseSeq, concurrent: context.concurrent?.commits.map((commit) => commit.serverSeq) });
      return context.batch.operations;
    } });
    const handle = createSyncHandler(Board, server);
    const transport = createHttpTransport({ url: base, fetch: async (input, init) => handle(new Request(input, init)) });
    const a = await connectSync(Board, { transport, pollInterval: 0 });
    const b = await connectSync(Board, { transport, pollInterval: 0 });
    a.doc.state.items.push("from A");
    b.doc.state.items.push("from B, made before A's arrived");
    assert.equal(await a.sync(), true);
    assert.equal(await b.sync(), true);
    assert.deepEqual(seen, [{ baseSeq: 0, concurrent: [] }, { baseSeq: 0, concurrent: [1] }]);
    for (const client of [a, b]) client.close();
  });

  it("runs the documented example: a lost response is acknowledged, not duplicated, then pushed", async () => {
    const result = await runSyncAdapterDemo();
    assert.deepEqual([...result.items].sort(), ["Pushed to A", "Written by A", "Written by B"]);
    assert.equal(result.serverSeq, 3);
  });

  it("restores a snapshot as a new commit, saved and then pushed", async () => {
    const saves: number[] = [];
    const h = setup({ saveCheckpoint(checkpoint) { saves.push(checkpoint.snapshot.serverSeq); } });
    const writer = h.server.openClient();
    h.server.receive(insert(writer, "kept"));
    // Kept as JSON, as an application stores versions.
    const version: unknown = JSON.parse(JSON.stringify(h.server.snapshot()));
    h.server.receive({ clientId: writer, seq: 2, baseSeq: 0, operations: [
      { type: "list/insert", path: "items", before: null, id: { bunchId: JSON.stringify([writer, "items", 2]), counter: 0 }, value: "later" },
      { type: "value/set", path: "count", value: 5 },
    ] });
    const stream = await h.get("events?since=2");
    const pushed: ServerSentEvent[] = [];
    void readServerSentEvents(stream.body!, (event) => { pushed.push(event); }).catch(() => {});
    const restored = await h.handle.restore(version);
    assert.ok(restored !== undefined);
    assert.equal(restored.commit.serverSeq, 3);
    assert.deepEqual(restored.commit.operations.map((operation) => operation.type).toSorted(), ["list/delete", "value/set"]);
    assert.deepEqual(saves, [3], "saved once, before it is pushed");
    assert.deepEqual(h.server.snapshot().data.items.values, ["kept"]);
    assert.equal(h.server.snapshot().data.count, 0);
    await until(() => pushed.some((event) => event.data.includes('"serverSeq":3')), "the pushed restore");
    // Nothing differs now: no commit and no save.
    assert.equal(await h.handle.restore(version), undefined);
    assert.deepEqual(saves, [3]);
    // A snapshot of another schema is refused before the server is touched.
    await assert.rejects(h.handle.restore(createServer(defineDocument({ other: value(1) })).snapshot()), WireDecodeError);
    assert.equal(h.server.snapshot().serverSeq, 3);
    await h.handle.close();
    await assert.rejects(h.handle.restore(version), /closing/);
  });

  it("restores through resolve, like any writer's batch", async () => {
    // A policy that never deletes items.
    const server = createServer(Board, { resolve: ({ batch: received }) =>
      received.operations.filter((operation) => operation.type !== "list/delete") });
    const handle = createSyncHandler(Board, server);
    const version = server.snapshot();
    const writer = server.openClient();
    server.receive({ clientId: writer, seq: 1, baseSeq: 0, operations: [
      { type: "list/insert", path: "items", before: null, id: { bunchId: JSON.stringify([writer, "items", 1]), counter: 0 }, value: "stays" },
      { type: "value/set", path: "count", value: 5 },
    ] });
    const restored = await handle.restore(version);
    assert.deepEqual(restored?.commit.operations.map((operation) => operation.type), ["value/set"]);
    assert.deepEqual(server.snapshot().data.items.values, ["stays"]);
    assert.equal(server.snapshot().data.count, 0);
  });
});

/** Collects a stream's events in the background. */
function listen(response: Response) {
  const events: ServerSentEvent[] = [];
  let pings = 0;
  assert.ok(response.body !== null);
  const done = readServerSentEvents(response.body, (event) => events.push(event), () => { pings++; });
  return { events, done, get activity() { return pings; },
    sequences: () => events.filter((event) => event.type === "commits").flatMap((event) => {
      const commits: unknown = JSON.parse(event.data);
      assert.ok(Array.isArray(commits));
      return commits.map((commit) => decodeServerCommit(Board, commit).serverSeq);
    }) };
}
const settle = async () => { for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve)); };

describe("createSyncHandler event streams", () => {
  it("limits queued UTF-8 bytes and closes only the stream that falls behind", async (t) => {
    // Keep clearInterval real so callbacks from previous HTTP tests can still clean up.
    const heartbeat = t.mock.method(globalThis, "setInterval");
    const saves: number[] = [];
    const h = setup({ maxEventStreams: 2, heartbeatInterval: 60_000, maxBodySize: 5 * 1024 * 1024,
      saveCheckpoint: (checkpoint) => { saves.push(checkpoint.snapshot.serverSeq); } });
    const slow = await h.get("events?since=0");
    assert.equal(slow.status, 200);
    t.after(async () => { if (!slow.body?.locked) await slow.body?.cancel(); });
    const abort = new AbortController();
    const fast = listen(await h.handle(syncRequest(base + "events?since=0", { signal: abort.signal })));
    t.after(async () => { abort.abort(); await fast.done; });

    const writer = h.server.openClient();
    const emptyFrame = `event: commits\nid: 1\ndata: ${JSON.stringify([{
      serverSeq: 1, source: { clientId: writer, seq: 1 }, operations: insert(writer, "").operations,
    }])}\n\n`;
    const bytes = 4 * 1024 * 1024;
    const access = 'event: access\ndata: {"readOnly":false}\n\n';
    const payloadBytes = bytes - Buffer.byteLength(access + emptyFrame);
    const payload = "😀".repeat(Math.floor(payloadBytes / 4)) + "x".repeat(payloadBytes % 4);
    assert.equal((await h.post("batches", insert(writer, payload))).status, 204);
    await settle();
    assert.deepEqual(fast.sequences(), [1]);

    assert.equal(heartbeat.mock.callCount(), 2);
    for (const { arguments: [ping] } of heartbeat.mock.calls) ping();
    const full = await h.get("events?since=1");
    t.after(() => full.body?.cancel());
    assert.equal(full.status, 503, "a skipped heartbeat does not release the slow reader's slot");

    assert.equal((await h.post("batches", batch(writer, 2))).status, 204);
    const resumed = await h.get("events?since=2");
    t.after(() => resumed.body?.cancel());
    assert.equal(resumed.status, 200, "overflow releases the slot before the slow reader drains");
    const queued = await slow.text();
    assert.equal(Buffer.byteLength(queued), bytes);
    assert.ok(queued.startsWith(access + "event: commits\nid: 1\n"));
    assert.ok(queued.endsWith("\n\n"));
    assert.ok(!queued.includes(": ping\n"));

    assert.equal((await h.post("batches", batch(writer, 3))).status, 204);
    await settle();
    assert.deepEqual(fast.sequences(), [1, 2, 3]);
    assert.deepEqual(saves, [1, 2, 3]);
    assert.deepEqual(await (await h.get("commits?since=1")).json(), { commits: h.server.commitsSince(1), readOnly: false });
  });

  it("admits concurrent event streams one at a time within the capacity limit", async (t) => {
    const h = setup({ maxEventStreams: 1, heartbeatInterval: 0 });
    const before = h.server.checkpoint();
    const responses = await Promise.all([h.get("events?since=0"), h.get("events?since=0")]);
    t.after(async () => { for (const response of responses) await response.body?.cancel(); });
    assert.deepEqual(responses.map((response) => response.status), [200, 503]);
    assert.deepEqual(h.server.checkpoint(), before);
    await responses[0].body?.cancel();
    const replacement = await h.get("events?since=0");
    t.after(() => replacement.body?.cancel());
    assert.equal(replacement.status, 200, "closing the admitted stream releases its slot");
  });

  it("keeps event streams disabled when their capacity is zero", async (t) => {
    const heartbeat = t.mock.method(globalThis, "setInterval");
    const h = setup({ maxEventStreams: 0 });
    const responses = await Promise.all([h.get("events?since=0"), h.get("events?since=0")]);
    assert.deepEqual(responses.map((response) => response.status), [503, 503]);
    for (const response of responses) await response.body?.cancel();
    assert.equal(heartbeat.mock.callCount(), 0);
  });

  for (const stage of ["before", "authorization", "queued-save"] as const) it(`does not retain an event stream aborted ${stage}`, async (t) => {
    const heartbeat = t.mock.method(globalThis, "setInterval");
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const abort = new AbortController();
    let authorizeFirst = true;
    const h = setup({ maxEventStreams: 1, heartbeatInterval: 1000, reauthorizeInterval: 0,
      async authorize(_request, context) {
        if (stage === "authorization" && context.action === "catchUp" && authorizeFirst) {
          authorizeFirst = false; entered.resolve(); await gate.promise;
        }
        return true;
      },
      async saveCheckpoint() {
        if (stage === "queued-save") { entered.resolve(); await gate.promise; }
      },
    });
    t.after(() => { abort.abort(); gate.resolve(); });
    let submitted: Promise<Response> | undefined;
    if (stage === "queued-save") {
      submitted = h.post("batches", batch(h.server.openClient(), 1));
      await entered.promise;
    }
    if (stage === "before") abort.abort();
    const pending = h.handle(syncRequest(base + "events?since=0", { signal: abort.signal }));
    if (stage === "authorization") await entered.promise;
    if (stage === "queued-save") {
      let answered = false;
      void pending.then(() => { answered = true; });
      await settle();
      assert.equal(answered, false, "stream creation waits for the pending save");
    }
    abort.abort(); gate.resolve();
    if (submitted !== undefined) assert.equal((await submitted).status, 204);
    const response = await pending;
    t.after(() => response.body?.cancel());
    assert.equal(response.status, 200);
    assert.equal(heartbeat.mock.callCount(), 0, "an aborted request starts no heartbeat");
    const replacement = await h.get("events?since=0");
    t.after(() => replacement.body?.cancel());
    assert.equal(replacement.status, 200, "the aborted request occupies no stream slot");
    const reader = response.body!.getReader();
    try { assert.deepEqual(await reader.read(), { done: true, value: undefined }); }
    finally { reader.releaseLock(); }
    assert.equal(heartbeat.mock.callCount(), 1, "only the live replacement starts a heartbeat");
  });

  it("releases a cancelled reader's slot and ignores its later abort", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = setup({ maxEventStreams: 1, heartbeatInterval: 1000 });
    const abort = new AbortController();
    const first = await h.handle(syncRequest(base + "events?since=0", { signal: abort.signal }));
    await first.body?.cancel();
    abort.abort();
    const replacement = await h.get("events?since=0");
    t.after(() => replacement.body?.cancel());
    assert.equal(replacement.status, 200);
    const excess = await h.get("events?since=0");
    assert.equal(excess.status, 503, "late cleanup does not free another stream's slot");
    await excess.body?.cancel();
    t.mock.timers.tick(1000);
    const reader = replacement.body!.getReader();
    try {
      assert.match(new TextDecoder().decode((await reader.read()).value), /^event: access/);
      const chunk = await reader.read();
      assert.equal(new TextDecoder().decode(chunk.value), ": ping\n\n");
      await reader.cancel();
    } finally { reader.releaseLock(); }
    t.mock.timers.tick(10_000);
  });

  it("sends saved commits after the watermark, then each new commit only once it is saved", async () => {
    let release: (() => void) | undefined;
    const h = setup({ async saveCheckpoint(checkpoint) {
      if (checkpoint.snapshot.serverSeq === 3) await new Promise<void>((resolve) => { release = resolve; });
    } });
    const clientId = h.server.openClient();
    for (const seq of [1, 2]) assert.equal((await h.post("batches", batch(clientId, seq))).status, 204);
    const abort = new AbortController();
    const response = await h.handle(syncRequest(base + "events?since=1", { signal: abort.signal }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const stream = listen(response);
    await settle();
    assert.deepEqual(stream.sequences(), [2]);
    assert.equal(stream.events[0]?.type, "access");
    assert.equal(stream.events[1]?.id, "2");
    const third = h.post("batches", batch(clientId, 3));
    await settle();
    assert.deepEqual(stream.sequences(), [2], "nothing is pushed while its checkpoint is still saving");
    release!();
    assert.equal((await third).status, 204);
    await settle();
    assert.deepEqual(stream.sequences(), [2, 3]);
    abort.abort();
    await stream.done;
  });

  it("resumes after Last-Event-ID, reports gaps, validates and limits streams", async () => {
    const h = setup({ maxEventStreams: 1, authorize: (request) => request.headers.get("x-deny") === null });
    const server = createServer(Board, { maxHistory: 1 });
    const narrow = createSyncHandler(Board, server);
    const clientId = h.server.openClient();
    for (const seq of [1, 2, 3]) await h.post("batches", batch(clientId, seq));
    const abort = new AbortController();
    const resumed = listen(await h.handle(syncRequest(base + "events?since=0", { signal: abort.signal, headers: { "Last-Event-ID": "2" } })));
    await settle();
    assert.deepEqual(resumed.sequences(), [3]);
    assert.equal((await h.get("events?since=0")).status, 503, "one stream at a time here");
    abort.abort();
    await resumed.done;
    await settle();
    const statuses = await Promise.all([
      h.get("events"), h.get("events?since=-1"), h.get("events?since=9"),
      h.handle(syncRequest(base + "events?since=0", { headers: { "x-deny": "1" } })),
      h.handle(syncRequest(base + "events?since=0", { method: "POST" })),
    ]);
    assert.deepEqual(statuses.map((response) => response.status), [400, 400, 409, 403, 405]);

    const other = server.openClient();
    for (const seq of [1, 2]) server.receive(batch(other, seq));
    const gap = listen(await narrow(syncRequest(base + "events?since=0")));
    await gap.done;
    assert.deepEqual(gap.events.map((event) => event.type), ["access", "gap"], "the stream ends after a gap");
  });

  it("sends heartbeats, pushes commits made outside the handler on notify() and closes streams when saving fails", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let failSave = false;
    const h = setup({ heartbeatInterval: 1000, saveCheckpoint() { if (failSave) throw new Error("disk full"); } });
    const stream = listen(await h.get("events?since=0"));
    await settle();
    const before = stream.activity;
    t.mock.timers.tick(1000); await settle();
    t.mock.timers.tick(1000); await settle();
    assert.equal(stream.activity, before + 4, "two comment lines and their blank lines");
    const clientId = h.server.openClient();
    h.server.receive(batch(clientId, 1)); // Outside the handler.
    await settle();
    assert.deepEqual(stream.sequences(), []);
    await h.handle.notify();
    await settle();
    assert.deepEqual(stream.sequences(), [1]);
    failSave = true;
    assert.equal((await h.post("batches?since=1", batch(clientId, 2))).status, 500);
    await stream.done;
    assert.equal((await h.get("events?since=0")).status, 503);
  });
});

/** Waits for `condition` using real timers. */
async function until(condition: () => boolean, what: string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("createSyncHandler close() and activity", () => {
  it("counts unsubscribed sockets separately from HTTP streams and reuses a closed socket's slot", async (t) => {
    const h = setup({ maxSockets: 2, maxEventStreams: 1, heartbeatInterval: 0 });
    t.after(() => h.handle.close());
    function accept() {
      const sent: string[] = [];
      const closed: (number | undefined)[] = [];
      const connection = h.handle.accept({ send(message) { sent.push(message); }, close(code) { closed.push(code); } },
        syncRequest(base + "socket"));
      return { connection, sent, closed };
    }

    const first = accept(), second = accept(), refused = accept();
    const before = h.server.checkpoint();
    refused.connection.message(JSON.stringify({ id: 1, type: "register" }));
    refused.connection.close();
    const catchUp = JSON.stringify({ id: 1, type: "commits", since: 0 });
    first.connection.message(catchUp);
    second.connection.message(catchUp);
    const stream = await h.get("events?since=0");
    t.after(() => stream.body?.cancel());
    assert.equal(stream.status, 200);
    assert.equal((await h.get("events?since=0")).status, 503);
    await settle();
    const reply = JSON.stringify({ id: 1, status: 200, body: { commits: [], readOnly: false } });
    assert.deepEqual(first.sent, [reply]);
    assert.deepEqual(second.sent, [reply]);
    assert.deepEqual(refused.closed, [1013]);
    assert.deepEqual(refused.sent, []);
    assert.deepEqual(h.server.checkpoint(), before);

    first.connection.close();
    first.connection.close();
    const replacement = accept();
    replacement.connection.message(catchUp);
    assert.deepEqual(accept().closed, [1013]);
    await settle();
    assert.deepEqual(replacement.sent, [reply]);
    assert.deepEqual(replacement.closed, []);
  });

  it("refuses every socket at zero capacity and keeps the shutdown close code", async () => {
    const h = setup({ maxSockets: 0 });
    const closed: (number | undefined)[] = [];
    const socket = { send() {}, close(code?: number) { closed.push(code); } };
    const request = syncRequest(base + "socket");
    h.handle.accept(socket, request);
    assert.equal((await h.get("commits?since=0")).status, 200);
    await h.handle.close();
    h.handle.accept(socket, request);
    assert.deepEqual(closed, [1013, 1001]);
  });

  it("ends streams and sockets, refuses later requests, and waits for accepted writes to save", async () => {
    let release!: () => void;
    const saves: number[] = [];
    const { server, handle, post, get } = setup({
      saveCheckpoint: (checkpoint) => new Promise<void>((resolve) => {
        saves.push(checkpoint.snapshot.serverSeq);
        release = resolve;
      }),
    });
    const clientId = server.openClient();
    const stream = await get("events?since=0");
    assert.equal(stream.status, 200);
    const sent: string[] = [];
    let closed: { code: number | undefined; reason: string | undefined } | undefined;
    const connection = handle.accept({ send(message) { sent.push(message); }, close(code, reason) { closed = { code, reason }; } },
      syncRequest(base + "socket"));
    const writing = post("batches", batch(clientId, 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(saves, [1], "the write is saving");
    const closing = handle.close();
    assert.equal(handle.close(), closing, "repeated calls share the outcome");
    assert.deepEqual(closed, { code: 1001, reason: "Server closing" });
    connection.message(JSON.stringify({ id: 1, type: "commits", since: 0 }));
    assert.deepEqual(sent, [], "a closed socket answers nothing");
    const reader = stream.body!.getReader();
    while (!(await reader.read()).done) { /* The stream ends. */ }
    const later = await get("commits?since=0");
    assert.equal(later.status, 503);
    assert.deepEqual(await later.json(), { error: "This document is closing; try again" });
    let done = false;
    void closing.then(() => { done = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(done, false, "close waits for the accepted write");
    release();
    await closing;
    assert.equal((await writing).status, 204);
  });

  it("refuses a request that was waiting for authorize when close() ran, and notifies nothing after it", async () => {
    let allow!: () => void;
    let saves = 0;
    const { server, handle, post } = setup({
      authorize: () => new Promise<boolean>((resolve) => { allow = () => { resolve(true); }; }),
      persist: { flush: async () => { saves++; } },
    });
    const clientId = server.openClient();
    const writing = post("batches", batch(clientId, 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await handle.close();
    allow();
    const response = await writing;
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "This document is closing; try again" });
    assert.equal(server.snapshot().serverSeq, 0, "the batch was not applied");
    await handle.notify();
    assert.equal(saves, 0, "nothing is saved through a closed handler");
    await assert.rejects(handlerInternals(handle).apply(() => 1), /closing/);
  });

  it("reports requests, event streams and sockets in progress, and storage failure", async () => {
    let fail = false;
    const { handle, get } = setup({ saveCheckpoint: () => { if (fail) throw new Error("disk full"); } });
    const internals = handlerInternals(handle);
    const seen: number[] = [];
    let failures = 0;
    internals.watch({ activity: (busy) => { seen.push(busy); }, failure: () => { failures++; } });
    const controller = new AbortController();
    const stream = await handle(syncRequest(base + "events?since=0", { signal: controller.signal }));
    assert.equal(stream.status, 200);
    assert.equal(internals.busy(), 1, "the open stream");
    const connection = handle.accept({ send() {}, close() {} }, syncRequest(base + "socket"));
    assert.equal(internals.busy(), 2);
    connection.close();
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(internals.busy(), 0);
    assert.deepEqual(seen, [1, 2, 1, 2, 1, 0], "the request and its stream, the request ending, a socket, then each closing");
    assert.equal((await get("commits?since=0")).status, 200);
    assert.equal(internals.busy(), 0);
    fail = true;
    const register = await handle(syncRequest(base + "clients", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
    assert.equal(register.status, 500);
    assert.equal(failures, 1);
    await assert.rejects(internals.apply(() => 7), /Checkpoint storage failed/, "a failed handler takes no more changes");
    const imitation = Object.assign(async () => new Response(), {
      accept: () => ({ message() {}, close() {} }), notify: async () => {}, reauthorize: async () => {}, restore: async () => undefined, close: async () => {},
    });
    assert.throws(() => handlerInternals(imitation), /Not a sync handler/);
  });
});

describe("push over real HTTP", () => {
  it("catches up over HTTP after an oversized initial push and resumes live delivery", async (t) => {
    const h = setup({ heartbeatInterval: 0 });
    const eventsSince: string[] = [], commitsSince: string[] = [];
    const writer = h.server.openClient();
    const large = "😀".repeat(1024 * 1024);
    const url = await serve(t, (request) => {
      const { pathname, searchParams } = new URL(request.url);
      const since = searchParams.get("since") ?? "";
      if (pathname.endsWith("/commits")) commitsSince.push(since);
      if (pathname.endsWith("/events")) {
        eventsSince.push(since);
        if (eventsSince.length === 1) {
          // A new saved commit lands between the first catch-up and the push subscription.
          h.server.receive(insert(writer, large));
          h.server.receive(batch(writer, 2, 20));
        }
      }
      return h.handle(request);
    });
    const a = await connectSync(Board, {
      transport: createHttpTransport({ url }), pollInterval: 0, retry: { initialDelay: 20, maxDelay: 100 },
    });
    t.after(() => a.close());
    const applied: number[] = [];
    a.doc.on("change", (event) => {
      if (event.origin === "server") applied.push(event.commit.serverSeq);
    });
    assert.equal(await a.sync(), true);
    await until(() => a.push === "open" && eventsSince.at(-1) === "2", "catch-up and reconnection");
    assert.deepEqual(eventsSince, ["0", "2"]);
    assert.ok(commitsSince.filter((since) => since === "0").length >= 2);
    assert.deepEqual(applied, [1, 2]);
    assert.deepEqual(a.doc.state.items.toArray(), [large]);
    assert.equal(a.doc.state.count.value, 20);

    h.server.receive(batch(writer, 3, 30));
    await h.handle.notify();
    await until(() => a.doc.state.count.value === 30, "the next pushed commit");
    assert.deepEqual(applied, [1, 2, 3]);
    a.doc.state.count.value = 40;
    assert.equal(await a.sync(), true);
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    assert.deepEqual(a.doc.checkpoint().snapshot, h.server.snapshot());
  });

  it("delivers commits without polling and reconnects after the server restarts", async (t: TestContext) => {
    const server = createServer(Board);
    let host = await serveFetch(createSyncHandler(Board, server, { heartbeatInterval: 200 }));
    const port = Number(new URL(host.url).port);
    t.after(() => host.close());
    let catchUps = 0;
    const counting: typeof fetch = async (input, init) => {
      if ((input instanceof Request ? input.url : input.toString()).includes("/commits?")) catchUps++;
      return fetch(input, init);
    };
    const a = await connectSync(Board, { pollInterval: 0, pushTimeout: 2000, retry: { initialDelay: 20, maxDelay: 100 },
      transport: createHttpTransport({ url: host.url, fetch: counting }) });
    const b = await connectSync(Board, { pollInterval: 0, push: false, transport: createHttpTransport({ url: host.url }) });
    t.after(() => { a.close(); b.close(); });
    await a.sync();
    await until(() => a.push === "open", "the push channel");
    const before = catchUps;
    b.doc.state.items.push("live");
    await b.sync();
    await until(() => a.doc.state.items.length === 1, "the pushed commit");
    assert.equal(catchUps, before, "delivered by push alone");

    await host.close();
    await until(() => a.push !== "open", "the channel to drop");
    host = await serveFetch(createSyncHandler(Board, server, { heartbeatInterval: 200 }), port);
    await until(() => a.push === "open", "reconnection");
    b.doc.state.items.push("after restart");
    await b.sync();
    await until(() => a.doc.state.items.length === 2, "the commit after restart");
    assert.deepEqual(a.doc.state.items.toArray(), b.doc.state.items.toArray());
  });
});
