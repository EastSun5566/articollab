import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

// Observe checkpoint calls during registration, before connectSync returns a document.
import { ClientDocument } from "../packages/core/dist/runtime.js";
import {
  createServer, decodeClientBatch, decodeClientCheckpoint, defineDocument, list, value,
  type ClientBatch, type ClientCheckpoint, type CreateServerOptions,
} from "@articollab/core";
import { connectSync, type ConnectSyncOptions, type SyncClient, type SyncStatus, type SyncSubscription, type SyncTransport } from "@articollab/sync";
import { fuzzSeeds, seededRandom } from "./random.ts";

const Board = defineDocument({ items: list<string>(), count: value(0) });
type Shape = typeof Board.definition;
/** A JSON round trip, as over a network. */
const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Fault = "before" | "after" | Error | undefined;

/** An in-process server behind a JSON transport whose submissions can fail before or after the server applies them. */
function harness(options: CreateServerOptions<Shape> = {}) {
  const server = createServer(Board, options);
  const calls: string[] = [];
  let nextFault: (call: string) => Fault = () => undefined;
  function transport(): SyncTransport & { readonly calls: string[] } {
    const own: string[] = [];
    const record = (call: string) => { own.push(call); calls.push(call); };
    async function apply(kind: "submit" | "reject", batch: ClientBatch): Promise<void> {
      record(`${kind}:${batch.clientId}:${batch.seq}`);
      const fault = nextFault(kind);
      if (fault instanceof Error) throw fault;
      if (fault === "before") throw new Error("request lost");
      const decoded = decodeClientBatch(Board, wire(batch));
      if (kind === "submit") server.receive(decoded); else server.reject(decoded);
      if (fault === "after") throw new Error("response lost");
    }
    return {
      calls: own,
      async register() { record("register"); return { clientId: server.openClient(), snapshot: wire(server.snapshot()) }; },
      submit: (batch) => apply("submit", batch),
      reject: (batch) => apply("reject", batch),
      async commitsSince(watermark) {
        record(`commits:${watermark}`);
        const fault = nextFault("commits");
        if (fault instanceof Error) throw fault;
        if (fault !== undefined) throw new Error("catch-up lost");
        return wire(server.commitsSince(watermark));
      },
    };
  }
  return { server, calls, transport, fault(next: (call: string) => Fault) { nextFault = next; } };
}

async function reaches(client: SyncClient<Shape>, status: SyncStatus): Promise<void> {
  for (let wait = 0; client.status !== status && wait < 500; wait++) await new Promise((resolve) => { setTimeout(resolve, 1); });
  assert.equal(client.status, status);
}

function statuses(client: { on(event: "status", listener: (status: SyncStatus) => void): () => void }) {
  const seen: SyncStatus[] = [];
  client.on("status", (status) => seen.push(status));
  return seen;
}

describe("connectSync", () => {
  it("registers and synchronizes two writers without taking checkpoints when saving is disabled", async (t) => {
    const h = harness();
    const checkpoint = t.mock.method(ClientDocument.prototype, "checkpoint");
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    const b = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    t.after(() => { a.close(); b.close(); });
    assert.equal(await a.sync(), true);
    const seenA = statuses(a);
    a.doc.state.items.push("one");
    a.doc.state.items.push("two");
    assert.deepEqual(h.server.snapshot().data.items.values, []);
    await tick(); await tick();
    assert.equal(await a.sync(), true);
    assert.deepEqual(h.server.snapshot().data.items.values, ["one", "two"]);
    assert.equal(await b.sync(), true);
    assert.deepEqual(b.doc.state.items.toArray(), ["one", "two"]);
    assert.equal(checkpoint.mock.callCount(), 0);
    checkpoint.mock.restore();
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    assert.equal(seenA[0], "syncing");
    assert.equal(a.status, "idle");
  });

  it("acknowledges a submission whose response was lost instead of sending it twice", async () => {
    const h = harness();
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0, retry: { initialDelay: 60_000 } });
    let lose = true;
    h.fault((call) => call === "submit" && lose ? (lose = false, "after") : undefined);
    a.doc.state.items.push("once");
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "retrying");
    assert.equal(await a.sync(), true);
    assert.deepEqual(h.server.snapshot().data.items.values, ["once"]);
    assert.equal(h.calls.filter((call) => call.startsWith("submit")).length, 1, "catch-up acknowledged it; no resend");
    a.close();
  });

  it("resends a submission whose request never arrived", async () => {
    const h = harness();
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0, retry: { initialDelay: 60_000 } });
    let lose = true;
    h.fault((call) => call === "submit" && lose ? (lose = false, "before") : undefined);
    a.doc.state.items.push("retried");
    assert.equal(await a.sync(), false);
    assert.equal(await a.sync(), true);
    assert.deepEqual(h.server.snapshot().data.items.values, ["retried"]);
    assert.equal(h.calls.filter((call) => call.startsWith("submit")).length, 2);
    a.close();
  });

  it("backs off exponentially up to the limit and resets after a successful pass", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 1); // Upper end of the jitter range: the full delay.
    const h = harness();
    let failing = true;
    h.fault((call) => call === "commits" && failing ? new Error("offline") : undefined);
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0, retry: { initialDelay: 100, maxDelay: 400 } });
    const attempts = () => h.calls.filter((call) => call.startsWith("commits")).length;
    await a.sync().catch(() => {});
    for (const delay of [100, 200, 400, 400]) {
      const before = attempts();
      t.mock.timers.tick(delay - 1); await tick();
      assert.equal(attempts(), before, `no retry before ${delay} ms`);
      t.mock.timers.tick(1); await tick(); await tick();
      assert.equal(attempts(), before + 1, `retry after ${delay} ms`);
    }
    failing = false;
    t.mock.timers.tick(400); await tick(); await tick();
    assert.equal(a.status, "idle");
    failing = true;
    await a.sync();
    const before = attempts();
    t.mock.timers.tick(100); await tick(); await tick();
    assert.equal(attempts(), before + 1, "the delay starts over after success");
    a.close();
  });

  it("fails without retrying on non-retryable errors, protocol violations and save failures", async () => {
    for (const scenario of ["non-retryable", "gapless-order", "bad-commit", "no-ack", "save"] as const) {
      const h = harness();
      const transport = h.transport();
      const failure = Object.assign(new Error("forbidden"), { retryable: false });
      const saveError = new Error("disk full");
      let saves = 0;
      const a = await connectSync(Board, { pollInterval: 0, transport: {
        ...transport,
        async submit(batch) {
          if (scenario === "non-retryable") throw failure;
          if (scenario !== "no-ack") await transport.submit(batch);
        },
        async commitsSince(watermark) {
          const commits = await transport.commitsSince(watermark);
          if (!Array.isArray(commits) || commits.length === 0) return commits;
          const first: unknown = commits[0];
          if (scenario === "gapless-order") return [{ ...(typeof first === "object" ? first : {}), serverSeq: 99 }];
          if (scenario === "bad-commit") return [{ nonsense: true }];
          return commits as unknown;
        },
      }, save() { if (scenario === "save" && ++saves > 1) throw saveError; } });
      a.doc.state.items.push("x");
      await assert.rejects(a.sync(), scenario);
      assert.equal(a.status, "failed", scenario);
      const callsAfterFailure = h.calls.length;
      await assert.rejects(a.sync(), (error) => error === a.error, scenario);
      assert.equal(h.calls.length, callsAfterFailure, `${scenario}: nothing is sent after failing`);
      if (scenario === "non-retryable") assert.equal(a.error, failure);
      if (scenario === "save") {
        assert.equal(a.error, saveError);
        assert.equal(h.calls.filter((call) => call.startsWith("submit")).length, 0, "pending is never sent unsaved");
      }
      a.close();
      assert.equal(a.status, "failed", "stop keeps the failure visible");
    }
  });

  it("builds one checkpoint per save, before sending pending work and after silent acknowledgements", async (t) => {
    const h = harness();
    const transport = h.transport();
    const saved: ClientCheckpoint<Shape>[] = [];
    const checkpoint = t.mock.method(ClientDocument.prototype, "checkpoint");
    const a = await connectSync(Board, { pollInterval: 0, save: (snapshot) => { saved.push(snapshot); }, transport: {
      ...transport,
      async submit(batch) {
        const last = saved.at(-1)!;
        assert.ok(last.pendingBatches.some((pending) => pending.seq === batch.seq), "the batch was saved before sending");
        await transport.submit(batch);
      },
    } });
    t.after(() => a.close());
    assert.equal(saved.length, 1, "a fresh connection is saved before use");
    assert.equal(checkpoint.mock.callCount(), 1);
    assert.equal(await a.sync(), true);
    assert.equal(checkpoint.mock.callCount(), 1, "an empty pass does not build a checkpoint");
    a.doc.state.items.push("a");
    a.doc.state.items.push("b");
    assert.equal(await a.sync(), true);
    const last = saved.at(-1)!;
    assert.deepEqual(last.pendingBatches, []);
    assert.equal(last.snapshot.serverSeq, 2, "own acknowledgements are saved even without change events");
    assert.equal(checkpoint.mock.callCount(), saved.length);
    assert.deepEqual(saved.map(({ lastLocalSeq, snapshot }) => [lastLocalSeq, snapshot.serverSeq]),
      [[0, 0], [2, 0], [2, 1], [2, 2]]);
  });

  it("flushes an edit from this turn before close without waiting for the network", async (t) => {
    const h = harness(), offline = Promise.withResolvers<unknown>();
    const saved: ClientCheckpoint<Shape>[] = [];
    const a = await connectSync(Board, {
      pollInterval: 0, transport: { ...h.transport(), commitsSince: () => offline.promise },
      save(checkpoint) { saved.push(checkpoint); },
    });
    t.after(() => { a.close(); offline.resolve([]); });
    a.doc.state.items.push("draft");
    await Promise.all([a.flushLocal(), a.flushLocal()]);
    a.close();
    assert.deepEqual(saved.map((each) => each.lastLocalSeq), [0, 1]);
    const b = await connectSync(Board, { transport: h.transport(), checkpoint: saved.at(-1)!, pollInterval: 0 });
    t.after(() => b.close());
    assert.deepEqual(b.doc.state.items.toArray(), ["draft"]);
    assert.equal(b.doc.checkpoint().pendingBatches.length, 1);
    await assert.rejects(a.flushLocal(), /closed/);
  });

  it("flushes the latest edit behind a slow store write before switching documents", async (t) => {
    const h = harness(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const saved: number[] = [];
    const a = await connectSync(Board, { pollInterval: 0, transport: h.transport(), store: {
      async load() { return undefined; }, async clear() {}, close() {},
      async save(stored) {
        const { lastLocalSeq } = decodeClientCheckpoint(Board, stored);
        if (lastLocalSeq === 1) { started.resolve(); await release.promise; }
        saved.push(lastLocalSeq);
      },
    } });
    t.after(() => { a.close(); release.resolve(); });
    a.doc.state.count.value = 1;
    await started.promise;
    a.doc.state.count.value = 2;
    const flushed = a.flushLocal();
    await tick();
    assert.deepEqual(saved, [0]);
    release.resolve();
    await flushed;
    a.close();
    assert.deepEqual(saved, [0, 1, 2]);
  });

  it("rejects a local flush without persistence and preserves a failed draft for export", async (t) => {
    const h = harness(), failure = new Error("storage full");
    const memory = await connectSync(Board, { pollInterval: 0, transport: h.transport() });
    t.after(() => memory.close());
    await assert.rejects(memory.flushLocal(), /store or save/);
    assert.equal(memory.status, "idle");
    const a = await connectSync(Board, { pollInterval: 0, transport: h.transport(), save(checkpoint) {
      if (checkpoint.pendingBatches.length > 0) throw failure;
    } });
    t.after(() => a.close());
    a.doc.state.items.push("unsaved");
    await assert.rejects(a.flushLocal(), (error) => error === failure);
    assert.equal(a.status, "failed");
    await assert.rejects(a.flushLocal(), (error) => error === failure);
    const exported = decodeClientCheckpoint(Board, wire(a.doc.checkpoint()));
    assert.equal(exported.pendingBatches.length, 1);
    assert.deepEqual(h.server.snapshot().data.items.values, []);
  });

  it("saves an edit made during a pending save before submitting that edit", async (t) => {
    const h = harness(), transport = h.transport();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const saved: ClientCheckpoint<Shape>[] = [];
    const checkpoint = t.mock.method(ClientDocument.prototype, "checkpoint");
    const a = await connectSync(Board, { pollInterval: 0, transport: {
      ...transport,
      async submit(batch) {
        assert.ok(saved.at(-1)?.pendingBatches.some((pending) => pending.seq === batch.seq));
        await transport.submit(batch);
      },
    }, async save(snapshot) {
      if (snapshot.lastLocalSeq === 1) { entered.resolve(); await release.promise; }
      saved.push(snapshot);
    } });
    t.after(() => { a.close(); release.resolve(); });
    a.doc.state.items.push("first");
    const syncing = a.sync();
    await entered.promise;
    a.doc.state.items.push("next");
    release.resolve();
    assert.equal(await syncing, true);
    assert.deepEqual(saved.map(({ lastLocalSeq, snapshot }) => [lastLocalSeq, snapshot.serverSeq]),
      [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]);
    assert.equal(checkpoint.mock.callCount(), saved.length);
    assert.deepEqual(h.server.snapshot().data.items.values, ["first", "next"]);
    checkpoint.mock.restore();
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
  });

  it("rejects cancellation requested during a document transaction", async (t) => {
    const h = harness();
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    t.after(() => a.close());
    const calls = h.calls.slice();
    let cancelling: Promise<boolean> | undefined;
    a.doc.transact(() => { cancelling = a.rejectPending(); });
    assert.ok(cancelling);
    await assert.rejects(cancelling, /Cannot checkpoint during a transaction/);
    assert.deepEqual(h.calls, calls);
    assert.equal(a.status, "idle");
  });

  it("stops submitting while blocked and resumes after rejecting pending work", async (t) => {
    let rejectInserts = false;
    const h = harness({ resolve: ({ batch }) => rejectInserts && batch.operations.some((operation) => operation.type === "list/insert") ? [] : batch.operations });
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    a.doc.state.items.push("base");
    await a.sync();
    rejectInserts = true;
    a.doc.state.items.push("rejected");
    a.doc.state.count.value = 1; // Replayable: sent although a later batch blocks.
    a.doc.state.items.delete(1); // Depends on the insertion the server will reject.
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "blocked");
    assert.equal(a.doc.replayConflict?.batch.seq, 4);
    assert.equal(h.server.snapshot().data.count, 1, "the batch before the conflict was acknowledged");
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map((batch) => batch.seq), [4]);
    const submitted = h.calls.filter((call) => call.startsWith("submit")).length;
    assert.equal(await a.sync(), false, "a blocked client does not submit");
    assert.equal(h.calls.filter((call) => call.startsWith("submit")).length, submitted);
    const checkpoint = t.mock.method(a.doc, "checkpoint");
    assert.equal(await a.rejectPending(), true);
    assert.equal(checkpoint.mock.callCount(), 0);
    checkpoint.mock.restore();
    assert.equal(a.status, "idle");
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    assert.deepEqual(a.doc.state.items.toArray(), ["base"]);
    a.close();
  });

  /** A client blocked by batch 3 and by batch 5, which needs what batch 3 inserts; 4 and 6 need neither. */
  async function blocked(h: ReturnType<typeof harness>, options: Partial<ConnectSyncOptions<Shape>> = {}) {
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0, retry: { initialDelay: 1, maxDelay: 1 }, ...options });
    let offline = true;
    h.fault(() => offline ? "before" : undefined);
    a.doc.state.items.push("base");
    a.doc.state.items.push("refused");
    a.doc.state.items.push("after refused");
    a.doc.state.count.value = 1;
    a.doc.state.items.push("after that");
    a.doc.state.items.set(0, "base, edited");
    offline = false;
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "blocked");
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map(({ seq }) => seq), [3, 4, 5, 6]);
    return a;
  }
  const refuse = (item: string): CreateServerOptions<Shape> => ({
    resolve: ({ batch }) => batch.operations.some((operation) => operation.type === "list/insert" && operation.value === item) ? [] : batch.operations,
  });

  it("cancels only the batches that cannot apply and sends the others", async () => {
    const h = harness(refuse("refused"));
    const a = await blocked(h);
    const seen = statuses(a), before = h.calls.length, cancelled: number[] = [];
    a.doc.on("transform", ({ batch, commit }) => { if (commit.operations.length === 0) cancelled.push(batch.seq); });
    assert.equal(await a.rejectConflicting(), true);
    assert.deepEqual(h.calls.slice(before).filter((call) => !call.startsWith("commits")),
      ["reject:client-1:3", "submit:client-1:4", "reject:client-1:5", "submit:client-1:6"]);
    assert.deepEqual(cancelled, [3, 5]);
    assert.deepEqual(seen, ["syncing", "idle"]);
    assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.count.value], [["base, edited"], 1]);
    a.doc.state.items.push("next");
    assert.equal(await a.sync(), true);
    assert.deepEqual(h.server.snapshot().data.items.values, a.doc.state.items.toArray());
    a.close();
  });

  it("goes on cancelling after lost requests and lost answers", async () => {
    for (const lost of ["before", "after"] as const) {
      const h = harness(refuse("refused"));
      const a = await blocked(h);
      let faults = 2;
      h.fault((call) => call === "reject" && faults-- > 0 ? lost : undefined);
      assert.equal(await a.rejectConflicting(), false);
      assert.equal(a.status, "retrying");
      await reaches(a, "idle");
      assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.count.value], [["base, edited"], 1], lost);
      a.close();
    }
  });

  it("does not cancel batches made after the call", async () => {
    const h = harness({ resolve: ({ batch }) => batch.operations.some((operation) => operation.type === "list/insert" &&
      (operation.value === "refused" || operation.value === "late")) ? [] : batch.operations });
    const a = await blocked(h);
    a.doc.on("transform", ({ batch }) => {
      if (batch.seq !== 5) return;
      // The writer can edit again, and its next edits are refused and blocked in turn.
      queueMicrotask(() => { a.doc.state.items.push("late"); a.doc.state.items.push("after late"); });
    });
    await a.rejectConflicting();
    await reaches(a, "blocked");
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map(({ seq }) => seq), [8]);
    assert.equal(await a.rejectConflicting(), true);
    a.close();
  });

  it("can be called whenever the client reports that it is blocked", async () => {
    const h = harness(refuse("refused"));
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    a.on("status", (status) => { if (status === "blocked") void a.rejectConflicting(); });
    for (let round = 0; round < 3; round++) {
      a.doc.state.items.push("refused");
      a.doc.state.items.push("after refused");
      a.doc.state.count.value = round;
      await a.sync();
      await reaches(a, "idle");
      assert.deepEqual([h.server.snapshot().data.items.values, h.server.snapshot().data.count], [[], round]);
      assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    }
    a.close();
  });

  it("cancels again from a restored checkpoint, and nothing when nothing conflicts", async () => {
    const h = harness(refuse("refused"));
    const a = await blocked(h);
    const checkpoint = a.doc.checkpoint();
    a.close();
    await assert.rejects(a.rejectConflicting(), /closed/);
    const restored = await connectSync(Board, { transport: h.transport(), checkpoint, pollInterval: 0 });
    assert.equal(await restored.sync(), false);
    assert.equal(restored.status, "blocked", "asking is not saved");
    assert.equal(await restored.rejectConflicting(), true);
    assert.deepEqual(restored.doc.state.items.toArray(), ["base, edited"]);
    restored.doc.state.count.value = 2;
    assert.equal(await restored.rejectConflicting(), true);
    assert.equal(h.server.snapshot().data.count, 2);
    let inside: Promise<boolean> | undefined;
    restored.doc.transact(() => { inside = restored.rejectConflicting(); });
    await assert.rejects(inside!, /during a transaction/);
    restored.close();
  });

  it("stops at a history gap, keeps pending work and restarts from a snapshot only without it", async (t) => {
    const h = harness({ maxHistory: 1 });
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    const b = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    for (let index = 0; index < 3; index++) { b.doc.state.count.value = index + 1; await b.sync(); }
    a.doc.state.items.push("offline");
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "gap");
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1);
    await assert.rejects(a.restartFromSnapshot(), /discard pending work/);

    const c = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    for (let index = 0; index < 3; index++) { b.doc.state.count.value = 10 + index; await b.sync(); }
    assert.equal(await c.sync(), false);
    assert.equal(c.status, "gap");
    const checkpoint = t.mock.method(ClientDocument.prototype, "checkpoint");
    const fresh = await c.restartFromSnapshot();
    assert.equal(checkpoint.mock.callCount(), 0);
    checkpoint.mock.restore();
    assert.equal(c.status, "closed");
    assert.notEqual(fresh.doc.checkpoint().clientId, c.doc.checkpoint().clientId);
    assert.equal(fresh.doc.state.count.value, 12);
    for (const client of [a, b, fresh]) client.close();
  });

  it("runs one pass for edits made together and shares a pass between concurrent sync() calls", async () => {
    const h = harness();
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    const before = h.calls.length;
    a.doc.state.items.push("1"); a.doc.state.items.push("2"); a.doc.state.items.push("3");
    const first = a.sync(), second = a.sync();
    assert.equal(first, second);
    assert.equal(await first, true);
    await tick(); await tick();
    const pass = h.calls.slice(before);
    assert.equal(pass.filter((call) => call.startsWith("submit")).length, 3);
    assert.equal(pass.filter((call) => call.startsWith("commits")).length, 4, "one catch-up, then one per acknowledgement");
    a.close();
  });

  it("ignores responses after close() and runs no timers", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    const transport = h.transport();
    let release: (() => void) | undefined;
    const a = await connectSync(Board, { pollInterval: 1000, transport: {
      ...transport,
      async submit(batch) { await new Promise<void>((resolve) => { release = resolve; }); await transport.submit(batch); },
    } });
    a.doc.state.items.push("late");
    const pending = a.sync();
    await tick();
    a.close(); a.close();
    release!();
    assert.equal(await pending, false);
    assert.equal(a.status, "closed");
    assert.equal(h.server.snapshot().serverSeq, 1, "an already-started submission is not rolled back");
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 0, "the late acknowledgement is ignored");
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1);
    const calls = h.calls.length;
    t.mock.timers.tick(10_000); await tick();
    assert.equal(h.calls.length, calls, "no catch-up after the closed client's submission and no polling");
    await assert.rejects(a.sync(), /closed/);
  });

  for (const terminal of ["closed", "failed"] as const) it(`does not revive queued cancellation after the preceding pass is ${terminal}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness(), transport = h.transport();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const failure = Object.assign(new Error("forbidden"), { retryable: false });
    let first = true, saves = 0;
    const a = await connectSync(Board, { pollInterval: 1000, save() { saves++; }, transport: {
      ...transport,
      async commitsSince(watermark) {
        const commits = await transport.commitsSince(watermark);
        if (first) {
          first = false; entered.resolve(); await gate.promise;
          if (terminal === "failed") throw failure;
        }
        return commits;
      },
    } });
    t.after(() => { a.close(); gate.resolve(); });
    a.doc.state.items.push("kept");
    const syncing = a.sync();
    await entered.promise;
    const cancelling = a.rejectPending();
    const saved = a.doc.checkpoint(), calls = h.calls.slice(), savedCount = saves;
    if (terminal === "closed") {
      a.close(); gate.resolve();
      assert.equal(await syncing, false);
      assert.equal(await cancelling, false);
    } else {
      const results = [syncing, cancelling].map((result) => assert.rejects(result, (error) => error === failure));
      gate.resolve(); await Promise.all(results);
      assert.equal(a.error, failure);
    }
    assert.equal(a.status, terminal);
    assert.deepEqual(a.doc.checkpoint(), saved);
    t.mock.timers.tick(60_000); await tick();
    assert.deepEqual(h.calls, calls);
    assert.equal(saves, savedCount);
    assert.equal(h.server.snapshot().serverSeq, 0);
    await assert.rejects(a.rejectPending());
  });

  for (const cancellations of [1, 2]) it(`captures each cutoff before ${cancellations} cancellation calls wait in the queue`, async (t) => {
    const h = harness({ resolve: () => [] }), transport = h.transport();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    let first = true;
    const a = await connectSync(Board, { pollInterval: 0, transport: {
      ...transport,
      async commitsSince(watermark) {
        const commits = await transport.commitsSince(watermark);
        if (first) { first = false; entered.resolve(); await gate.promise; }
        return commits;
      },
    } });
    t.after(() => { a.close(); gate.resolve(); });
    a.doc.state.items.push("first");
    const syncing = a.sync();
    await entered.promise;
    const queued: Promise<boolean>[] = [];
    for (let index = 0; index < cancellations; index++) {
      queued.push(a.rejectPending());
      a.doc.state.items.push(`later-${index}`); // Depends on an insertion the server will reject.
    }
    const allocation = a.doc.checkpoint().lastBunchSeqs;
    gate.resolve();
    assert.equal(await syncing, false);
    assert.deepEqual(await Promise.all(queued), Array.from({ length: cancellations }, () => true));
    await tick();
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map((batch) => batch.seq), [cancellations + 1]);
    assert.equal(a.doc.replayConflict?.batch.seq, cancellations + 1);
    assert.deepEqual(a.doc.checkpoint().lastBunchSeqs, allocation);
    assert.deepEqual(h.calls.filter((call) => call.startsWith("reject")),
      cancellations === 1 ? [] : [`reject:${a.doc.checkpoint().clientId}:2`]);
    assert.equal(h.server.snapshot().serverSeq, cancellations);
  });

  for (const push of [false, true]) it(`keeps receiving ${push ? "push" : "polled"} commits while cancellation leaves a conflict`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness(), transport = h.transport();
    const subscribe = t.mock.fn((watermark: number, handlers: SyncSubscription) => {
      assert.equal(watermark, 1, "push starts at the rejection's watermark");
      handlers.onOpen();
      return () => {};
    });
    const a = await connectSync(Board, { pollInterval: push ? 0 : 1000, transport: push ? { ...transport, subscribe } : transport });
    t.after(() => a.close());

    a.doc.state.items.push("cancel this");
    const cancelled = a.rejectPending();
    a.doc.state.items.push("depends on the cancelled insertion");
    assert.equal(await cancelled, true);
    assert.equal(a.status, "blocked");
    assert.equal(a.doc.replayConflict?.batch.seq, 2);
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 1);

    const checkpoint = a.doc.checkpoint();
    const failure = new Error("Cancellation request lost");
    h.fault((call) => call === "reject" ? failure : undefined);
    const seen = statuses(a);
    await assert.rejects(a.rejectPending(), (cause) => cause === failure);
    assert.deepEqual(seen, ["syncing", "blocked"]);
    assert.deepEqual(a.doc.checkpoint(), checkpoint);
    assert.equal(h.server.snapshot().serverSeq, 1);
    h.fault(() => undefined);

    const peer = h.server.openClient();
    const { commit } = h.server.receive({ clientId: peer, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 42 }] });
    if (push) {
      assert.equal(a.push, "open");
      const subscription = subscribe.mock.calls[0]?.arguments[1];
      assert.ok(subscription);
      subscription.onCommits(wire([commit]));
    } else {
      t.mock.timers.tick(1000);
    }
    await tick();

    assert.equal(a.doc.state.count.value, 42);
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 2);
    assert.equal(a.status, "blocked");
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map((batch) => batch.seq), [2]);
    assert.deepEqual(transport.calls.filter((call) => call.startsWith("submit:")), []);
  });

  it("catches up a lost cancellation reply before retrying and uses the resulting replay status", async (t) => {
    const h = harness(), transport = h.transport();
    let loseReply = false;
    const lostReply = new Error("Cancellation response lost");
    const a = await connectSync(Board, { pollInterval: 0, transport: {
      ...transport,
      async reject(batch) {
        await transport.reject(batch);
        if (loseReply) throw lostReply;
      },
    } });
    t.after(() => a.close());
    a.doc.state.items.push("cancel this");
    const cancelled = a.rejectPending();
    a.doc.state.items.push("depends on the cancelled insertion");
    a.doc.state.count.value = 7;
    assert.equal(await cancelled, true);
    assert.equal(a.status, "blocked");
    assert.equal(a.doc.replayConflict?.batch.seq, 2);
    assert.equal(await a.sync(), false, "settle the sync requested by the later local edits");
    const checkpoint = a.doc.checkpoint();

    loseReply = true;
    await assert.rejects(a.rejectPending(), (cause) => cause === lostReply);
    assert.equal(a.status, "blocked");
    assert.deepEqual(a.doc.checkpoint(), checkpoint);
    assert.equal(h.server.snapshot().serverSeq, 2);

    loseReply = false;
    const lostRequest = new Error("Next cancellation request lost");
    h.fault((call) => call === "reject" ? lostRequest : undefined);
    await assert.rejects(a.rejectPending(), (cause) => cause === lostRequest);
    assert.equal(a.status, "idle");
    assert.equal(a.doc.replayConflict, null);
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 2);
    assert.deepEqual(a.doc.checkpoint().pendingBatches.map(({ seq }) => seq), [3]);
    assert.deepEqual(transport.calls.filter((call) => call.startsWith("reject:")),
      [1, 2, 3].map((seq) => `reject:${checkpoint.clientId}:${seq}`));
    assert.deepEqual(transport.calls.filter((call) => call.startsWith("submit:")), []);

    h.fault(() => undefined);
    assert.equal(await a.rejectPending(), true);
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 3);
    assert.deepEqual(a.doc.checkpoint().pendingBatches, []);
    assert.equal(a.doc.state.count.value, 0);
  });

  it("saves the last edit but starts no transport work when a status listener stops the pass", async (t) => {
    const h = harness();
    let saves = 0;
    const a = await connectSync(Board, { pollInterval: 0, transport: h.transport(), save() { saves++; } });
    t.after(() => a.close());
    a.on("status", (status) => { if (status === "syncing") a.close(); });
    a.doc.state.count.value = 1;
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "closed");
    assert.equal(saves, 2, "the initial checkpoint and the edit at close");
    assert.deepEqual(h.calls, ["register"]);
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1);
  });

  for (const rejectFinal of [false, true]) it(`closes the store once after a queued final save ${rejectFinal ? "fails" : "succeeds"}`, async (t) => {
    const h = harness(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const events: string[] = [];
    const a = await connectSync(Board, { pollInterval: 0, transport: {
      ...h.transport(), close() { events.push("transport"); },
    }, store: {
      async load() { return undefined; }, async clear() {},
      async save(stored) {
        const { lastLocalSeq } = decodeClientCheckpoint(Board, stored);
        events.push(`save ${lastLocalSeq}`);
        if (lastLocalSeq === 1) { started.resolve(); await release.promise; }
        await tick();
        events.push(`end ${lastLocalSeq}`);
        if (rejectFinal && lastLocalSeq === 3) throw new Error("storage full");
      },
      close() { events.push("store"); closed.resolve(); },
    } });
    t.after(() => { a.close(); release.resolve(); });
    a.doc.state.count.value = 1;
    await started.promise;
    a.doc.state.count.value = 2;
    await tick();
    a.doc.state.count.value = 3;
    a.on("status", (status) => { if (status === "closed") a.doc.state.count.value = 4; });
    a.close();
    a.close();
    assert.equal(a.status, "closed");
    assert.deepEqual(events, ["save 0", "end 0", "save 1", "transport"]);
    release.resolve();
    await closed.promise;
    assert.deepEqual(events, ["save 0", "end 0", "save 1", "transport", "end 1", "save 3", "end 3", "store"]);
    assert.deepEqual(h.calls, ["register"]);
    assert.equal(a.status, "closed");
    assert.equal(a.error, undefined);
  });

  for (const rejectSave of [false, true]) it(`ignores a save that ${rejectSave ? "rejects" : "resolves"} after stop`, async (t) => {
    const h = harness();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const late = new Error("late storage failure");
    let saves = 0;
    const a = await connectSync(Board, { pollInterval: 0, transport: h.transport(), async save() {
      if (++saves > 1) { entered.resolve(); await gate.promise; if (rejectSave) throw late; }
    } });
    t.after(() => { a.close(); gate.resolve(); });
    a.doc.state.count.value = 1;
    const syncing = a.sync();
    await entered.promise;
    const saved = a.doc.checkpoint();
    const flushing = a.flushLocal();
    a.close(); gate.resolve();
    await assert.rejects(flushing, /closed/);
    assert.equal(await syncing, false);
    assert.equal(a.status, "closed");
    assert.equal(a.error, undefined);
    assert.deepEqual(a.doc.checkpoint(), saved);
    assert.deepEqual(h.calls, ["register"]);
    assert.equal(saves, 2);
  });

  it("ignores a network rejection after stop instead of scheduling a retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness(), transport = h.transport();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const a = await connectSync(Board, { pollInterval: 1000, transport: {
      ...transport,
      async commitsSince(watermark) {
        await transport.commitsSince(watermark);
        entered.resolve(); await gate.promise;
        throw new Error("late network failure");
      },
    } });
    t.after(() => { a.close(); gate.resolve(); });
    const syncing = a.sync();
    await entered.promise;
    a.close(); gate.resolve();
    assert.equal(await syncing, false);
    assert.equal(a.status, "closed");
    const calls = h.calls.slice();
    t.mock.timers.tick(60_000); await tick();
    assert.deepEqual(h.calls, calls);
  });

  it("stops between commits when a document callback stops the client", async (t) => {
    const h = harness();
    let saves = 0;
    const a = await connectSync(Board, { pollInterval: 0, transport: h.transport(), save() { saves++; } });
    t.after(() => a.close());
    const peer = h.server.openClient();
    for (const seq of [1, 2]) h.server.receive({ clientId: peer, seq, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: seq }] });
    a.doc.on("change", () => a.close());
    assert.equal(await a.sync(), false);
    assert.equal(a.status, "closed");
    assert.equal(a.doc.state.count.value, 1, "the first commit completed, the next was not delivered");
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, 1);
    assert.equal(saves, 1, "no new save starts after the callback stops the client");
  });

  it("polls for remote commits and fails when a status listener throws", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    const a = await connectSync(Board, { transport: h.transport(), pollInterval: 1000 });
    const b = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    t.mock.timers.tick(0); await tick(); await tick();
    b.doc.state.items.push("remote");
    await b.sync();
    assert.deepEqual(a.doc.state.items.toArray(), []);
    t.mock.timers.tick(1000); await tick(); await tick();
    assert.deepEqual(a.doc.state.items.toArray(), ["remote"]);
    const bug = new Error("listener bug");
    a.on("status", () => { throw bug; });
    await assert.rejects(a.sync(), /status listener threw/);
    assert.equal(a.status, "failed");
    assert.ok(a.error instanceof Error);
    assert.equal(a.error.cause, bug);
    b.close();
  });

  it("restores from a checkpoint without registering and resends pending work after catching up", async () => {
    const h = harness();
    const first = await connectSync(Board, { transport: h.transport(), pollInterval: 0 });
    let lose = true;
    h.fault((call) => call === "submit" && lose ? (lose = false, "after") : undefined);
    first.doc.state.items.push("accepted");
    first.doc.state.items.push("unsent");
    await first.sync();
    first.close();
    const saved = decodeClientCheckpoint(Board, wire(first.doc.checkpoint()));
    assert.equal(saved.pendingBatches.length, 2);
    const transport = h.transport();
    const resumed = await connectSync(Board, { transport, checkpoint: saved, pollInterval: 0 });
    assert.equal(await resumed.sync(), true);
    assert.ok(!transport.calls.includes("register"));
    assert.deepEqual(h.server.snapshot().data.items.values, ["accepted", "unsent"]);
    assert.deepEqual(transport.calls.filter((call) => call.startsWith("submit")).map((call) => call.split(":")[2]), ["2"]);
    resumed.close();
  });

  for (const seed of fuzzSeeds([1, 42, 2026])) it(`delivers every batch exactly once over a lossy transport seed=${seed}`, async () => {
    const h = harness();
    const random = seededRandom(seed);
    const clients: SyncClient<Shape>[] = [];
    for (let index = 0; index < 3; index++) {
      clients.push(await connectSync(Board, { transport: h.transport(), pollInterval: 0, retry: { initialDelay: 60_000 } }));
    }
    h.fault(() => { const roll = random(10); return roll === 0 ? "before" : roll === 1 ? "after" : undefined; });
    let next = 0;
    for (let step = 0; step < 200; step++) {
      const client = clients[random(3)]!;
      if (random(3) === 0) await client.sync().catch(() => {});
      else client.doc.state.items.push(`item-${next++}`);
    }
    h.fault(() => undefined);
    // A pass that met a fault may still be ending, and a sync() that joins it reports that.
    for (const client of clients) await client.sync();
    for (let round = 0; round < 2; round++) for (const client of clients) assert.equal(await client.sync(), true);
    const values = h.server.snapshot().data.items.values;
    assert.deepEqual([...values].sort(), Array.from({ length: next }, (_, index) => `item-${index}`).sort(), "no loss and no duplicates");
    for (const client of clients) {
      assert.deepEqual(client.doc.state.items.toArray(), values);
      assert.deepEqual(client.doc.checkpoint().pendingBatches, []);
      client.close();
    }
  });
});
