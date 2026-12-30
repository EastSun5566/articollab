import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientBatch, decodeClientCheckpoint, decodeServerCheckpoint, defineDocument,
  list, map, SchemaVersionError, type DocumentSchema, type SchemaShape,
} from "@articollab/core";

const shape = { items: list<string>(), tasks: map<{ title: string; due?: string }>() };
const V1 = defineDocument(shape, { version: 1 });
const V2 = defineDocument(shape, { version: 2 });
const Unversioned = defineDocument(shape);
type Shape = typeof shape;

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
/** The error `run` throws. */
function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  return assert.fail("Expected an error");
}

/** A writer on `schema` whose batches wait in an outbox, on `server`. */
function writer<S extends SchemaShape>(schema: DocumentSchema<S>, server: ReturnType<typeof createServer<S>>) {
  const outbox: Parameters<typeof server.receive>[0][] = [];
  const doc = createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  return { doc, outbox };
}

describe("schema versions", () => {
  it("takes a positive integer version, or none", () => {
    assert.equal(V2.version, 2);
    assert.equal(Unversioned.version, undefined);
    for (const version of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => defineDocument(shape, { version }), TypeError, String(version));
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Checks the runtime guard against untyped callers.
    assert.throws(() => defineDocument(shape, { version: "2" as unknown as number }), TypeError);
  });

  it("marks each batch with the version, and only when the schema has one", () => {
    const server = createServer(V2);
    const a = writer(V2, server);
    a.doc.state.items.push("one");
    assert.equal(a.outbox[0]!.version, 2);
    assert.equal(server.receive(a.outbox[0]!).commit.operations.length, 1);
    const plain = writer(Unversioned, createServer(Unversioned));
    plain.doc.state.items.push("one");
    assert.equal(Object.hasOwn(plain.outbox[0]!, "version"), false, "the wire is unchanged without a version");
  });

  it("refuses a batch made under another version, changing nothing, but lets it be cancelled", () => {
    const server = createServer(V2);
    const old = writer(V1, server);
    old.doc.state.tasks.set("t1", { title: "Write" }); // Old code drops the field the new schema added.
    const before = json(server.checkpoint());
    const error = thrown(() => server.receive(old.outbox[0]!));
    assert.ok(error instanceof SchemaVersionError);
    assert.ok(error instanceof TypeError);
    assert.deepEqual([error.expected, error.received], [2, 1]);
    assert.match(error.message, /schema version 1, but the server's is 2/);
    assert.deepEqual(json(server.checkpoint()), before, "state, sequences and sessions are unchanged");
    // Trusted code can still cancel it: a rejected batch is never applied.
    const { commit } = server.reject(old.outbox[0]!);
    assert.deepEqual(commit.operations, []);
    old.doc.receive(commit);
    assert.equal(old.doc.state.tasks.get("t1"), undefined);

    for (const [server2, schema] of [[createServer(V1), Unversioned], [createServer(Unversioned), V1]] as const) {
      const other = writer<Shape>(schema, server2);
      other.doc.state.items.push("x");
      assert.throws(() => server2.receive(other.outbox[0]!), SchemaVersionError, "a version and none differ");
    }
  });

  it("keeps the version through checkpoints, so edits saved by old code are refused after a deploy", () => {
    const server = createServer(V1);
    const old = writer(V1, server);
    old.doc.state.items.push("offline");
    const saved = json(old.doc.checkpoint());
    // The app reloads with the new schema and restores what it saved; the server is deployed too.
    const checkpoint = decodeClientCheckpoint(V2, saved);
    const restored = createClient(V2, { clientId: checkpoint.clientId, checkpoint, onBatch() {} });
    const pending = restored.checkpoint().pendingBatches[0]!;
    assert.equal(pending.version, 1);
    const deployed = createServer(V2, { checkpoint: decodeServerCheckpoint(V2, json(server.checkpoint())) });
    assert.throws(() => deployed.receive(pending), SchemaVersionError);
    // New edits from the restored writer carry the new version.
    restored.state.items.push("new");
    assert.equal(restored.checkpoint().pendingBatches[1]!.version, 2);
  });

  it("decodes a batch's version, refusing one that is not a positive integer", () => {
    const batch = { clientId: "client-1", seq: 1, baseSeq: 0, operations: [{ type: "map/delete", path: "tasks", key: "t1" }] };
    assert.equal(decodeClientBatch(V2, { ...batch, version: 2 }).version, 2);
    assert.equal(Object.hasOwn(decodeClientBatch(V2, batch), "version"), false);
    for (const version of [0, 1.5, "2", null]) {
      assert.throws(() => decodeClientBatch(V2, { ...batch, version }), /version/i, String(version));
    }
  });
});
