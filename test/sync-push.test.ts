import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
  createServer, decodeClientBatch, defineDocument, list, value, type ClientBatch, type CreateServerOptions,
} from "@articollab/core";
import {
  connectSync, createHttpTransport, SyncRequestError,
  type SyncClient, type SyncPushState, type SyncSubscription, type SyncTransport,
} from "@articollab/sync";
import { fuzzSeeds, seededRandom } from "./random.ts";

const Board = defineDocument({ items: list<string>(), count: value(0) });
type Shape = typeof Board.definition;
const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise((resolve) => setImmediate(resolve)); };

/** What the hub does with one delivery to one subscriber. */
type Delivery = "deliver" | "drop" | "duplicate" | "hold";

/** An in-process server whose transports push every new commit to their subscribers, with injectable faults. */
function hub(options: CreateServerOptions<Shape> = {}) {
  const server = createServer(Board, options);
  const subscribers = new Set<{ sent: number; handlers: SyncSubscription; held: unknown[] }>();
  let delivery: () => Delivery = () => "deliver";
  let lose: () => "before" | "after" | undefined = () => undefined;

  function broadcast(): void {
    for (const subscriber of [...subscribers]) {
      const commits = server.commitsSince(subscriber.sent);
      if (commits === null) { subscriber.handlers.onGap(); subscribers.delete(subscriber); continue; }
      if (commits.length === 0) continue;
      subscriber.sent = commits.at(-1)!.serverSeq;
      const payload = wire(commits);
      const mode = delivery();
      if (mode === "drop") continue;
      if (mode === "hold") { subscriber.held.push(payload); continue; }
      subscriber.handlers.onCommits(payload);
      if (mode === "duplicate") subscriber.handlers.onCommits(payload);
      // Held deliveries arrive late and out of order.
      for (const late of subscriber.held.splice(0).toReversed()) subscriber.handlers.onCommits(late);
    }
  }
  function transport(config: { push?: boolean } = {}): SyncTransport & { readonly gets: number[]; readonly opened: number[]; closed(): number } {
    const gets: number[] = [], opened: number[] = [];
    const state = { closed: 0 };
    async function apply(kind: "submit" | "reject", batch: ClientBatch): Promise<void> {
      const fault = lose();
      if (fault === "before") throw new Error("request lost");
      const decoded = decodeClientBatch(Board, wire(batch));
      if (kind === "submit") server.receive(decoded); else server.reject(decoded);
      broadcast();
      if (fault === "after") throw new Error("response lost");
    }
    const base: SyncTransport = {
      async register() { return { clientId: server.openClient(), snapshot: wire(server.snapshot()) }; },
      submit: (batch) => apply("submit", batch),
      reject: (batch) => apply("reject", batch),
      async commitsSince(watermark) { gets.push(watermark); return wire(server.commitsSince(watermark)); },
    };
    const result = Object.assign(base, { gets, opened, closed: () => state.closed });
    if (config.push === false) return result;
    return Object.assign(result, {
      subscribe(watermark: number, handlers: SyncSubscription) {
        opened.push(watermark);
        const subscriber = { sent: watermark, handlers, held: [] as unknown[] };
        subscribers.add(subscriber);
        queueMicrotask(() => { handlers.onOpen(); broadcast(); });
        return () => { state.closed++; subscribers.delete(subscriber); };
      },
    });
  }
  return { server, transport, subscribers, broadcast,
    deliver(next: () => Delivery) { delivery = next; }, faults(next: typeof lose) { lose = next; } };
}

function pushStates(client: SyncClient<Shape>) {
  const seen: SyncPushState[] = [];
  client.on("push", (state) => seen.push(state));
  return seen;
}

describe("connectSync push", () => {
  for (const firstFailure of ["subscription", "push listener", "status listener", "store"] as const) {
    it(`finishes reentrant close when the ${firstFailure} throws first`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      const base = hub().transport({ push: false });
      const subscriptionFailure = new Error("Subscription close failed");
      const listenerFailure = new Error("Listener failed");
      const storeFailure = new Error("Store close failed");
      const closeSubscription = t.mock.fn(() => {
        if (firstFailure === "subscription") throw subscriptionFailure;
      });
      const closeStore = t.mock.fn(() => { throw storeFailure; });
      const closeTransport = t.mock.fn(() => { throw new Error("Transport close failed"); });
      const publish = Promise.withResolvers<void>();
      const publishPresence = t.mock.fn(() => publish.promise);
      let subscription: SyncSubscription | undefined;
      const client = await connectSync(Board, {
        store: {
          async load() { return undefined; },
          async save() {},
          async clear() {},
          close: closeStore,
        },
        presence: { republishInterval: 1 },
        transport: {
          ...base, close: closeTransport, publishPresence,
          subscribe(_watermark, handlers) {
            subscription = handlers;
            handlers.onOpen();
            return closeSubscription;
          },
        },
      });
      t.after(() => { publish.resolve(); client.close(); });
      await client.sync();
      subscription!.onPresence!({ clientId: "peer", state: { selected: 1 } });
      client.presence.set({ selected: 0 });
      const notifications: string[] = [];
      client.presence.on("change", () => { notifications.push("presence"); });
      client.on("push", (state) => {
        notifications.push(state);
        if (firstFailure === "push listener") throw listenerFailure;
      });
      client.on("status", (status) => {
        notifications.push(status);
        client.close();
        if (firstFailure !== "store") throw listenerFailure;
      });
      const expected = firstFailure === "subscription" ? subscriptionFailure :
        firstFailure === "store" ? storeFailure : listenerFailure;
      assert.throws(() => client.close(), (cause) => cause === expected);
      assert.doesNotThrow(() => client.close());
      assert.equal(client.status, "closed");
      assert.equal(client.push, "off");
      assert.equal(client.presence.state, null);
      assert.equal(client.presence.peers.size, 0);
      assert.deepEqual(notifications, ["presence", "off", "closed"]);
      assert.equal(closeSubscription.mock.callCount(), 1);
      assert.equal(closeStore.mock.callCount(), 1);
      assert.equal(closeTransport.mock.callCount(), 1);
      const gets = base.gets.slice();
      subscription!.onOpen();
      subscription!.onActivity();
      subscription!.onCommits([]);
      subscription!.onPresence!({ clientId: "late", state: 1 });
      subscription!.onEnd();
      publish.resolve();
      t.mock.timers.tick(60_000);
      await settle();
      assert.deepEqual(base.gets, gets);
      assert.equal(publishPresence.mock.callCount(), 1, "queued presence does not use the closed transport");
      assert.equal(client.presence.peers.size, 0);
    });
  }

  it("keeps the first failure when a subscription cleanup throws", async (t) => {
    const base = hub().transport({ push: false });
    const cause = new SyncRequestError(403);
    const closeTransport = t.mock.fn(() => {});
    let subscription: SyncSubscription | undefined;
    const client = await connectSync(Board, { transport: {
      ...base, close: closeTransport,
      subscribe(_watermark, handlers) {
        subscription = handlers;
        handlers.onOpen();
        return () => { throw new Error("Subscription close failed"); };
      },
    } });
    t.after(() => client.close());
    assert.equal(await client.sync(), true);
    subscription!.onEnd(cause);
    assert.equal(client.status, "failed");
    assert.equal(client.error, cause);
    assert.equal(client.push, "off");
    await assert.rejects(client.sync(), (error) => error === cause);
    client.close();
    assert.equal(closeTransport.mock.callCount(), 1);
    assert.equal(client.status, "failed");
    assert.equal(client.error, cause);
  });

  it("opens a channel after the first pass and applies pushed commits without polling or catch-up requests", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = hub();
    const ta = h.transport();
    const a = await connectSync(Board, { transport: ta, pollInterval: 1000 });
    const states = pushStates(a);
    const b = await connectSync(Board, { transport: h.transport({ push: false }), pollInterval: 0 });
    t.after(() => { a.close(); b.close(); });
    const checkpoint = t.mock.method(a.doc, "checkpoint");
    t.mock.timers.tick(0); await settle();
    assert.equal(a.push, "open");
    assert.deepEqual(states, ["connecting", "open"]);
    const gets = ta.gets.length;
    b.doc.state.items.push("pushed");
    await b.sync();
    await settle();
    assert.deepEqual(a.doc.state.items.toArray(), ["pushed"]);
    t.mock.timers.tick(10_000); await settle();
    assert.equal(ta.gets.length, gets, "no catch-up request and no polling while the channel is open");
    // A pass that ends while the channel is open does not restart polling either.
    a.doc.state.items.push("local");
    await a.sync();
    const afterPass = ta.gets.length;
    t.mock.timers.tick(10_000); await settle();
    assert.equal(ta.gets.length, afterPass, "still no polling after a pass");
    assert.equal(checkpoint.mock.callCount(), 0);
    checkpoint.mock.restore();
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    a.close(); b.close();
    assert.equal(ta.closed(), 1);
    assert.equal(a.push, "off");
  });

  it("ignores duplicates and falls back to catch-up when pushed commits do not continue the watermark", async () => {
    const h = hub();
    const ta = h.transport();
    const a = await connectSync(Board, { transport: ta, pollInterval: 0, pushTimeout: 0 });
    const b = await connectSync(Board, { transport: h.transport({ push: false }), pollInterval: 0 });
    await a.sync(); await settle();
    assert.equal(a.push, "open");
    h.deliver(() => "duplicate");
    b.doc.state.count.value = 1; await b.sync(); await settle();
    const gets = ta.gets.length;
    assert.equal(a.doc.state.count.value, 1);
    h.deliver(() => "drop");
    b.doc.state.count.value = 2; await b.sync(); await settle();
    assert.equal(a.doc.state.count.value, 1, "a dropped push is not noticed until the next one");
    h.deliver(() => "deliver");
    b.doc.state.count.value = 3; await b.sync(); await settle();
    assert.equal(a.doc.state.count.value, 3);
    assert.equal(ta.gets.length, gets + 1, "one catch-up request filled the gap");
    a.close(); b.close();
  });

  it("reconnects with backoff when the channel ends or goes silent, polling meanwhile", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    const h = hub();
    const ta = h.transport();
    const a = await connectSync(Board, { transport: ta, pollInterval: 1000, pushTimeout: 5000, retry: { initialDelay: 100, maxDelay: 400 } });
    t.mock.timers.tick(0); await settle();
    assert.deepEqual(ta.opened, [0]);
    const subscriber = [...h.subscribers][0]!;
    subscriber.handlers.onEnd(new Error("connection reset"));
    await settle();
    assert.equal(a.push, "off");
    const gets = ta.gets.length;
    assert.ok(gets >= 2, "losing the channel triggers an immediate catch-up");
    t.mock.timers.tick(99); await settle();
    assert.equal(ta.opened.length, 1);
    t.mock.timers.tick(1); await settle();
    assert.equal(ta.opened.length, 2, "reconnected after the backoff");
    assert.equal(a.push, "open");
    t.mock.timers.tick(4999); await settle();
    assert.equal(a.push, "open", "pushTimeout counts from the last traffic or the reconnection");
    t.mock.timers.tick(1); await settle();
    assert.equal(a.push, "off", "silence closes the channel");
    // The last channel opened successfully, so the backoff starts over.
    t.mock.timers.tick(99); await settle();
    assert.equal(ta.opened.length, 2);
    t.mock.timers.tick(1); await settle();
    assert.equal(ta.opened.length, 3);
    const opened = ta.opened.length;
    subscriber.handlers.onEnd(); // A stale channel's late report is ignored.
    await settle();
    assert.equal(a.push, "open");
    assert.equal(ta.opened.length, opened);
    a.close();
  });

  it("times out a stalled handshake and reconnects from the caught-up watermark", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    const h = hub(), base = h.transport({ push: false });
    const peer = h.server.openClient();
    const write = (seq: number) => h.server.receive({
      clientId: peer, seq, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: seq }],
    });
    write(1);
    const subscribe = t.mock.fn((_watermark: number, _handlers: SyncSubscription) => t.mock.fn(() => {}));
    const a = await connectSync(Board, {
      pollInterval: 0, pushTimeout: 100, retry: { initialDelay: 20, maxDelay: 80 },
      transport: { ...base, subscribe },
    });
    t.after(() => a.close());
    await a.sync();
    assert.equal(a.push, "connecting");
    const first = subscribe.mock.calls[0]!;
    assert.equal(first.arguments[0], 1);
    const missed = write(2).commit;

    t.mock.timers.tick(99);
    first.arguments[1].onActivity();
    await settle();
    assert.equal(a.push, "connecting");
    assert.equal(first.result!.mock.callCount(), 0);
    assert.deepEqual(base.gets, [1]);

    t.mock.timers.tick(1);
    await settle();
    assert.equal(a.push, "off");
    assert.equal(first.result!.mock.callCount(), 1);
    assert.deepEqual(base.gets, [1, 1]);
    assert.equal(a.doc.state.count.value, 2);

    t.mock.timers.tick(19);
    await settle();
    assert.equal(subscribe.mock.callCount(), 1);
    t.mock.timers.tick(1);
    const second = subscribe.mock.calls[1]!;
    assert.equal(second.arguments[0], 2);
    first.arguments[1].onOpen();
    first.arguments[1].onActivity();
    first.arguments[1].onCommits(wire([missed]));
    first.arguments[1].onEnd(new SyncRequestError(403));
    await settle();
    assert.equal(a.push, "connecting");
    assert.equal(a.status, "idle");
    assert.deepEqual(base.gets, [1, 1]);

    t.mock.timers.tick(60);
    second.arguments[1].onOpen();
    t.mock.timers.tick(99);
    assert.equal(a.push, "open", "the idle timeout starts when the channel opens");
    assert.equal(second.result!.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(a.push, "off");
    assert.equal(second.result!.mock.callCount(), 1);
    assert.equal(first.result!.mock.callCount(), 1);
  });

  for (const pushTimeout of [0, 100]) it(`cleans up a pending handshake with pushTimeout ${pushTimeout}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const base = hub().transport({ push: false });
    const close = t.mock.fn(() => {});
    const subscribe = t.mock.fn((_watermark: number, _handlers: SyncSubscription) => close);
    const a = await connectSync(Board, { pollInterval: 0, pushTimeout, transport: { ...base, subscribe } });
    t.after(() => a.close());
    await a.sync();
    const [, handlers] = subscribe.mock.calls[0]!.arguments;
    assert.equal(a.push, "connecting");
    if (pushTimeout === 0) {
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(a.push, "connecting");
      handlers.onOpen();
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(a.push, "open");
    }
    const gets = base.gets.slice();
    a.close();
    handlers.onOpen();
    handlers.onEnd();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(a.status, "closed");
    assert.equal(a.push, "off");
    assert.equal(subscribe.mock.callCount(), 1);
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(base.gets, gets);
  });

  for (const timing of ["during subscribe before opening", "during subscribe after opening", "after subscribe"] as const) it(`fails on non-retryable push errors ${timing} without reviving timers`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = hub(), base = h.transport({ push: false });
    const failure = Object.assign(new Error("push forbidden"), { retryable: false });
    let opened = 0, closed = 0, subscription: SyncSubscription | undefined;
    const a = await connectSync(Board, { pollInterval: 1000, pushTimeout: 100,
      transport: { ...base, subscribe(_watermark, handlers) {
        opened++; subscription = handlers;
        const report = () => {
          if (timing !== "during subscribe before opening") handlers.onOpen();
          handlers.onEnd(failure);
        };
        if (timing === "after subscribe") queueMicrotask(report); else report();
        return () => { closed++; };
      } },
    });
    t.after(() => a.close());
    await a.sync().catch((error: unknown) => { assert.equal(error, failure); });
    await settle();
    assert.equal(a.status, "failed");
    assert.equal(a.error, failure);
    assert.equal(a.push, "off");
    assert.equal(closed, 1);
    const gets = base.gets.slice();
    subscription!.onOpen(); subscription!.onActivity(); subscription!.onEnd(new Error("stale failure"));
    t.mock.timers.tick(60_000); await settle();
    assert.equal(opened, 1);
    assert.deepEqual(base.gets, gets);
    await assert.rejects(a.sync(), (error) => error === failure);
    await assert.rejects(a.rejectPending(), (error) => error === failure);
    a.close();
    assert.equal(a.status, "failed");
    assert.equal(a.error, failure);
  });

  for (const response of ["403", "404", "malformed-json"] as const) it(`treats HTTP push ${response} as terminal instead of falling back to polling`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createServer(Board);
    const requests: string[] = [];
    let body: Response | undefined;
    const a = await connectSync(Board, { pollInterval: 1000, transport: createHttpTransport({ url: "http://sync.test/", async fetch(input) {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      requests.push(path);
      if (path === "/clients") return Response.json({ clientId: server.openClient(), snapshot: server.snapshot() }, { status: 201 });
      if (path === "/commits") return Response.json([]);
      assert.equal(path, "/events");
      body = response === "malformed-json"
        ? new Response("event: commits\ndata: invalid-json\n\n", { headers: { "Content-Type": "text/event-stream" } })
        : new Response("forbidden or unsupported", { status: Number(response) });
      return body;
    } }) });
    t.after(() => a.close());
    await a.sync().catch(() => {}); await settle();
    assert.equal(a.status, "failed");
    assert.equal(a.push, "off");
    const failure = a.error;
    assert.ok(failure instanceof Error && "retryable" in failure && failure.retryable === false);
    if (response !== "malformed-json") {
      assert.ok(failure instanceof SyncRequestError);
      assert.equal(failure.status, Number(response));
      assert.equal(body?.bodyUsed, true);
    }
    const calls = requests.slice();
    t.mock.timers.tick(60_000); await settle();
    assert.deepEqual(requests, calls);
    await assert.rejects(a.sync(), (error) => error === failure);
  });

  it("catches up from the last applied commit when the SSE reader reaches its limit", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    const server = createServer(Board);
    const peer = server.openClient();
    const requests: string[] = [];
    const encoder = new TextEncoder();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    let cancelled = 0;
    const a = await connectSync(Board, { pollInterval: 0, retry: { initialDelay: 100 },
      transport: createHttpTransport({ url: "http://sync.test/", async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/clients") {
          return Response.json({ clientId: server.openClient(), snapshot: server.snapshot() }, { status: 201 });
        }
        const since = Number(url.searchParams.get("since"));
        requests.push(`${url.pathname}:${since}`);
        if (url.pathname === "/commits") return Response.json(server.commitsSince(since));
        assert.equal(url.pathname, "/events");
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { streams.push(controller); },
          cancel() { cancelled++; },
        }), { headers: { "Content-Type": "text/event-stream" } });
      } }),
    });
    t.after(() => {
      a.close();
      if (cancelled === 0) streams[0]?.close();
      streams[1]?.close();
    });
    const applied: number[] = [];
    a.doc.on("change", (event) => { if (event.origin === "server") applied.push(event.commit.serverSeq); });
    const write = (seq: number) => server.receive({ clientId: peer, seq, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: seq }] }).commit;
    await a.sync(); await settle();
    const first = write(1);
    streams[0]!.enqueue(encoder.encode(`event: commits\ndata: ${JSON.stringify([first])}\n\n`));
    await settle();
    assert.deepEqual(applied, [1]);

    write(2);
    streams[0]!.enqueue(encoder.encode(`data: ${"é".repeat(2 * 1024 * 1024)}`));
    await settle();
    assert.equal(cancelled, 1);
    assert.equal(a.push, "off");
    assert.equal(a.error, undefined);
    assert.deepEqual(applied, [1, 2]);
    assert.deepEqual(requests, ["/commits:0", "/events:0", "/commits:1"]);

    t.mock.timers.tick(99); await settle();
    assert.equal(streams.length, 1);
    t.mock.timers.tick(1); await settle();
    assert.equal(a.push, "open");
    assert.equal(requests.at(-1), "/events:2");
    const next = write(3);
    streams[1]!.enqueue(encoder.encode(`event: commits\ndata: ${JSON.stringify([next])}\n\n`));
    await settle();
    assert.deepEqual(applied, [1, 2, 3]);
    assert.equal(a.doc.state.count.value, 3);
  });

  for (const reason of ["eof", "network", "408", "429", "503"] as const) it(`keeps push ${reason} recoverable with catch-up and backoff`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    const h = hub(), transport = h.transport();
    const a = await connectSync(Board, { transport, pollInterval: 1000, retry: { initialDelay: 100, maxDelay: 400 } });
    t.after(() => a.close());
    await a.sync(); await settle();
    const subscriber = [...h.subscribers][0]!;
    subscriber.handlers.onEnd(reason === "eof" ? undefined : reason === "network" ? new Error("reset") : new SyncRequestError(Number(reason)));
    await settle();
    assert.equal(a.status, "idle");
    assert.equal(a.error, undefined);
    assert.equal(a.push, "off");
    assert.equal(transport.gets.length, 2, "channel loss catches up immediately");
    t.mock.timers.tick(99); await settle();
    assert.equal(transport.opened.length, 1);
    t.mock.timers.tick(1); await settle();
    assert.equal(a.push, "open");
    assert.equal(transport.opened.length, 2);
    assert.equal(transport.closed(), 1);
  });

  for (const reconnect of [false, true]) it(`does not ${reconnect ? "reconnect" : "subscribe"} after a push listener stops the connection`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1);
    const h = hub(), transport = h.transport();
    const a = await connectSync(Board, { transport, pollInterval: 0, retry: { initialDelay: 100 } });
    t.after(() => a.close());
    if (reconnect) {
      await a.sync(); await settle();
      [...h.subscribers][0]!.handlers.onEnd(new Error("reset"));
      await settle();
    }
    a.on("push", (push) => { if (push === "connecting") a.close(); });
    if (reconnect) assert.doesNotThrow(() => t.mock.timers.tick(100));
    else assert.equal(await a.sync(), false);
    assert.equal(a.status, "closed");
    assert.equal(a.push, "off");
    assert.deepEqual(transport.opened, reconnect ? [0] : []);
    const gets = transport.gets.slice();
    t.mock.timers.tick(60_000); await settle();
    assert.deepEqual(transport.gets, gets);
  });

  it("preserves a fatal push error when an in-flight request later fails and cancellation is queued", async (t) => {
    const h = hub(), base = h.transport();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const failure = Object.assign(new Error("push forbidden"), { retryable: false });
    let hold = false;
    const a = await connectSync(Board, { pollInterval: 0, transport: {
      ...base, async commitsSince(watermark) {
        const commits = await base.commitsSince(watermark);
        if (hold) { entered.resolve(); await gate.promise; throw new Error("late request failure"); }
        return commits;
      },
    } });
    t.after(() => { a.close(); gate.resolve(); });
    await a.sync(); await settle();
    const subscriber = [...h.subscribers][0]!;
    hold = true;
    a.doc.state.count.value = 1;
    const syncing = a.sync();
    await entered.promise;
    const cancelling = a.rejectPending();
    const results = [syncing, cancelling].map((result) => assert.rejects(result, (error) => error === failure));
    assert.doesNotThrow(() => subscriber.handlers.onEnd(failure));
    gate.resolve(); await Promise.all(results);
    assert.equal(a.status, "failed");
    assert.equal(a.error, failure);
    assert.equal(a.push, "off");
    assert.equal(h.server.snapshot().serverSeq, 0);
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1);
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 0);
  });

  it("stops at a pushed gap, closes on failure and stays off with push: false", async () => {
    const h = hub({ maxHistory: 1 });
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    await a.sync(); await settle();
    const subscriber = [...h.subscribers][0]!;
    const writer = h.server.openClient();
    // Two commits past a one-commit history, without pushing them.
    h.server.receive({ clientId: writer, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 1 }] });
    h.server.receive({ clientId: writer, seq: 2, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 2 }] });
    subscriber.handlers.onGap();
    await settle();
    assert.equal(a.status, "gap");
    assert.equal(a.push, "off");

    const plain = h.transport({ push: false });
    const off = await connectSync(Board, { transport: plain, pollInterval: 0 });
    await off.sync(); await settle();
    assert.equal(off.push, "off");
    const disabled = h.transport();
    const optOut = await connectSync(Board, { transport: disabled, pollInterval: 0, push: false });
    await optOut.sync(); await settle();
    assert.deepEqual(disabled.opened, []);

    const failing = h.transport();
    const broken = await connectSync(Board, { transport: failing, pollInterval: 0 });
    await broken.sync(); await settle();
    assert.equal(broken.push, "open");
    [...h.subscribers].at(-1)!.handlers.onCommits([{ not: "a commit" }]);
    await settle();
    assert.equal(broken.status, "failed");
    assert.equal(broken.push, "off");
    assert.equal(failing.closed(), 1);
    for (const client of [off, optOut]) client.close();
  });

  it("saves after applying pushed commits and fails when a document listener throws", async () => {
    const h = hub();
    const saved: number[] = [];
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0, save: (checkpoint) => { saved.push(checkpoint.snapshot.serverSeq); } });
    const b = await connectSync(Board, { transport: h.transport({ push: false }), pollInterval: 0 });
    await a.sync(); await settle();
    assert.equal(a.push, "open");
    b.doc.state.count.value = 1; await b.sync(); await settle();
    assert.equal(saved.at(-1), 1);
    const bug = new Error("observer bug");
    a.doc.on("change", () => { throw bug; });
    b.doc.state.count.value = 2; await b.sync(); await settle();
    assert.equal(a.status, "failed");
    assert.ok(a.error instanceof Error && a.error.cause === bug, "a listener bug is not retried");
    assert.equal(a.doc.state.count.value, 2, "the commit was applied before the listener threw");
    b.close();
  });

  it("retries when the retry timer ends while a pushed commit is being saved", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = hub();
    let saving: PromiseWithResolvers<void> | undefined;
    const a = await connectSync(Board, {
      transport: h.transport(), pollInterval: 0, retry: { initialDelay: 100, maxDelay: 100 }, save: () => saving?.promise ?? Promise.resolve(),
    });
    const b = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    t.after(() => { a.close(); b.close(); });
    await a.sync();
    await settle();
    h.faults(() => "before");
    a.doc.state.items.push("a");
    await settle();
    assert.equal(a.status, "retrying");
    h.faults(() => undefined);
    saving = Promise.withResolvers<void>();
    b.doc.state.items.push("b");
    await settle();
    assert.deepEqual(a.doc.state.items.toArray(), ["a", "b"], "received, and being saved");
    t.mock.timers.tick(100);
    saving.resolve();
    saving = undefined;
    await settle();
    assert.equal(a.status, "idle");
    assert.deepEqual(h.server.snapshot().data.items.values, ["a", "b"]);
  });

  for (const seed of fuzzSeeds([1, 42, 2026])) it(`converges with lossy, duplicated and reordered pushes seed=${seed}`, async () => {
    const h = hub();
    const random = seededRandom(seed);
    const clients: SyncClient<Shape>[] = [];
    for (let index = 0; index < 3; index++) {
      clients.push(await connectSync(Board, { transport: h.transport(), pollInterval: 0, pushTimeout: 0, retry: { initialDelay: 60_000 } }));
    }
    for (const client of clients) await client.sync();
    await settle();
    assert.ok(clients.every((client) => client.push === "open"));
    h.deliver(() => (["deliver", "deliver", "drop", "duplicate", "hold"] as const)[random(5)]!);
    h.faults(() => { const roll = random(10); return roll === 0 ? "before" : roll === 1 ? "after" : undefined; });
    let next = 0;
    for (let step = 0; step < 150; step++) {
      const client = clients[random(3)]!;
      if (random(3) === 0) await client.sync().catch(() => {});
      else client.doc.state.items.push(`item-${next++}`);
      if (random(4) === 0) await settle();
    }
    h.deliver(() => "deliver");
    h.faults(() => undefined);
    // A pass that met a fault may still be ending, and a sync() that joins it reports that.
    for (const client of clients) await client.sync();
    for (let round = 0; round < 2; round++) for (const client of clients) assert.equal(await client.sync(), true);
    await settle();
    const values = h.server.snapshot().data.items.values;
    assert.deepEqual([...values].sort(), Array.from({ length: next }, (_, index) => `item-${index}`).sort());
    for (const client of clients) {
      assert.deepEqual(client.doc.state.items.toArray(), values);
      assert.notEqual(client.status, "failed");
      client.close();
    }
  });
});
