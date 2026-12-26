import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, createServer } from "@articollab/core";
import { startOrRecover, syncStopped } from "../src/checkpoint-recovery.ts";
import { Review } from "../src/schema.ts";

test("offers draft recovery when sync stops and keeps ordinary offline edits available", () => {
  for (const status of ["failed", "gap", "closed"] as const) assert.equal(syncStopped(status), true, status);
  for (const status of ["idle", "syncing", "retrying"] as const) assert.equal(syncStopped(status), false, status);
});

function checkpoint() {
  const server = createServer(Review);
  const client = createClient(Review, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch: () => {} });
  client.state.body.insert(0, "Offline draft 😀");
  return client.checkpoint();
}

function fixture(saved: unknown) {
  const calls: string[] = [];
  return {
    calls,
    store: {
      async load() { calls.push("load"); return saved; },
      async clear() { calls.push("clear"); },
      close() { calls.push("close"); },
    },
    async start() { calls.push("start"); },
  };
}

test("empty and compatible stores start without clearing saved work", async () => {
  for (const saved of [undefined, checkpoint()]) {
    const { store, calls, start } = fixture(saved);
    assert.equal(await startOrRecover(Review, store, start), undefined);
    assert.deepEqual(calls, ["load", "start"]);
  }
});

test("incompatible checkpoints keep the original data and hold the writer until confirmed", async () => {
  const saved = checkpoint();
  const otherVersion = {
    ...saved,
    pendingBatches: saved.pendingBatches.map((batch) => ({ ...batch, version: (Review.version ?? 0) + 1 })),
  };
  for (const [data, reason] of [
    [{ ...saved, extraField: "keep this in the export" }, /cannot read/],
    [otherVersion, /different version/],
  ] as const) {
    const { store, calls, start } = fixture(data);
    const recovery = await startOrRecover(Review, store, start);
    assert.ok(recovery);
    assert.equal(recovery.saved, data);
    assert.match(recovery.reason, reason);
    assert.deepEqual(calls, ["load"]);
    assert.equal(recovery.discard(() => false), undefined);
    assert.deepEqual(calls, ["load"]);

    const cleared = Promise.withResolvers<void>();
    const clear = store.clear;
    store.clear = async () => { await clear(); await cleared.promise; };
    const pending = recovery.discard(() => true);
    assert.ok(pending);
    assert.equal(recovery.discard(() => assert.fail("already discarding")), undefined);
    assert.deepEqual(calls, ["load", "clear"]);
    cleared.resolve();
    await pending;
    assert.deepEqual(calls, ["load", "clear", "start"]);
  }
});

test("a failed read releases the store without clearing or starting", async () => {
  const failure = new Error("read failed");
  const { store, calls, start } = fixture(undefined);
  await assert.rejects(startOrRecover(Review, {
    ...store,
    async load() { throw failure; },
  }, start), { message: "The browser could not read the saved checkpoint.", cause: failure });
  assert.deepEqual(calls, ["close"]);
});

test("a failed clear keeps recovery available and does not start syncing", async () => {
  const saved = { oldFormat: true };
  const failure = new Error("clear failed");
  const { store, calls, start } = fixture(saved);
  const clear = store.clear;
  store.clear = async () => { calls.push("clear failed"); throw failure; };
  const recovery = await startOrRecover(Review, store, start);
  assert.ok(recovery);
  const first = recovery.discard(() => true);
  assert.ok(first);
  await assert.rejects(first, { cause: failure });
  assert.equal(recovery.saved, saved);
  assert.deepEqual(calls, ["load", "clear failed"]);

  store.clear = clear;
  await recovery.discard(() => true);
  assert.deepEqual(calls, ["load", "clear failed", "clear", "start"]);
});
