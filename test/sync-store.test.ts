import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { IDBFactory } from "fake-indexeddb";

import { createServer, decodeClientBatch, decodeClientCheckpoint, defineDocument, list, value, type ClientBatch } from "@articollab/core";
import { ListState } from "../packages/core/dist/list.js";
import {
  CheckpointLockedError, connectSync, openIndexedDbStore,
  type CheckpointStore, type IndexedDbCheckpointStore, type SyncTransport,
} from "@articollab/sync";
import { openFileStore, type FileStoreFileSystem } from "@articollab/sync/node";

const Board = defineDocument({ items: list<string>(), count: value(0) });
const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** An in-process server behind a JSON transport; `hold()` makes the next submission wait until released. */
function harness() {
  const server = createServer(Board);
  const submitted: string[] = [];
  let gate: Promise<void> | undefined;
  return {
    server, submitted,
    hold() {
      let release = () => {};
      gate = new Promise<void>((resolve) => { release = resolve; });
      return () => { gate = undefined; release(); };
    },
    transport(): SyncTransport {
      return {
        async register() { return { clientId: server.openClient(), snapshot: wire(server.snapshot()) }; },
        async submit(batch: ClientBatch) {
          submitted.push(`${batch.clientId}:${batch.seq}`);
          if (gate !== undefined) await gate;
          server.receive(decodeClientBatch(Board, wire(batch)));
        },
        async reject(batch: ClientBatch) { server.reject(decodeClientBatch(Board, wire(batch))); },
        async commitsSince(watermark: number) { return wire(server.commitsSince(watermark)); },
      };
    },
  };
}

/** A fresh in-memory IndexedDB and a unique database name per test. */
function idb(t: TestContext) {
  const indexedDB = new IDBFactory();
  const database = `test-${randomUUID()}`;
  const opened: IndexedDbCheckpointStore[] = [];
  t.after(() => { for (const store of opened) store.close(); });
  return {
    async open(key = "writer", slots?: number) {
      const store = await openIndexedDbStore(slots === undefined ? { database, key, indexedDB } : { database, key, slots, indexedDB });
      opened.push(store);
      return store;
    },
  };
}

async function directory(t: TestContext): Promise<string> {
  const path = await fs.mkdtemp(join(tmpdir(), "articollab-store-"));
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  return path;
}

describe("IndexedDB checkpoint store", () => {
  it("saves, loads and clears one key's checkpoint as JSON", async (t) => {
    const db = idb(t);
    const store = await db.open("a");
    assert.equal(await store.load(), undefined);
    await store.save({ clientId: "client-1", nested: { values: [1, "two"] } });
    assert.deepEqual(await store.load(), { clientId: "client-1", nested: { values: [1, "two"] } });
    const other = await db.open("b");
    assert.equal(await other.load(), undefined, "keys are independent");
    await store.clear();
    assert.equal(await store.load(), undefined);
    store.close();
    store.close();
    await assert.rejects(store.load(), /closed/);
    await assert.rejects(store.save({}), /closed/);
  });

  it("refuses a second open of the same key until the first is closed", async (t) => {
    const db = idb(t);
    const first = await db.open();
    await first.save({ from: "first" });
    await assert.rejects(db.open(), (error) => error instanceof CheckpointLockedError && error.name === "CheckpointLockedError");
    first.close();
    const second = await db.open();
    assert.deepEqual(await second.load(), { from: "first" }, "the data survives closing");
  });

  it("validates options and the environment", async () => {
    await assert.rejects(openIndexedDbStore({ database: "", key: "k", indexedDB: new IDBFactory() }), TypeError);
    for (const slots of [0, 1.5, 65, Number.NaN]) {
      await assert.rejects(openIndexedDbStore({ database: "d", key: "k", slots, indexedDB: new IDBFactory() }), RangeError, String(slots));
    }
    // @ts-expect-error Slots are a number.
    await assert.rejects(openIndexedDbStore({ database: "d", key: "k", slots: "2", indexedDB: new IDBFactory() }), TypeError);
    await assert.rejects(openIndexedDbStore({ database: "d", key: "k" }), /indexedDB is unavailable/);
  });
});

describe("IndexedDB checkpoint store slots", () => {
  const withPending = { clientId: "client-1", pendingBatches: [{ seq: 1 }] };
  const withoutPending = { clientId: "client-2", pendingBatches: [] };

  it("gives each open a free slot of one key until every slot is held", async (t) => {
    const db = idb(t);
    const opened = [await db.open("doc", 3), await db.open("doc", 3), await db.open("doc", 3)];
    assert.deepEqual(opened.map(({ slot, key }) => [slot, key]), [[0, "doc"], [1, "doc#1"], [2, "doc#2"]]);
    await assert.rejects(db.open("doc", 3), (error) => error instanceof CheckpointLockedError && /All 3/.test(error.message));
    await opened[1]!.save({ from: "slot 1" });
    assert.equal(await opened[0]!.load(), undefined, "slots keep separate checkpoints");
    opened[1]!.close();
    const again = await db.open("doc", 3);
    assert.deepEqual([again.slot, await again.load()], [1, { from: "slot 1" }], "a closed slot is taken again with its checkpoint");
  });

  it("prefers a free slot with pending edits, then one with a checkpoint, then the lowest", async (t) => {
    const db = idb(t);
    // Fill the slots from a "previous visit", then close them all.
    const earlier = [await db.open("doc", 4), await db.open("doc", 4), await db.open("doc", 4), await db.open("doc", 4)];
    await earlier[0]!.save(withoutPending);
    await earlier[2]!.save(withPending);
    await earlier[3]!.save("not a checkpoint");
    for (const store of earlier) store.close();
    const order = [];
    for (let index = 0; index < 4; index++) order.push((await db.open("doc", 4)).slot);
    assert.deepEqual(order, [2, 0, 1, 3], "pending first, then a saved session, then the lowest; unreadable counts as empty");
  });

  it("shares slot 0 with stores opened without slots", async (t) => {
    const db = idb(t);
    const plain = await db.open("doc");
    await plain.save(withoutPending);
    const pooled = await db.open("doc", 2);
    assert.equal(pooled.slot, 1, "slot 0 is held by the plain store");
    plain.close();
    pooled.close();
    const adopted = await db.open("doc", 2);
    assert.deepEqual([adopted.slot, adopted.key, await adopted.load()], [0, "doc", withoutPending]);
    await assert.rejects(db.open("doc"), CheckpointLockedError, "the plain key is slot 0's lock");
  });
});

describe("File checkpoint store", () => {
  it("saves atomically, loads, clears and leaves no temporary files", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "writer.json");
    const store = await openFileStore(path);
    t.after(() => store.close());
    assert.equal(await store.load(), undefined);
    await store.save({ seq: 1 });
    await store.save({ seq: 2 });
    assert.deepEqual(await store.load(), { seq: 2 });
    assert.deepEqual((await fs.readdir(dir)).toSorted(), ["writer.json", "writer.json.lock"]);
    await store.clear();
    assert.equal(await store.load(), undefined);
    await store.clear();
  });

  it("keeps the previous checkpoint when a save fails before replacing it", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "writer.json");
    let failRename = false;
    const flaky: FileStoreFileSystem = {
      readFile: (file, encoding) => fs.readFile(file, encoding),
      open: (file, flags) => fs.open(file, flags),
      rm: (file, options) => fs.rm(file, options),
      async rename(from, to) {
        if (failRename) throw new Error("disk full");
        await fs.rename(from, to);
      },
    };
    const store = await openFileStore(path, { fs: flaky });
    t.after(() => store.close());
    await store.save({ seq: 1 });
    failRename = true;
    await assert.rejects(store.save({ seq: 2, padding: "x".repeat(10_000) }), /disk full/);
    assert.deepEqual(JSON.parse(await fs.readFile(path, "utf8")), { seq: 1 }, "the file was never partly written");
    assert.deepEqual(await fs.readdir(dir), ["writer.json"], "the temporary file was removed");
  });

  it("finishes a save that was running at close before a reopened store can write", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "writer.json");
    let releaseRename = () => {};
    const renameGate = new Promise<void>((resolve) => { releaseRename = resolve; });
    let slowRename = true;
    const slow: FileStoreFileSystem = {
      readFile: (file, encoding) => fs.readFile(file, encoding),
      open: (file, flags) => fs.open(file, flags),
      rm: (file, options) => fs.rm(file, options),
      async rename(from, to) {
        if (slowRename) { slowRename = false; await renameGate; }
        await fs.rename(from, to);
      },
    };
    const first = await openFileStore(path, { fs: slow });
    const stale = first.save({ seq: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20)); // The old save now waits inside rename.
    first.close(); // For example a client stopping while its save is still running.
    await assert.rejects(first.save({ seq: 9 }), /closed/);
    // Reopen and save at once; the stalled old save is released only afterwards.
    const racing = (async () => {
      const second = await openFileStore(path); // Waits for the running save instead of overlapping it.
      await second.save({ seq: 2 });
      return second;
    })();
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseRename();
    const second = await racing;
    t.after(() => second.close());
    await stale;
    assert.deepEqual(await second.load(), { seq: 2 }, "the older save never lands after the newer one");
  });

  it("reports a corrupt file instead of treating it as empty, and refuses a second open in this process", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "writer.json");
    await fs.writeFile(path, "{not json");
    const store = await openFileStore(path);
    await assert.rejects(store.load(), /not valid JSON/);
    await assert.rejects(openFileStore(join(dir, ".", "writer.json")), CheckpointLockedError);
    store.close();
    const again = await openFileStore(path);
    again.close();
    await assert.rejects(openFileStore(""), TypeError);
  });
});

describe("connectSync with a store", () => {
  it("restores pending work after a reload and sends it exactly once", async (t) => {
    const h = harness(), db = idb(t);
    const before = await connectSync(Board, { transport: h.transport(), pollInterval: 0, store: await db.open() });
    const release = h.hold();
    before.doc.state.items.push("sent before the reload");
    await tick(); await tick();
    assert.equal(h.submitted.length, 1, "the first submission is waiting on the network");
    before.doc.state.items.push("typed while waiting");
    await tick(); await tick();
    // The page reloads while the request is still open.
    before.close();
    release();
    await tick();
    const after = await connectSync(Board, { transport: h.transport(), pollInterval: 0, store: await db.open() });
    t.after(() => after.close());
    assert.equal(after.doc.checkpoint().clientId, before.doc.checkpoint().clientId, "same writer");
    assert.deepEqual(after.doc.state.items.toArray(), ["sent before the reload", "typed while waiting"]);
    assert.equal(await after.sync(), true);
    assert.deepEqual(h.server.snapshot().data.items.values, ["sent before the reload", "typed while waiting"]);
    assert.deepEqual(h.submitted.filter((entry) => entry.endsWith(":1")).length, 1, "the first batch was sent once");
  });

  it("saves every local edit even while a pass waits on the network", async (t) => {
    const h = harness(), db = idb(t);
    const store = await db.open();
    const save = t.mock.method(ListState.prototype, "save");
    const transport = h.transport();
    const started = Promise.withResolvers<void>();
    const submit = transport.submit.bind(transport);
    t.mock.method(transport, "submit", async (batch: ClientBatch) => {
      started.resolve();
      await submit(batch);
    });
    const client = await connectSync(Board, { transport, pollInterval: 0, store });
    t.after(() => client.close());
    const initial = decodeClientCheckpoint(Board, await store.load());
    const initialSaveCount = save.mock.callCount();
    let write = Promise.withResolvers<void>();
    const saveCheckpoint = store.save.bind(store);
    t.mock.method(store, "save", async (checkpoint: unknown) => {
      await saveCheckpoint(checkpoint);
      write.resolve();
    });
    const release = h.hold();
    try {
      for (const [index, edit] of [
        () => client.doc.state.items.push("first"),
        () => client.doc.state.items.push("second"),
        () => { client.doc.state.count.value = 3; },
      ].entries()) {
        write = Promise.withResolvers<void>();
        edit();
        await write.promise;
        await started.promise;
        assert.deepEqual(h.submitted, [`${initial.clientId}:1`], "the first submission is stalled");
        const saved = decodeClientCheckpoint(Board, await store.load());
        assert.equal(saved.lastLocalSeq, index + 1);
        assert.deepEqual(saved.pendingBatches.map(({ seq }) => seq), [1, 2, 3].slice(0, index + 1));
        assert.deepEqual(saved.snapshot, initial.snapshot);
      }
      assert.equal(save.mock.callCount(), initialSaveCount);
    } finally {
      release();
    }
    assert.equal(await client.sync(), true);
  });

  it("never lets an older checkpoint overwrite a newer one when saves are slow", async (t) => {
    const h = harness();
    const writes: number[] = [];
    let active = 0;
    const slow: CheckpointStore = {
      async load() { return undefined; },
      async save(checkpoint) {
        active++;
        assert.equal(active, 1, "saves never overlap");
        await new Promise((resolve) => setTimeout(resolve, 5));
        writes.push(decodeClientCheckpoint(Board, wire(checkpoint)).lastLocalSeq);
        active--;
      },
      async clear() {},
      close() {},
    };
    const client = await connectSync(Board, { transport: h.transport(), pollInterval: 0, store: slow });
    t.after(() => client.close());
    for (let index = 0; index < 5; index++) {
      client.doc.state.items.push(String(index));
      await tick();
    }
    assert.equal(await client.sync(), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(writes, writes.toSorted((a, b) => a - b), "saved sequences never go backwards");
    assert.equal(writes.at(-1), 5);
  });

  it("fails the client when a save fails, rejects invalid stored data and invalid option combinations", async (t) => {
    const h = harness(), db = idb(t);
    let broken = false;
    const store = await db.open();
    const failing: CheckpointStore = {
      load: () => store.load(),
      async save(checkpoint) { if (broken) throw new Error("quota exceeded"); await store.save(checkpoint); },
      clear: () => store.clear(),
      close: () => store.close(),
    };
    const client = await connectSync(Board, { transport: h.transport(), pollInterval: 0, store: failing });
    broken = true;
    client.doc.state.items.push("x");
    await tick(); await tick(); await tick();
    assert.equal(client.status, "failed");
    assert.match(String(client.error), /quota exceeded/);
    client.close();

    const corrupt = await db.open("corrupt");
    await corrupt.save({ clientId: "client-1" });
    await assert.rejects(connectSync(Board, { transport: h.transport(), pollInterval: 0, store: corrupt }));
    const reopened = await db.open("corrupt");
    assert.deepEqual(await reopened.load(), { clientId: "client-1" });

    const other = await db.open("other");
    await assert.rejects(connectSync(Board, { transport: h.transport(), store: other, save() {} }), TypeError);
    const afterInvalidOptions = await db.open("other");
    assert.equal(await afterInvalidOptions.load(), undefined);
  });

  for (const phase of ["load", "register", "save"]) it(`closes both resources when startup fails during ${phase}`, async (t) => {
    const h = harness(), transport = h.transport();
    const failure = new Error(`Startup ${phase} failed`);
    const closeStore = t.mock.fn(() => { if (phase === "load") throw new Error("Store close failed"); });
    const closeTransport = t.mock.fn(() => { if (phase === "load") throw new Error("Transport close failed"); });

    await assert.rejects(connectSync(Board, { pollInterval: 0, store: {
      async load() { if (phase === "load") throw failure; return undefined; },
      async save() { if (phase === "save") throw failure; },
      async clear() {},
      close: closeStore,
    }, transport: {
      ...transport,
      async register() {
        if (phase === "register") throw failure;
        return transport.register();
      },
      close: closeTransport,
    } }), (cause) => cause === failure);
    assert.equal(closeStore.mock.callCount(), 1);
    assert.equal(closeTransport.mock.callCount(), 1);
  });

  it("runs one writer per tab from one key and lets a later tab send a closed tab's edits", async (t) => {
    const h = harness(), db = idb(t);
    const connect = async () => connectSync(Board, { transport: h.transport(), pollInterval: 0, store: await db.open("doc", 2) });
    const first = await connect(), second = await connect();
    t.after(() => { first.close(); second.close(); });
    assert.notEqual(first.doc.checkpoint().clientId, second.doc.checkpoint().clientId, "each tab is its own writer");
    first.doc.state.items.push("from the first tab");
    second.doc.state.items.push("from the second tab");
    await first.sync(); await second.sync(); await first.sync();
    assert.deepEqual(first.doc.state.items.toArray(), second.doc.state.items.toArray());
    assert.equal(first.doc.state.items.length, 2);

    // The second tab edits while its request hangs, then closes.
    const release = h.hold();
    second.doc.state.items.push("left behind");
    await tick(); await tick();
    const closedId = second.doc.checkpoint().clientId;
    second.close();
    release();
    await tick();
    const third = await connect();
    t.after(() => third.close());
    assert.equal(third.doc.checkpoint().clientId, closedId, "the free slot is taken over with its writer");
    assert.equal(await third.sync(), true);
    await first.sync();
    assert.ok(first.doc.state.items.toArray().includes("left behind"));
    assert.equal(h.submitted.filter((entry) => entry === `${closedId}:2`).length, 1, "the left-behind batch was sent once");
  });

  it("restores an edit made in the same turn as close on an immediate reopen", async (t) => {
    const h = harness(), db = idb(t);
    const connect = async () => connectSync(Board, { transport: h.transport(), pollInterval: 0, store: await db.open() });
    const first = await connect();
    first.doc.state.items.push("draft");
    first.close();
    const next = await connect();
    t.after(() => next.close());
    assert.deepEqual(next.doc.state.items.toArray(), ["draft"]);
    assert.deepEqual(h.submitted, []);
    assert.equal(await next.sync(), true);
    assert.equal(h.submitted.length, 1);
  });

  it("releases the store's lock when the client stops", async (t) => {
    const h = harness(), db = idb(t);
    const client = await connectSync(Board, { transport: h.transport(), pollInterval: 0, store: await db.open() });
    await assert.rejects(db.open(), CheckpointLockedError);
    client.close();
    const reopened = await db.open();
    assert.equal(decodeClientCheckpoint(Board, await reopened.load()).clientId, client.doc.checkpoint().clientId);
  });

  it("saves an offline edit when a restart requested in the same turn rejects", async (t) => {
    const db = idb(t);
    const server = createServer(Board, { maxHistory: 0 });
    const register = t.mock.fn(async () => ({ clientId: server.openClient(), snapshot: wire(server.snapshot()) }));
    const submit = t.mock.fn(async (batch: ClientBatch) => { server.receive(decodeClientBatch(Board, wire(batch))); });
    const reject = t.mock.fn(async (batch: ClientBatch) => { server.reject(decodeClientBatch(Board, wire(batch))); });
    const commitsSince = t.mock.fn(async (watermark: number) => wire(server.commitsSince(watermark)));
    const transport: SyncTransport = { register, submit, reject, commitsSince };
    const store = await db.open();
    const first = await connectSync(Board, { transport, pollInterval: 0, store });
    t.after(() => first.close());
    server.write((state) => { state.count.value = 1; });
    assert.equal(await first.sync(), false);
    assert.equal(first.status, "gap");

    const save = t.mock.method(store, "save");
    first.doc.state.items.push("offline draft");
    await assert.rejects(first.restartFromSnapshot(), /would discard pending work/);
    await tick();
    assert.equal(first.status, "gap");
    assert.equal(save.mock.callCount(), 1, "the edit still queues a save");
    await first.flushLocal();
    assert.equal(save.mock.callCount(), 1, "flushing during a gap reuses the existing save");
    const saved = decodeClientCheckpoint(Board, await store.load());
    assert.deepEqual(saved, first.doc.checkpoint());
    assert.equal(saved.lastLocalSeq, 1);
    assert.deepEqual(saved.pendingBatches.map(({ seq }) => seq), [1]);
    assert.equal(register.mock.callCount(), 1);
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(reject.mock.callCount(), 0);
    assert.equal(commitsSince.mock.callCount(), 1, "a gap leaves the edit offline");

    first.close();
    const restored = await connectSync(Board, { transport, pollInterval: 0, store: await db.open() });
    t.after(() => restored.close());
    assert.equal(await restored.sync(), false);
    assert.equal(restored.status, "gap");
    assert.deepEqual(restored.doc.checkpoint(), saved);
    assert.deepEqual(restored.doc.state.items.toArray(), ["offline draft"]);
    assert.equal(register.mock.callCount(), 1, "the saved writer is restored without registering");
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(reject.mock.callCount(), 0);
  });

  it("restarts from a snapshot into the same store, replacing the old session's checkpoint", async (t) => {
    const db = idb(t);
    const server = createServer(Board, { maxHistory: 0 });
    const closeTransport = t.mock.fn(() => {});
    const register = t.mock.fn(async () => ({ clientId: server.openClient(), snapshot: wire(server.snapshot()) }));
    const transport: SyncTransport = {
      register,
      async submit(batch) { server.receive(decodeClientBatch(Board, wire(batch))); },
      async reject(batch) { server.reject(decodeClientBatch(Board, wire(batch))); },
      async commitsSince(watermark) { return wire(server.commitsSince(watermark)); },
      close: closeTransport,
    };
    const store = await db.open();
    const first = await connectSync(Board, { transport, pollInterval: 0, store });
    t.after(() => first.close());
    const peer = server.openClient();
    server.receive({ clientId: peer, seq: 1, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: 1 }] });
    assert.equal(await first.sync(), false);
    assert.equal(first.status, "gap");

    const before = await store.load();
    const failure = new Error("Restart checkpoint could not be saved");
    const save = t.mock.method(store, "save", async () => { throw failure; });
    await assert.rejects(first.restartFromSnapshot(), (cause) => cause === failure);
    save.mock.restore();
    assert.equal(first.status, "gap");
    assert.deepEqual(await store.load(), before);
    assert.equal(closeTransport.mock.callCount(), 0);
    await assert.rejects(db.open(), CheckpointLockedError, "the old client still holds the lock");

    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const originalSave = store.save.bind(store);
    const pendingSave = t.mock.method(store, "save", async (checkpoint: unknown) => {
      entered.resolve();
      await release.promise;
      await originalSave(checkpoint);
    });
    t.after(() => { release.resolve(); });
    const restarting = first.restartFromSnapshot();
    const joined = first.restartFromSnapshot();
    assert.equal(restarting, joined);
    await entered.promise;
    assert.throws(() => { first.doc.state.items.push("too late"); }, /restart is in progress/);
    await assert.rejects(first.sync(), /restart is in progress/);
    await assert.rejects(first.flushLocal(), /restart is in progress/);
    await assert.rejects(first.rejectPending(), /restart is in progress/);
    assert.deepEqual(first.doc.checkpoint().pendingBatches, []);
    assert.deepEqual(await store.load(), before);
    // Retiring the old client must still deliver the replacement even if a listener throws.
    first.on("status", (status) => { if (status === "closed") throw new Error("Old listener failed"); });
    release.resolve();
    const next = await restarting;
    assert.equal(await joined, next);
    assert.equal(register.mock.callCount(), 3, "initial registration, failed restart, successful restart");
    assert.equal(pendingSave.mock.callCount(), 1);
    t.after(() => next.close());
    assert.equal(first.status, "closed");
    assert.notEqual(next.doc.checkpoint().clientId, first.doc.checkpoint().clientId);
    assert.equal(next.doc.state.count.value, 1);
    const saved = decodeClientCheckpoint(Board, await store.load());
    assert.equal(saved.clientId, next.doc.checkpoint().clientId, "the new session replaced the old one");
    await assert.rejects(db.open(), CheckpointLockedError, "the new client still holds the lock");
    first.close();
    assert.equal(closeTransport.mock.callCount(), 0);
    await next.sync();
    next.close();
    assert.equal(closeTransport.mock.callCount(), 1);
  });

  for (const phase of ["register", "save"] as const) {
    it(`cancels a restart closed during ${phase} and leaves resource cleanup to the old client`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const h = harness(), base = h.transport();
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const closeStore = t.mock.fn(() => {});
      const closeTransport = t.mock.fn(() => {});
      let hold = false;
      const saved: unknown[] = [];
      const catchUp = t.mock.fn(async (): Promise<null> => null);
      const subscribe = t.mock.fn(() => () => {});
      const old = await connectSync(Board, { transport: {
        ...base, commitsSince: catchUp, subscribe, close: closeTransport,
        async register() {
          if (hold && phase === "register") { entered.resolve(); await release.promise; }
          return base.register();
        },
      }, store: {
        async load() { return undefined; },
        async save(checkpoint) {
          if (hold && phase === "save") { entered.resolve(); await release.promise; }
          saved.push(wire(checkpoint));
        },
        async clear() {},
        close: closeStore,
      } });
      t.after(() => { old.close(); release.resolve(); });
      assert.equal(await old.sync(), false);
      assert.equal(old.status, "gap");
      hold = true;
      const restart = old.restartFromSnapshot();
      const rejected = assert.rejects(restart, /client is closed/);
      await entered.promise;
      old.close();
      assert.equal(old.status, "closed");
      assert.equal(closeStore.mock.callCount(), 1);
      assert.equal(closeTransport.mock.callCount(), 1);
      release.resolve();
      await rejected;
      old.close();
      t.mock.timers.tick(60_000);
      await tick();
      assert.equal(closeStore.mock.callCount(), 1);
      assert.equal(closeTransport.mock.callCount(), 1);
      assert.equal(saved.length, phase === "save" ? 2 : 1);
      assert.equal(catchUp.mock.callCount(), 1);
      assert.equal(subscribe.mock.callCount(), 0);
    });
  }
});
