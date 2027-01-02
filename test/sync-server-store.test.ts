import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import {
  SAVED_DATA_FORMAT,
  createClient, createServer, decodeServerLogEntry, decodeSnapshot, defineDocument, list, value, type ClientBatch, type DocumentOperation,
} from "@articollab/core";
import {
  CheckpointLockedError, connectSync, createHttpTransport, createSyncHandler, createSyncHost, openServer, persistServer,
  type PersistedServer, type ServerStore, type SyncClient,
} from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";
import { openPostgresServerStore, type PostgresClient } from "@articollab/sync/postgres";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { syncRequest } from "./fixtures/sync-request.ts";
import { runServerStoreDemo } from "../examples/server-store.ts";

const Board = defineDocument({ items: list<string>(), count: value(0) });
type Shape = typeof Board.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

const clone = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

/** A store that keeps parsed JSON in `saved`, which outlives the store like a file or a database. */
function memoryStore(saved: { checkpoint?: unknown; entries: unknown[] } = { entries: [] }) {
  const calls: string[] = [];
  const state = { closed: false, fail: undefined as Error | undefined, hold: undefined as Promise<void> | undefined };
  const store: ServerStore = {
    load: () => Promise.resolve(saved.checkpoint === undefined ? undefined : { checkpoint: clone(saved.checkpoint), entries: saved.entries.map(clone) }),
    async append(entries) {
      calls.push(`append ${entries.length}`);
      await state.hold;
      if (state.fail !== undefined) throw state.fail;
      saved.entries.push(...entries.map(clone));
    },
    compact(checkpoint) {
      calls.push("compact");
      saved.checkpoint = clone(checkpoint);
      saved.entries = [];
      return Promise.resolve();
    },
    close() { state.closed = true; },
  };
  return { store, saved, calls, state };
}

const set = (clientId: string, seq: number, count = seq): Batch =>
  ({ clientId, seq, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: count }] });

describe("Server persistence", () => {
  it("starts an empty store with a checkpoint, appends each flush and compacts every compactEvery entries", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store, { compactEvery: 4 });
    assert.deepEqual(memory.calls, ["compact"]);
    const { server } = opened;
    const a = server.openClient();
    await opened.flush();
    server.receive(set(a, 1));
    server.receive(set(a, 2));
    await opened.flush();
    assert.deepEqual(memory.calls, ["compact", "append 1", "append 2"]);
    assert.equal(memory.saved.entries.length, 3);
    server.receive(set(a, 3));
    await opened.flush();
    assert.deepEqual(memory.calls.slice(3), ["append 1", "compact"]);
    assert.equal(memory.saved.entries.length, 0);
    await opened.flush(); // Nothing new.
    assert.equal(memory.calls.length, 5);
    server.receive(set(a, 4, 9));
    await opened.close();
    assert.ok(memory.state.closed);
    await assert.rejects(opened.flush(), /closed/);

    const reopened = await openServer(Board, memoryStore(memory.saved).store);
    assert.deepEqual(reopened.server.checkpoint(), server.checkpoint());
    assert.equal(reopened.server.snapshot().data.count, 9);
  });

  it("restores from many entries and compacts at the next flush", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store, { compactEvery: 1000 });
    const a = opened.server.openClient();
    for (let seq = 1; seq <= 5; seq++) opened.server.receive(set(a, seq));
    await opened.close();
    const reopened = await openServer(Board, memoryStore(memory.saved).store, { compactEvery: 3 });
    assert.equal(reopened.server.snapshot().data.count, 5);
    reopened.server.receive(set(a, 6));
    await reopened.flush();
    assert.equal(memory.saved.entries.length, 0, "six saved entries already passed compactEvery");
  });

  it("compacts once the entries since the checkpoint reach compactBytes, counted as UTF-8, also after a restore", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store, { compactBytes: 2500 });
    const { server } = opened;
    const a = server.openClient();
    const big = (seq: number, item: string): Batch => ({
      clientId: a, seq, baseSeq: 0, operations: [{
        type: "list/insert", path: "items", before: null, id: { bunchId: JSON.stringify([a, "items", seq]), counter: 0 }, value: item,
      }],
    });
    // An entry holds the item twice, in the batch and in its commit: about 1000 characters but 1600 bytes.
    server.receive(big(1, "é".repeat(300)));
    await opened.flush();
    assert.deepEqual(memory.calls, ["compact", "append 2"]);
    server.receive(big(2, "é".repeat(300)));
    await opened.flush();
    assert.deepEqual(memory.calls.slice(2), ["append 1", "compact"], "past 2500 bytes in UTF-8, though not in characters");
    server.receive(big(3, "x".repeat(100)));
    await opened.close();
    assert.equal(memory.saved.entries.length, 1);
    // Reopened with a lower limit, the saved entry is already past it.
    const reopened = await openServer(Board, memoryStore(memory.saved).store, { compactBytes: 500 });
    reopened.server.receive(big(4, "y"));
    await reopened.flush();
    assert.equal(memory.saved.entries.length, 0, "compacted at the first flush");
    await reopened.close();
  });

  it("waits to compact until nothing is pending, so the checkpoint holds exactly the appended entries", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store, { compactEvery: 2 });
    const { server } = opened;
    const a = server.openClient();
    server.receive(set(a, 1));
    let release = () => {};
    memory.state.hold = new Promise((resolve) => { release = resolve; });
    const first = opened.flush();
    await Promise.resolve();
    server.receive(set(a, 2)); // Recorded while the append is in flight.
    release();
    await first;
    assert.deepEqual(memory.calls, ["compact", "append 2"], "no compaction with an entry pending");
    memory.state.hold = undefined;
    await opened.flush();
    assert.deepEqual(memory.calls.slice(2), ["append 1", "compact"]);
    const reopened = await openServer(Board, memoryStore(memory.saved).store);
    assert.deepEqual(reopened.server.checkpoint(), server.checkpoint());
  });

  it("fails every later flush after a failed write, and still closes the store", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store);
    opened.server.openClient();
    const failure = new Error("disk full");
    memory.state.fail = failure;
    await assert.rejects(opened.flush(), (error) => error === failure);
    memory.state.fail = undefined;
    await assert.rejects(opened.flush(), (error) => error === failure);
    await assert.rejects(opened.close(), (error) => error === failure);
    assert.ok(memory.state.closed);
  });

  it("shares close while waiting for the store after the last flush", async () => {
    const memory = memoryStore();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    memory.store.close = async () => {
      calls++;
      assert.deepEqual(memory.calls, ["compact", "append 1"]);
      started.resolve();
      await release.promise;
      memory.state.closed = true;
    };
    const opened = await openServer(Board, memory.store);
    opened.server.openClient();
    const closing = opened.close();
    try {
      assert.equal(opened.close(), closing);
      await assert.rejects(opened.flush(), /closed/);
      await started.promise;
      assert.equal(await Promise.race([closing, Promise.resolve("pending")]), "pending");
    } finally {
      release.resolve();
      await closing;
    }
    assert.equal(opened.close(), closing);
    assert.equal(calls, 1);
    assert.ok(memory.state.closed);
  });

  it("reports cleanup failure and keeps the flush error if both fail", async () => {
    const cleanupError = new Error("unlock failed");
    for (const flushError of [undefined, new Error("disk full")]) {
      const memory = memoryStore();
      memory.state.fail = flushError;
      let calls = 0;
      memory.store.close = async () => { calls++; throw cleanupError; };
      const opened = await openServer(Board, memory.store);
      opened.server.openClient();
      const closing = opened.close();
      assert.equal(opened.close(), closing);
      await assert.rejects(closing, (error) => error === (flushError ?? cleanupError));
      assert.equal(calls, 1);
    }
  });

  it("persists a server it did not open, and checks compactEvery and compactBytes", async () => {
    const server = createServer(Board);
    const memory = memoryStore();
    await memory.store.compact(server.checkpoint());
    const persistence = persistServer(server, memory.store, { compactEvery: 1 });
    server.openClient();
    await persistence.flush();
    assert.deepEqual(memory.calls, ["compact", "append 1", "compact"]);
    assert.throws(() => persistServer(server, memory.store, { compactEvery: 0 }), RangeError);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong type on purpose.
    await assert.rejects(openServer(Board, memoryStore().store, { compactEvery: "1" as unknown as number }), TypeError);
    assert.throws(() => persistServer(server, memory.store, { compactBytes: 0 }), RangeError);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong type on purpose.
    await assert.rejects(openServer(Board, memoryStore().store, { compactBytes: "1" as unknown as number }), TypeError);
  });

  it("closes a store that it cannot open, and keeps the error that tells why", async () => {
    const memory = memoryStore();
    const opened = await openServer(Board, memory.store);
    opened.server.openClient();
    await opened.close();
    const broken = memoryStore({ checkpoint: memory.saved.checkpoint, entries: [{ format: SAVED_DATA_FORMAT, type: "open", clientId: "client-3" }] });
    await assert.rejects(openServer(Board, broken.store), /out of order/);
    assert.equal(broken.state.closed, true);
    const failing = memoryStore();
    failing.store.load = () => Promise.reject(new Error("disk unavailable"));
    failing.store.close = () => Promise.reject(new Error("cannot close"));
    await assert.rejects(openServer(Board, failing.store), /disk unavailable/);
  });
});

describe("createSyncHandler with persist", () => {
  /** A handler over a server opened from `memory`, reachable through `fetch`. */
  async function host(memory: ReturnType<typeof memoryStore>) {
    const opened = await openServer(Board, memory.store, { compactEvery: 5 });
    const handle = createSyncHandler(Board, opened.server, { persist: opened });
    return { opened, handle };
  }

  it("saves every change, so a restarted server lets writers carry on and replays a lost response", async () => {
    const saved = { entries: [] as unknown[] };
    let current = await host(memoryStore(saved));
    const fetch = (input: RequestInfo | URL, init?: RequestInit) => current.handle(new Request(input, init));
    const writers: SyncClient<Shape>[] = [];
    for (let index = 0; index < 2; index++) {
      writers.push(await connectSync(Board, { transport: createHttpTransport({ url: "http://sync.test/", fetch }), push: false, pollInterval: 0 }));
    }
    const a = writers[0]!, b = writers[1]!;
    for (let index = 0; index < 4; index++) a.doc.state.items.push(`a${index}`);
    b.doc.state.count.value = 7;
    assert.equal(await a.sync(), true);
    assert.equal(await b.sync(), true);

    // A third writer's batch whose response is lost: the server saved it before answering.
    const post = (route: string, body: unknown) =>
      current.handle(syncRequest("http://sync.test/" + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const registered: unknown = await (await post("clients", {})).json();
    assert.ok(typeof registered === "object" && registered !== null && "clientId" in registered && "snapshot" in registered &&
      typeof registered.clientId === "string");
    const lost = createClient(Board, { clientId: registered.clientId, snapshot: decodeSnapshot(Board, registered.snapshot), onBatch() {} });
    lost.state.items.push("lost");
    const batch = lost.checkpoint().pendingBatches[0]!;
    assert.equal((await post("batches", batch)).status, 204);
    const before = current.opened.server.checkpoint();

    // The process stops without closing anything; a new one opens the same storage.
    current = await host(memoryStore(saved));
    assert.deepEqual(current.opened.server.checkpoint(), before);
    assert.equal((await post("batches", batch)).status, 204);
    assert.equal(current.opened.server.snapshot().serverSeq, before.snapshot.serverSeq, "the retry was replayed, not applied again");

    b.doc.state.items.push("b");
    assert.equal(await b.sync(), true);
    assert.equal(await a.sync(), true);
    assert.deepEqual(a.doc.state.items.toArray(), b.doc.state.items.toArray());
    assert.deepEqual(a.doc.state.items.toArray().toSorted(), ["a0", "a1", "a2", "a3", "b", "lost"]);
    for (const writer of writers) writer.close();
  });

  it("saves changes made outside the handler in notify(), and refuses persist with saveCheckpoint", async () => {
    const memory = memoryStore();
    const { opened, handle } = await host(memory);
    const a = opened.server.openClient();
    opened.server.receive(set(a, 1));
    opened.server.closeClient(a);
    assert.equal(memory.saved.entries.length, 0);
    await handle.notify();
    assert.deepEqual(memory.saved.entries.map((entry) => decodeServerLogEntry(Board, entry).type), ["open", "batch", "close"]);
    assert.throws(() => createSyncHandler(Board, opened.server, { persist: opened, saveCheckpoint() {} }), TypeError);
  });

  it("answers 503 after a failed save, like saveCheckpoint", async () => {
    const memory = memoryStore();
    const { handle } = await host(memory);
    memory.state.fail = new Error("disk full");
    const response = await handle(syncRequest("http://sync.test/clients", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
    assert.equal(response.status, 500);
    memory.state.fail = undefined;
    assert.equal((await handle(syncRequest("http://sync.test/commits?since=0"))).status, 503);
  });
});

/** Opens the same storage again and again, as separate processes would one after another. */
type StoreFactory = (t: TestContext) => Promise<() => Promise<ServerStore>>;

/** What every ServerStore must do, run against each implementation. */
function storeContract(name: string, factory: StoreFactory) {
  describe(`${name} server store`, () => {
    it("keeps the checkpoint and the entries after it, in order, until the next compaction", async (t) => {
      const open = await factory(t);
      let store = await open();
      assert.equal(await store.load(), undefined);
      await store.compact({ checkpoint: 1 });
      await store.append([{ entry: 1 }, { entry: 2, text: "😀\n\u2028" }]);
      await store.append([]);
      await store.append([{ entry: 3 }]);
      await store.close();
      store = await open();
      assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }, { entry: 2, text: "😀\n\u2028" }, { entry: 3 }] });
      await store.compact({ checkpoint: 2 });
      assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 2 }, entries: [] });
      await store.append([{ entry: 4 }]);
      await store.close();
      store = await open();
      assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 2 }, entries: [{ entry: 4 }] });
      await store.close();
      await assert.rejects(store.load(), /closed/);
      await assert.rejects(store.append([{ entry: 5 }]), /closed/);
    });

    it("lets one store at a time open the same storage", async (t) => {
      const open = await factory(t);
      const first = await open();
      await assert.rejects(open(), CheckpointLockedError);
      const closing = first.close();
      const second = await open();
      await closing;
      assert.equal(await second.load(), undefined);
      await second.close();
    });

    it("restores a server that writers used through the handler", async (t) => {
      const open = await factory(t);
      const opened = await openServer(Board, await open(), { compactEvery: 3 });
      const handle = createSyncHandler(Board, opened.server, { persist: opened });
      const fetch = (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init));
      const writer = await connectSync(Board, { transport: createHttpTransport({ url: "http://sync.test/", fetch }), push: false, pollInterval: 0 });
      for (let index = 0; index < 8; index++) {
        writer.doc.state.items.push(`item ${index}`);
        assert.equal(await writer.sync(), true);
      }
      writer.doc.state.count.value = 3;
      assert.equal(await writer.sync(), true);
      writer.close();
      const expected = opened.server.checkpoint();
      await opened.close();
      const reopened = await openServer(Board, await open());
      assert.deepEqual(reopened.server.checkpoint(), expected);
      await reopened.close();
    });
  });
}

storeContract("File", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "articollab-server-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return () => openFileServerStore(join(directory, "board"));
});

describe("File server store recovery", () => {
  async function directory(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "articollab-server-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    return join(root, "board");
  }

  it("drains file appends and waits for the lock manager to release the lock", async (t) => {
    const path = await directory(t);
    const releasing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const store = await openFileServerStore(path, {
      locks: {
        request: (name, options, callback) => navigator.locks.request(name, options, async (lock) => {
          await callback(lock);
          releasing.resolve();
          await release.promise;
        }),
      },
    });
    await store.compact({ checkpoint: 1 });
    const appended = store.append([{ entry: 1 }]);
    const closing = store.close();
    try {
      assert.ok(closing instanceof Promise);
      assert.equal(store.close(), closing);
      await assert.rejects(store.load(), /closed/);
      await releasing.promise;
      await appended;
      assert.equal(await readFile(join(path, "log-1.jsonl"), "utf8"), '{"entry":1}\n');
      assert.equal(await Promise.race([closing, Promise.resolve("pending")]), "pending");
    } finally {
      release.resolve();
      await closing;
    }
    const reopened = await openFileServerStore(path);
    assert.deepEqual(await reopened.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await reopened.close();
  });

  it("reports failure to release a file store lock", async (t) => {
    const path = await directory(t);
    const failure = new Error("lock manager failed");
    const store = await openFileServerStore(path, {
      locks: {
        request: (name, options, callback) => navigator.locks.request(name, options, async (lock) => {
          await callback(lock);
          throw failure;
        }),
      },
    });
    const closing = store.close();
    assert.ok(closing instanceof Promise);
    await assert.rejects(closing, (error) => error === failure);
    const reopened = await openFileServerStore(path);
    await reopened.close();
  });

  it("drops a line cut short by a crash, and appends after the complete ones", async (t) => {
    const path = await directory(t);
    let store = await openFileServerStore(path);
    await store.compact({ checkpoint: 1 });
    await store.append([{ entry: 1 }]);
    await store.close();
    await appendFile(join(path, "log-1.jsonl"), '{"entry":');
    store = await openFileServerStore(path);
    assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await store.append([{ entry: 2 }]);
    await store.close();
    assert.equal(await readFile(join(path, "log-1.jsonl"), "utf8"), '{"entry":1}\n{"entry":2}\n');
  });

  it("recovers a full server when a server write's log line is cut short", async (t) => {
    const path = await directory(t);
    const options = { maxClients: 1 };
    const opened = await openServer(Board, await openFileServerStore(path), options);
    const writer = opened.server.openClient();
    opened.server.write((state) => { state.items.push("saved"); });
    await opened.flush();
    const saved = opened.server.checkpoint();
    opened.server.write((state) => { state.items.push("interrupted"); });
    await opened.close();

    const log = join(path, "log-1.jsonl");
    const text = await readFile(log, "utf8");
    await writeFile(log, text.slice(0, -2));
    const store = await openFileServerStore(path);
    t.after(() => store.close());
    const recovered = await openServer(Board, store, options);
    assert.deepEqual(recovered.server.checkpoint(), saved);
    assert.equal(recovered.server.listClients()[0]?.clientId, writer);
    recovered.server.write((state) => { state.items.push("after recovery"); });
    await recovered.close();
  });

  it("drops a line cut short even when appending without a load first", async (t) => {
    const path = await directory(t);
    let store = await openFileServerStore(path);
    await store.compact({ checkpoint: 1 });
    await store.append([{ entry: 1 }]);
    await store.close();
    await appendFile(join(path, "log-1.jsonl"), '{"entry":');
    store = await openFileServerStore(path);
    await store.append([{ entry: 2 }]);
    assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }, { entry: 2 }] });
    await store.close();
  });

  it("recovers from a compaction interrupted at any step", async (t) => {
    const path = await directory(t);
    let store = await openFileServerStore(path);
    await store.compact({ checkpoint: 1 });
    await store.append([{ entry: 1 }]);
    await store.close();
    // Interrupted while writing the next checkpoint: only a temporary file exists.
    await writeFile(join(path, ".checkpoint-2.json.crash.tmp"), '{"checkp');
    store = await openFileServerStore(path);
    assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await store.close();
    // Interrupted after the rename: the new checkpoint has no log yet, and the old files remain.
    await writeFile(join(path, "checkpoint-2.json"), '{"checkpoint":2}');
    store = await openFileServerStore(path);
    assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 2 }, entries: [] });
    await store.append([{ entry: 2 }]);
    await store.close();
    assert.deepEqual((await readdir(path)).toSorted(), ["checkpoint-2.json", "log-2.jsonl"]);
  });

  it("refuses a store without a checkpoint and a log line that is not JSON", async (t) => {
    const path = await directory(t);
    let store = await openFileServerStore(path);
    await assert.rejects(store.append([{ entry: 1 }]), /no checkpoint yet/);
    await store.compact({ checkpoint: 1 });
    await store.close();
    await writeFile(join(path, "log-1.jsonl"), "{}\nnot json\n");
    store = await openFileServerStore(path);
    await assert.rejects(store.load(), /Log line 2 is not valid JSON/);
    await store.close();
    await assert.rejects(openFileServerStore(""), TypeError);
  });
});

storeContract("Postgres", async (t) => {
  const database = new PGlite();
  t.after(() => database.close());
  return () => openPostgresServerStore({ client: database, document: "board" });
});

storeContract("Postgres pool", async (t) => {
  const database = new PGlite();
  t.after(() => database.close());
  return () => openPostgresServerStore({ pool: database, document: "board" });
});

// The same contract through node-postgres, against a real server when one is configured.
if (process.env.ARTICOLLAB_POSTGRES_URL !== undefined) {
  storeContract("node-postgres", async (t) => {
    const client = new pg.Client({ connectionString: process.env.ARTICOLLAB_POSTGRES_URL });
    await client.connect();
    const table = `contract_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
    t.after(async () => {
      await client.query(`DROP TABLE IF EXISTS ${table}_checkpoints, ${table}_entries`);
      await client.end();
    });
    return () => openPostgresServerStore({ client, document: "board", table });
  });
}

describe("Postgres server store leases", () => {
  /** Ends a store's lease now, as if its host had stopped renewing it. */
  const expire = (database: PGlite, document: string) =>
    database.query("UPDATE articollab_leases SET expires_at = now() - interval '1 second' WHERE document = $1", [document]);

  it("lets a new store take over an expired lease, and fences the old one's writes", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const other = { query: database.query.bind(database) }; // Another host's pool on the same database.
    const first = await openPostgresServerStore({ pool: database, document: "board" });
    await first.compact({ checkpoint: 1 });
    await first.append([{ entry: 1 }]);
    await assert.rejects(openPostgresServerStore({ pool: other, document: "board" }), CheckpointLockedError);
    await expire(database, "board");
    const second = await openPostgresServerStore({ pool: other, document: "board" });
    await assert.rejects(first.append([{ entry: 2 }]), /lease was taken over/);
    await assert.rejects(first.compact({ checkpoint: 2 }), CheckpointLockedError);
    assert.deepEqual(await second.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] }, "the old holder wrote nothing");
    await second.append([{ entry: 3 }]);
    const { rows } = await database.query<{ epoch: string; owner: string | null }>("SELECT epoch::text AS epoch, owner FROM articollab_leases");
    assert.equal(rows[0]?.epoch, "2");
    // Closing the old store leaves the new holder's lease alone.
    await first.close();
    await second.append([{ entry: 4 }]);
    await second.close();
    const released = await database.query<{ owner: string | null }>("SELECT owner FROM articollab_leases");
    assert.equal(released.rows[0]?.owner, null);
  });

  it("can reopen on the same pool after a failed release and lease expiry", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const failure = new Error("connection lost during release");
    let failRelease = true;
    const pool: PostgresClient = {
      async query(text, values) {
        if (failRelease && text.startsWith("UPDATE articollab_leases SET owner = NULL")) throw failure;
        return database.query(text, values);
      },
    };
    const open = () => openPostgresServerStore({ pool, document: "board", address: "http://host-a:3000" });
    const store = await open();
    await store.compact({ checkpoint: 1 });
    await store.append([{ entry: 1 }]);
    const closing = store.close();
    await assert.rejects(async () => closing, (error: unknown) => error === failure);
    assert.equal(store.close(), closing);
    await assert.rejects(open, CheckpointLockedError);
    await expire(database, "board");
    failRelease = false;
    const reopened = await open();
    try {
      assert.deepEqual(await reopened.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
      await reopened.append([{ entry: 2 }]);
      assert.deepEqual(await reopened.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }, { entry: 2 }] });
    } finally {
      await reopened.close();
    }
  });

  it("renews its lease while open, and releases it on close", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const other = { query: database.query.bind(database) };
    const store = await openPostgresServerStore({ pool: database, document: "board", leaseTtl: 90 });
    await store.compact({ checkpoint: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await assert.rejects(openPostgresServerStore({ pool: other, document: "board" }), CheckpointLockedError, "still renewed");
    await store.append([{ entry: 1 }]);
    await store.close();
    const next = await openPostgresServerStore({ pool: other, document: "board" });
    assert.deepEqual(await next.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await next.close();
  });

  it("reports the address of the host that holds a document, and none once it is released or expired", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const other = { query: database.query.bind(database) };
    const first = await openPostgresServerStore({ pool: database, document: "board", address: "http://host-a:3000" });
    const refused = await openPostgresServerStore({ pool: other, document: "board", address: "http://host-b:3000" })
      .then(() => assert.fail("opened twice"), (error: unknown) => error);
    assert.ok(refused instanceof CheckpointLockedError);
    assert.equal(refused.holder, "http://host-a:3000");
    // A holder that recorded no address is reported as unknown.
    const anonymous = await openPostgresServerStore({ pool: database, document: "notes" });
    const unknown = await openPostgresServerStore({ pool: other, document: "notes", address: "http://host-b:3000" })
      .then(() => assert.fail("opened twice"), (error: unknown) => error);
    assert.ok(unknown instanceof CheckpointLockedError);
    assert.equal(unknown.holder, undefined);
    await anonymous.close();
    await first.close();
    const { rows } = await database.query<{ address: string | null }>("SELECT address FROM articollab_leases WHERE document = 'board'");
    assert.equal(rows[0]?.address, null, "released with its lease");
    const second = await openPostgresServerStore({ pool: other, document: "board", address: "http://host-b:3000" });
    await expire(database, "board");
    const late = await openPostgresServerStore({ pool: database, document: "board", address: "http://host-a:3000" });
    assert.ok(late, "an expired lease is taken over, whatever address it had");
    await late.close();
    await second.close();
  });

  it("adds the address column to a lease table made before it", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    await database.query(`CREATE TABLE articollab_leases (document text PRIMARY KEY, epoch bigint NOT NULL,
      owner text, expires_at timestamptz NOT NULL)`);
    // An older host's lease, which records no address.
    await database.query("INSERT INTO articollab_leases VALUES ('board', 1, 'older-host', now() + interval '1 hour')");
    const refused = await openPostgresServerStore({ pool: database, document: "board", address: "http://host-b:3000" })
      .then(() => assert.fail("opened twice"), (error: unknown) => error);
    assert.ok(refused instanceof CheckpointLockedError);
    assert.equal(refused.holder, undefined);
    const again = await openPostgresServerStore({ pool: database, document: "other", address: "http://host-b:3000" });
    await again.close();
  });

  it("does not lock the lease table to open a document once the address column is there", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    await (await openPostgresServerStore({ pool: database, document: "board" })).close();
    // A pool that runs the schema bootstrap in a transaction, to see which locks it takes before they are released.
    const modes: string[] = [];
    const watching: PostgresClient = {
      async query(sql, params) {
        if (!sql.includes("DO $articollab$")) return database.query(sql, params);
        await database.query("BEGIN");
        try {
          const result = await database.query(sql, params);
          const { rows } = await database.query<{ mode: string }>(
            "SELECT mode FROM pg_locks WHERE relation = 'articollab_leases'::regclass AND pid = pg_backend_pid()");
          modes.push(...rows.map((row) => row.mode));
          return result;
        } finally { await database.query("COMMIT"); }
      },
    };
    const store = await openPostgresServerStore({ pool: watching, document: "notes", address: "http://host-a:3000" });
    await store.close();
    assert.ok(!modes.includes("AccessExclusiveLock"), `the bootstrap took ${modes.join(", ")}`);
  });

  it("keeps documents apart, and checks its options", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await openPostgresServerStore({ pool: database, document: "a" });
    const b = await openPostgresServerStore({ pool: database, document: "b" });
    await a.compact({ checkpoint: "a" });
    await b.compact({ checkpoint: "b" });
    assert.deepEqual(await a.load(), { checkpoint: { checkpoint: "a" }, entries: [] });
    await Promise.all([a.close(), b.close()]);
    await assert.rejects(openPostgresServerStore({ client: database, pool: database, document: "a" }), /client or pool, not both/);
    await assert.rejects(openPostgresServerStore({ client: database, document: "a", leaseTtl: 10 }), /leaseTtl needs a pool/);
    await assert.rejects(openPostgresServerStore({ pool: database, document: "a", leaseTtl: 0 }), RangeError);
    await assert.rejects(openPostgresServerStore({ client: database, document: "a", address: "http://a" }), /address needs a pool/);
    await assert.rejects(openPostgresServerStore({ pool: database, document: "a", address: "" }), /address must be a nonempty string/);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong option on purpose.
    await assert.rejects(openPostgresServerStore({ pool: {} as PostgresClient, document: "a" }), /pool must have a query\(\) method/);
  });
});

describe("Postgres server store details", () => {
  it("opens existing checkpoint and entry tables in both modes", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    await database.query("CREATE TABLE articollab_checkpoints (document text PRIMARY KEY, checkpoint json NOT NULL)");
    await database.query("CREATE TABLE articollab_entries (document text NOT NULL, position bigint NOT NULL, " +
      "entry json NOT NULL, PRIMARY KEY (document, position))");
    await database.query("INSERT INTO articollab_checkpoints VALUES ('board', '{\"count\":1}')");
    await database.query("INSERT INTO articollab_entries VALUES ('board', 0, '{\"count\":2}')");

    const expected = { checkpoint: { count: 1 }, entries: [{ count: 2 }] };
    const locked = await openPostgresServerStore({ client: database, document: "board" });
    assert.deepEqual(await locked.load(), expected);
    await locked.close();
    assert.deepEqual((await database.query("SELECT to_regclass('articollab_leases') AS name")).rows, [{ name: null }]);

    const leased = await openPostgresServerStore({ pool: database, document: "board" });
    try { assert.deepEqual(await leased.load(), expected); }
    finally { await leased.close(); }
  });

  it("rolls back the first table when creating the second fails, and permits reopening", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    // The enum reserves the name PostgreSQL needs for the second table's row type.
    await database.query("CREATE TYPE articollab_entries AS ENUM ('other')");
    const open = () => openPostgresServerStore({ pool: database, document: "board" });
    await assert.rejects(open(), { code: "42710" });
    const { rows } = await database.query("SELECT to_regclass('articollab_checkpoints') AS name");
    assert.deepEqual(rows, [{ name: null }]);

    await database.query("DROP TYPE articollab_entries");
    const store = await open();
    try {
      await store.compact({ count: 1 });
      assert.deepEqual(await store.load(), { checkpoint: { count: 1 }, entries: [] });
    } finally { await store.close(); }
  });

  it("keeps documents and table prefixes apart, and checks its options", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const a = await openPostgresServerStore({ client: database, document: "a" });
    const b = await openPostgresServerStore({ client: database, document: "b" });
    const other = await openPostgresServerStore({ client: database, document: "a", table: "other_app" });
    await a.compact({ checkpoint: "a" });
    await a.append([{ entry: "a" }]);
    await b.compact({ checkpoint: "b" });
    assert.deepEqual(await a.load(), { checkpoint: { checkpoint: "a" }, entries: [{ entry: "a" }] });
    assert.deepEqual(await b.load(), { checkpoint: { checkpoint: "b" }, entries: [] });
    assert.equal(await other.load(), undefined);
    await assert.rejects(other.append([{ entry: 1 }]), /no checkpoint yet/);
    // json keeps values exactly as written, including key order.
    await b.append([{ z: 1, a: [1.5, -2, "\u0000"] }]);
    assert.equal(JSON.stringify((await b.load())?.entries), '[{"z":1,"a":[1.5,-2,"\\u0000"]}]');
    await Promise.all([a.close(), b.close(), other.close()]);
    await assert.rejects(openPostgresServerStore({ client: database, document: "" }), TypeError);
    await assert.rejects(openPostgresServerStore({ client: database, document: "a", table: "Bad-Name" }), TypeError);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A wrong type on purpose.
    await assert.rejects(openPostgresServerStore({ client: {} as PostgresClient, document: "a" }), TypeError);
  });

  it("rolls a failed compaction back", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    let failDelete = false;
    const client: PostgresClient = {
      query: (text, values) => failDelete && text.startsWith("DELETE") ? Promise.reject(new Error("connection lost")) : database.query(text, values),
    };
    const store = await openPostgresServerStore({ client, document: "board" });
    await store.compact({ checkpoint: 1 });
    await store.append([{ entry: 1 }]);
    // The checkpoint is written, then deleting the entries fails: the transaction rolls both back.
    failDelete = true;
    await assert.rejects(store.compact({ checkpoint: 2 }), /connection lost/);
    failDelete = false;
    assert.deepEqual(await store.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await store.close();
  });

  it("waits for queued Postgres writes and for the unlock response", async (t) => {
    const database = new PGlite();
    const writing = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const unlocking = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    t.after(async () => {
      write.resolve();
      unlock.resolve();
      await database.close();
    });
    const calls: string[] = [];
    const client: PostgresClient = {
      async query(text, values) {
        if (text.startsWith("INSERT INTO articollab_entries")) {
          calls.push("append");
          writing.resolve();
          await write.promise;
        }
        if (text.startsWith("SELECT pg_advisory_unlock")) {
          calls.push("unlock");
          unlocking.resolve();
          await unlock.promise;
        }
        return database.query(text, values);
      },
    };
    const store = await openPostgresServerStore({ client, document: "board" });
    await store.compact({ checkpoint: 1 });
    const appended = store.append([{ entry: 1 }]);
    const closing = store.close();
    try {
      assert.ok(closing instanceof Promise);
      assert.equal(store.close(), closing);
      await assert.rejects(store.compact({ checkpoint: 2 }), /closed/);
      await writing.promise;
      assert.deepEqual(calls, ["append"]);
      write.resolve();
      await appended;
      await unlocking.promise;
      assert.equal(await Promise.race([closing, Promise.resolve("pending")]), "pending");
    } finally {
      write.resolve();
      unlock.resolve();
      await closing;
    }
    assert.deepEqual(calls, ["append", "unlock"]);
    const reopened = await openPostgresServerStore({ client, document: "board" });
    assert.deepEqual(await reopened.load(), { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] });
    await reopened.close();
  });

  for (const failure of [new Error("connection lost"), false] as const) {
    it(`rejects close and keeps the Postgres session guarded when unlock ${failure === false ? "returns false" : "throws"}`, async (t) => {
      const database = new PGlite();
      t.after(() => database.close());
      let unlocks = 0;
      const client: PostgresClient = {
        async query(text, values) {
          if (!text.startsWith("SELECT pg_advisory_unlock")) return database.query(text, values);
          unlocks++;
          if (failure !== false) throw failure;
          return { rows: [{ unlocked: false }] };
        },
      };
      const store = await openPostgresServerStore({ client, document: "board" });
      const closing = store.close();
      assert.ok(closing instanceof Promise);
      assert.equal(store.close(), closing);
      await assert.rejects(closing, failure === false ? /did not release/ : (error: unknown) => error === failure);
      await assert.rejects(openPostgresServerStore({ client, document: "board" }), CheckpointLockedError);
      assert.equal(unlocks, 1);
    });
  }

  // Tests involving multiple connections use a real server when ARTICOLLAB_POSTGRES_URL is set.
  const url = process.env.ARTICOLLAB_POSTGRES_URL;
  it("reports a lease release timeout and restores the saved document after expiry",
    { skip: url === undefined && "ARTICOLLAB_POSTGRES_URL is not set", timeout: 15_000 }, async (t) => {
      const table = "shutdown_" + crypto.randomUUID().replaceAll("-", "");
      const document = "board";
      const pool = new pg.Pool({
        connectionString: url, max: 1, connectionTimeoutMillis: 3_000, statement_timeout: 1_000, query_timeout: 4_000,
      });
      const recovery = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3_000, query_timeout: 4_000 });
      let original: PersistedServer<Shape> | undefined;
      let restored: PersistedServer<Shape> | undefined;
      const onError = t.mock.fn<(error: unknown, id: string) => void>();
      const host = createSyncHost(Board, {
        async open(id) {
          original = await openServer(Board, await openPostgresServerStore({ pool, table, document: id, leaseTtl: 60_000 }));
          return original;
        },
        onError,
      });
      t.after(async () => {
        try {
          await host.close();
          await restored?.close();
          await recovery.query(`DROP TABLE IF EXISTS ${table}_leases, ${table}_entries, ${table}_checkpoints`);
        } finally { await Promise.all([pool.end(), recovery.end()]); }
      });
      const checkpoint = await host.use(document, (server) => {
        server.receive(set(server.openClient(), 1, 7));
        return server.checkpoint();
      });
      assert.ok(original);

      const blocker = await recovery.connect();
      try {
        await blocker.query("BEGIN");
        // Hold the lease row so the shutdown UPDATE hits PostgreSQL's statement timeout.
        await blocker.query(`SELECT 1 FROM ${table}_leases WHERE document = $1 FOR UPDATE`, [document]);
        await host.close();
        assert.equal(onError.mock.callCount(), 1);
        const [cause, id] = onError.mock.calls[0]!.arguments;
        assert.equal(id, document);
        assert.ok(cause instanceof Error && "code" in cause);
        assert.equal(cause.code, "57014");
        assert.match(cause.message, /statement timeout/);
        await assert.rejects(original.close(), (error: unknown) => error === cause);
      } finally {
        try { await blocker.query("ROLLBACK"); }
        finally { blocker.release(); }
      }

      const reopen = () => openPostgresServerStore({ pool: recovery, table, document });
      await assert.rejects(reopen, CheckpointLockedError);
      await recovery.query(`UPDATE ${table}_leases SET expires_at = now() - interval '1 second' WHERE document = $1`, [document]);
      restored = await openServer(Board, await reopen());
      assert.deepEqual(restored.server.checkpoint(), checkpoint);
    });

  it("loads a consistent checkpoint and log across a pool lease takeover",
    { skip: url === undefined && "ARTICOLLAB_POSTGRES_URL is not set", timeout: 15_000 }, async (t) => {
      const table = `read_${process.pid}_${Date.now()}`;
      const first = new pg.Pool({ connectionString: url });
      const second = new pg.Pool({ connectionString: url });
      let original: ServerStore | undefined;
      let replacement: ServerStore | undefined;
      t.after(async () => {
        try {
          await original?.close();
          await replacement?.close();
          await first.query(`DROP TABLE IF EXISTS ${table}_leases, ${table}_entries, ${table}_checkpoints`);
        } finally {
          await Promise.all([first.end(), second.end()]);
        }
      });
      const document = "board";
      const entries = Array.from({ length: 12 }, (_, index) => ({ index }));
      const readingPool: PostgresClient = {
        async query(text, values) {
          const result = await first.query(text, values);
          // Hand over once the first read has taken its snapshot, before load sees its rows.
          if (replacement === undefined && text.includes(`FROM ${table}_checkpoints`)) {
            await second.query(`UPDATE ${table}_leases SET expires_at = now() - interval '1 second' WHERE document = $1`, [document]);
            replacement = await openPostgresServerStore({ pool: second, table, document });
            await replacement.compact({ checkpoint: "new" });
            await replacement.append([{ index: 12 }]);
          }
          return result;
        },
      };
      original = await openPostgresServerStore({ pool: readingPool, table, document });
      await original.compact({ checkpoint: "old" });
      await original.append(entries);
      assert.deepEqual(await original.load(), { checkpoint: { checkpoint: "old" }, entries });
      assert.ok(replacement);
      assert.deepEqual(await replacement.load(), { checkpoint: { checkpoint: "new" }, entries: [{ index: 12 }] });
    });

  // What test/tla/Lease.tla assumes of Postgres: a write and a takeover have an order, and the later one sees the earlier one.
  for (const kind of ["append", "compact"] as const) for (const order of ["write", "takeover"] as const) {
    it(`${order === "write" ? "shows a new holder a write it had to wait for" : "refuses a write that waited for a takeover"}: ${kind}`,
      { skip: url === undefined && "ARTICOLLAB_POSTGRES_URL is not set", timeout: 15_000 }, async (t) => {
        const table = "order_" + crypto.randomUUID().replaceAll("-", "");
        const admin = new pg.Pool({ connectionString: url });
        const [writing, taking] = [new pg.Client({ connectionString: url }), new pg.Client({ connectionString: url })];
        await Promise.all([writing.connect(), taking.connect()]);
        const committing = { write: Promise.withResolvers<void>(), takeover: Promise.withResolvers<void>() };
        t.after(async () => {
          committing.write.resolve();
          committing.takeover.resolve();
          await Promise.all([writing.end(), taking.end()]);
          await admin.query(`DROP TABLE IF EXISTS ${table}_leases, ${table}_entries, ${table}_checkpoints`);
          await admin.end();
        });
        /** Whether the connection's query waits for another one, rather than being done. */
        const waits = async (pid: number, query: Promise<unknown>) => {
          let done = false;
          query.then(() => { done = true; }, () => { done = true; });
          for (;;) {
            const { rows } = await admin.query<{ blocked: boolean }>("SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [pid]);
            if (rows[0]!.blocked || done) return !done;
          }
        };
        const pidOf = async (client: pg.Client) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        const [writingPid, takingPid] = [await pidOf(writing), await pidOf(taking)];

        // The first host's write runs in a transaction that is open since before its lease expired.
        const written = Promise.withResolvers<void>(), taken = Promise.withResolvers<void>();
        let held = false;
        const first = await openPostgresServerStore({ table, document: "board", pool: {
          async query(text, values) {
            const result = await writing.query(text, values);
            if (held) {
              written.resolve();
              await committing.write.promise;
              await writing.query("COMMIT");
            }
            return result;
          },
        } });
        await first.compact({ checkpoint: 1 });
        await first.append([{ entry: 1 }]);
        await admin.query(`UPDATE ${table}_leases SET expires_at = clock_timestamp() + interval '300 milliseconds'`);
        await writing.query("BEGIN");
        held = true;
        const write = () => (kind === "append" ? first.append([{ entry: 2 }]) : first.compact({ checkpoint: 2 }));
        const expired = async () => { await admin.query(`SELECT pg_sleep_until(max(expires_at) + interval '10 milliseconds') FROM ${table}_leases`); };
        const open = () => openPostgresServerStore({ table, document: "board", pool: {
          async query(text, values) {
            if (!text.startsWith(`INSERT INTO ${table}_leases`)) return taking.query(text, values);
            await taking.query("BEGIN");
            const result = await taking.query(text, values);
            taken.resolve();
            await committing.takeover.promise;
            await taking.query("COMMIT");
            return result;
          },
        } });

        const before = { checkpoint: { checkpoint: 1 }, entries: [{ entry: 1 }] };
        if (order === "write") {
          committing.takeover.resolve();
          const writes = write();
          await written.promise;
          await expired();
          const opening = open();
          assert.ok(await waits(takingPid, opening), "the takeover waits for the write");
          committing.write.resolve();
          await writes;
          const second = await opening;
          assert.deepEqual(await second.load(), kind === "append"
            ? { ...before, entries: [{ entry: 1 }, { entry: 2 }] } : { checkpoint: { checkpoint: 2 }, entries: [] });
          await second.close();
        } else {
          committing.write.resolve();
          await expired();
          const opening = open();
          await taken.promise;
          const writes = write();
          assert.ok(await waits(writingPid, writes), "the write waits for the takeover");
          committing.takeover.resolve();
          await assert.rejects(writes, CheckpointLockedError);
          const second = await opening;
          assert.deepEqual(await second.load(), before);
          await second.close();
        }
        held = false;
        await first.close();
      });
  }

  it("bootstraps a fresh table prefix across two pools and keeps documents apart",
    { skip: url === undefined && "ARTICOLLAB_POSTGRES_URL is not set", timeout: 15_000 }, async (t) => {
      const table = "bootstrap_" + crypto.randomUUID().replaceAll("-", "");
      const first = new pg.Pool({ connectionString: url, max: 1 });
      const second = new pg.Pool({ connectionString: url, max: 1 });
      const stores: ServerStore[] = [];
      t.after(async () => {
        try {
          await Promise.all(stores.map(async (store) => store.close()));
          await first.query(`DROP TABLE IF EXISTS ${table}_leases, ${table}_entries, ${table}_checkpoints`);
        } finally { await Promise.all([first.end(), second.end()]); }
      });
      await Promise.all([first.query("SELECT 1"), second.query("SELECT 1")]);
      async function open(pool: pg.Pool, document: string) {
        const store = await openPostgresServerStore({ pool, table, document });
        stores.push(store);
        return store;
      }
      const results = await Promise.allSettled([open(first, "a"), open(second, "b")]);
      const [left, right] = results;
      if (left.status === "rejected") throw left.reason;
      if (right.status === "rejected") throw right.reason;
      const [a, b] = [left.value, right.value];
      await Promise.all([a.compact({ board: "a" }), b.compact({ board: "b" })]);
      await Promise.all([a.append(["a-edit"]), b.append(["b-edit"])]);
      assert.deepEqual(await b.load(), { checkpoint: { board: "b" }, entries: ["b-edit"] });
      await assert.rejects(open(second, "a"), CheckpointLockedError);
      await a.close();
      const reopened = await open(second, "a");
      assert.deepEqual(await reopened.load(), { checkpoint: { board: "a" }, entries: ["a-edit"] });
    });

  it("locks a document across connections", { skip: url === undefined && "ARTICOLLAB_POSTGRES_URL is not set" }, async (t) => {
    const connect = async () => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      t.after(() => client.end());
      return client;
    };
    const document = `lock-${process.pid}-${Date.now()}`;
    const [first, second] = [await connect(), await connect()];
    const store = await openPostgresServerStore({ client: first, document });
    await assert.rejects(openPostgresServerStore({ client: second, document }), CheckpointLockedError);
    await store.close();
    const reopened = await openPostgresServerStore({ client: second, document });
    assert.equal(await reopened.load(), undefined);
    await reopened.close();
    await first.query("DROP TABLE IF EXISTS articollab_checkpoints, articollab_entries");
  });
});

describe("Server store example", () => {
  it("restarts a server from its directory without losing a writer's edits", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "articollab-server-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    assert.deepEqual(await runServerStoreDemo(join(root, "board")), {
      items: ["Plan", "Build", "Ship"], serverSeq: 3, files: ["checkpoint-2.json", "lock", "log-2.jsonl"],
    });
  });
});
