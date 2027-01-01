import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ListState } from "../packages/core/dist/list.js";
import { TextState } from "../packages/core/dist/text.js";

import {
  SAVED_DATA_FORMAT,
  createClient,
  createServer,
  decodeClientBatch,
  decodeClientCheckpoint,
  decodeServerCheckpoint,
  decodeServerCommit,
  decodeSnapshot,
  defineDocument,
  list,
  text,
  value as valueSchema,
  WireDecodeError,
  type ClientBatch,
  type DocumentOperation,
  type DocumentSnapshot,
  type JsonValue,
} from "@articollab/core";

const Board = defineDocument({
  meta: valueSchema<{
    status: string;
    nested: { enabled: boolean };
    tags: JsonValue[];
  }>({ status: "draft", nested: { enabled: false }, tags: [] }),
  items: list<{ label: string }>(),
  body: text(),
});

type BoardOperation = DocumentOperation<typeof Board.definition>;
type BoardBatch = ClientBatch<BoardOperation>;

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function setupClient(clientId: string) {
  const batches: BoardBatch[] = [];
  const doc = createClient(Board, {
    clientId,
    onBatch: (batch) => batches.push(batch),
  });
  return { batches, doc };
}

function assertWireError(callback: () => unknown, path: string): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof WireDecodeError);
    assert.equal(error.name, "WireDecodeError");
    assert.equal(error.path, path);
    assert.ok(error.message.startsWith(`Invalid wire value at ${path}:`));
    return true;
  });
}

function valueBatch(value: unknown): Record<string, unknown> {
  return {
    clientId: "client-1",
    seq: 1, baseSeq: 0,
    operations: [{ type: "value/set", path: "meta", value }],
  };
}

describe("wire decoding", () => {
  it("owns surrogate boundaries and reuses validated Text state during restore", (t) => {
    const input = { ...createServer(Board).snapshot(), data: {
      meta: Board.definition.meta.initialValue, items: { idList: [], values: [] }, body: {
        idList: [{ bunchId: "seed", startCounter: 0, count: 4, isDeleted: false }],
        value: "😀😀", surrogateBoundaries: [1, 3],
      },
    } };
    const loads = t.mock.method(TextState, "load");
    const snapshot = decodeSnapshot(Board, input);
    assert.equal(loads.mock.calls.length, 1);
    const doc = createClient(Board, { clientId: "reader", snapshot, onBatch() {} });
    assert.equal(loads.mock.calls.length, 1);
    loads.mock.restore();
    assert.deepEqual([...doc.state.body], ["\ud83d", "\ude00", "\ud83d", "\ude00"]);
    assert.notStrictEqual(snapshot.data.body.surrogateBoundaries, input.data.body.surrogateBoundaries);
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.data.body));
    assert.ok(Object.isFrozen(snapshot.data.body.surrogateBoundaries));
    input.data.body.surrogateBoundaries[0] = 2;
    input.data.body.value = "corrupt";
    assert.deepEqual(snapshot.data.body.surrogateBoundaries, [1, 3]);
    assert.deepEqual([...doc.state.body], ["\ud83d", "\ude00", "\ud83d", "\ude00"]);
  });

  it("rejects malformed surrogate boundaries in both decoded and direct snapshots", () => {
    const fresh = createServer(Board).snapshot();
    const candidate = (surrogateBoundaries: unknown, value = "😀😀") => ({ ...fresh,
      data: { ...fresh.data, body: { idList: [{ bunchId: "seed", startCounter: 0, count: 4, isDeleted: false }],
        value, surrogateBoundaries } },
    });
    const extra = Object.assign([1], { extra: true });
    const symbolic = Object.assign([1], { [Symbol("invalid")]: true });
    let getterCalls = 0;
    const accessor = Object.defineProperty([], "0", { enumerable: true, get() { getterCalls++; return 1; } });
    for (const [boundaries, suffix] of [
      [undefined, ""], [null, ""], [{}, ""], [[], ""], [Array(1), ""],
      [extra, "/extra"], [symbolic, ""], [accessor, "/0"],
      [[0], "/0"], [[-1], "/0"], [[1.5], "/0"], [[NaN], "/0"], [[Infinity], "/0"],
      [[Number.MAX_SAFE_INTEGER + 1], "/0"], [[4], "/0"], [["1"], "/0"], [[2], "/0"],
      [[1, 1], "/1"], [[3, 1], "/1"], [[1, 2], "/1"],
    ] as const) {
      const input = candidate(boundaries);
      assertWireError(() => decodeSnapshot(Board, input), "/data/body/surrogateBoundaries" + suffix);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deliberately malformed boundary metadata exercises the typed hydration guard.
      const invalid = input as DocumentSnapshot<typeof Board.definition>;
      assert.throws(() => createClient(Board, { clientId: "reader", snapshot: invalid, onBatch() {} }));
    }
    assert.equal(getterCalls, 0);
    assertWireError(() => decodeSnapshot(Board, candidate([1], "AB")), "/data/body/surrogateBoundaries/0");
    assertWireError(() => decodeSnapshot(Board, candidate([1])), "/data/body");
    const valid = candidate([1, 3]);
    assertWireError(() => decodeSnapshot(Board, { ...valid, data: { ...valid.data,
      body: { ...valid.data.body, unexpected: true } } }), "/data/body/unexpected");
    const serverSave = createServer(Board).checkpoint();
    assertWireError(() => decodeServerCheckpoint(Board, { ...serverSave, snapshot: candidate([2]) }),
      "/snapshot/data/body/surrogateBoundaries/0");
    const clientSave = createClient(Board, { clientId: "reader", onBatch() {} }).checkpoint();
    assertWireError(() => decodeClientCheckpoint(Board, { ...clientSave, snapshot: candidate([2]) }),
      "/snapshot/data/body/surrogateBoundaries/0");
  });

  it("preserves the legacy format and refuses to guess missing Text boundaries", () => {
    const fresh = createServer(Board).snapshot();
    for (const value of ["", "A😀🦊", "\ud83d", "\ude00"]) {
      const idList = value === "" ? [] : [{ bunchId: "seed", startCounter: 0,
        // oxlint-disable-next-line typescript/no-misused-spread -- Legacy Text snapshots count Unicode code points.
        count: [...value].length, isDeleted: false }];
      const input = { ...fresh, data: { ...fresh.data, body: { idList, value } } };
      const snapshot = decodeSnapshot(Board, jsonRoundTrip(input));
      const doc = createClient(Board, { clientId: "reader", snapshot, onBatch() {} });
      assert.deepEqual(snapshot, input);
      assert.equal(Object.hasOwn(snapshot.data.body, "surrogateBoundaries"), false);
      assert.equal(doc.state.body.toString(), value);
    }
    assertWireError(() => decodeSnapshot(Board, { ...fresh, data: { ...fresh.data, body: {
      idList: [{ bunchId: "seed", startCounter: 0, count: 2, isDeleted: false }], value: "😀",
    } } }), "/data/body");
  });

  it("decodes List sets with exact fields, owned payloads and precise error paths", () => {
    const input = { clientId: "client-1", seq: 1, baseSeq: 0, operations: [{ type: "list/set", path: "items",
      id: { bunchId: "another-writer", counter: 0 }, value: { label: "new" } }] };
    const batch = decodeClientBatch(Board, input);
    const operation = batch.operations[0]!;
    assert.equal(operation.type, "list/set");
    assert.ok(Object.isFrozen(operation));
    if (operation.type === "list/set") {
      assert.notStrictEqual(operation.id, input.operations[0]!.id);
      assert.notStrictEqual(operation.value, input.operations[0]!.value);
      assert.ok(Object.isFrozen(operation.id) && Object.isFrozen(operation.value));
      input.operations[0]!.value.label = "changed";
      input.operations[0]!.id.counter = 1;
      assert.equal(operation.value.label, "new");
      assert.equal(operation.id.counter, 0);
    }
    const valid = { type: "list/set", path: "items", id: { bunchId: "id", counter: 0 }, value: { label: "new" } };
    const decode = (candidate: unknown) => decodeClientBatch(Board, { clientId: "client-1", seq: 1, baseSeq: 0, operations: [candidate] });
    for (const field of ["id", "value"]) {
      const missing: Record<string, unknown> = { ...valid };
      delete missing[field];
      assertWireError(() => decode(missing), "/operations/0/" + field);
    }
    assertWireError(() => decode({ ...valid, before: null }), "/operations/0/before");
    assertWireError(() => decode({ ...valid, path: "body" }), "/operations/0/path");
    assertWireError(() => decode({ ...valid, path: "missing" }), "/operations/0/path");
    assertWireError(() => decode({ ...valid, id: { bunchId: "id", counter: -1 } }), "/operations/0/id/counter");
    assertWireError(() => decode({ ...valid, value: { label: undefined } }), "/operations/0/value/label");
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    const before = server.checkpoint();
    assert.throws(() => server.receive(batch)); // Structure is legal, but the target is not known.
    assert.deepEqual(server.checkpoint(), before);
    const rejected = server.reject(batch);
    const copied = decodeServerCommit(Board, jsonRoundTrip(rejected.commit));
    assert.deepEqual(copied.operations, []);
  });

  it("loads collections once per decoding boundary and reuses decoded snapshots", (t) => {
    const server = createServer(Board);
    const clientId = server.openClient();
    const { batches, doc } = setupClient(clientId);
    doc.transact(() => {
      doc.state.items.push({ label: "gone" });
      doc.state.body.insert(0, "A😀");
    });
    doc.receive(server.receive(batches[0]!).commit);
    doc.transact(() => {
      doc.state.items.delete(0);
      doc.state.body.delete(0);
    });
    doc.receive(server.receive(batches[1]!).commit);
    doc.transact(() => {
      doc.state.items.push({ label: "pending" });
      doc.state.body.insert(1, "B");
    });
    const clientInput = jsonRoundTrip(doc.checkpoint());
    const serverInput = jsonRoundTrip(server.checkpoint());
    const listLoad = t.mock.method(ListState, "load");
    const textLoad = t.mock.method(TextState, "load");

    const snapshot = decodeSnapshot(Board, jsonRoundTrip(server.snapshot()));
    createClient(Board, { clientId: "late", snapshot, onBatch() {} });
    createClient(Board, { clientId: "another", snapshot, onBatch() {} });
    assert.equal(listLoad.mock.calls.length, 1);
    assert.equal(textLoad.mock.calls.length, 1);

    listLoad.mock.resetCalls(); textLoad.mock.resetCalls();
    const checkpoint = decodeClientCheckpoint(Board, clientInput);
    assert.equal(listLoad.mock.calls.length, 1);
    assert.equal(textLoad.mock.calls.length, 1);
    const restored = createClient(Board, { clientId, checkpoint, onBatch() {} });
    // Constructors decode too, but a checkpoint their decoder returned is not loaded again.
    assert.equal(listLoad.mock.calls.length, 1);
    assert.equal(textLoad.mock.calls.length, 1);
    createClient(Board, { clientId, checkpoint: { ...checkpoint }, onBatch() {} });
    assert.equal(listLoad.mock.calls.length, 2);
    assert.equal(textLoad.mock.calls.length, 2);
    assert.deepEqual(restored.checkpoint(), checkpoint);
    assert.deepEqual(restored.state.items.toArray(), [{ label: "pending" }]);
    assert.equal(restored.state.body.toString(), "😀B");

    listLoad.mock.resetCalls(); textLoad.mock.resetCalls();
    const restoredServer = createServer(Board, {
      checkpoint: decodeServerCheckpoint(Board, serverInput),
    });
    assert.equal(listLoad.mock.calls.length, 1);
    assert.equal(textLoad.mock.calls.length, 1);
    assert.deepEqual(restoredServer.checkpoint(), server.checkpoint());
  });

  it("isolates reused decoded states and still validates mutable or wrong-kind snapshots", () => {
    const input = { serverSeq: 0, data: {
      meta: { status: "draft", nested: { enabled: false }, tags: [] },
      items: { idList: [{ bunchId: "list-seed", startCounter: 0, count: 1, isDeleted: false }],
        values: [{ label: "A" }] },
      body: { idList: [{ bunchId: "text-seed", startCounter: 0, count: 3, isDeleted: false }], value: "A😀B" },
    } };
    const snapshot = decodeSnapshot(Board, input);
    const left = createClient(Board, { clientId: "left", snapshot, onBatch() {} });
    const right = createClient(Board, { clientId: "right", snapshot, onBatch() {} });
    assert.strictEqual(left.state.items.get(0), snapshot.data.items.values[0]);
    left.transact(() => {
      left.state.items.delete(0);
      left.state.body.delete(1);
    });
    right.transact(() => {
      right.state.items.push({ label: "B" });
      right.state.body.insert(3, "🦊");
    });
    assert.deepEqual(left.state.items.toArray(), []);
    assert.equal(left.state.body.toString(), "AB");
    assert.deepEqual(right.state.items.toArray(), [{ label: "A" }, { label: "B" }]);
    assert.equal(right.state.body.toString(), "A😀B🦊");
    assert.deepEqual(snapshot, input);

    const raw = createClient(Board, { clientId: "raw", snapshot: input, onBatch() {} });
    input.data.body.value = "";
    assert.throws(() => createClient(Board, { clientId: "invalid", snapshot: input, onBatch() {} }));
    assert.equal(raw.state.body.toString(), "A😀B");
    assert.equal(snapshot.data.body.value, "A😀B");

    const otherSchema = defineDocument({ meta: Board.definition.meta, items: text(), body: text() });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Intentionally hydrate the decoded List payload as Text to verify cache kind checks.
    const wrongKind = snapshot as unknown as DocumentSnapshot<typeof otherSchema.definition>;
    assert.throws(() => createClient(otherSchema, { clientId: "wrong-kind", snapshot: wrongKind, onBatch() {} }));
  });

  it("round-trips Value, List, and Text batches and commits", () => {
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    assert.equal(server.openClient(), "client-2");
    const client1 = setupClient("client-1");
    const client2 = setupClient("client-2");

    client1.doc.transact(() => {
      client1.doc.state.meta.value = {
        status: "ready",
        nested: { enabled: true },
        tags: ["wire"],
      };
      client1.doc.state.items.push({ label: "decode" });
      client1.doc.state.body.insert(0, "Hi 😀");
    });

    const batch = decodeClientBatch(
      Board,
      jsonRoundTrip(client1.batches[0]!)
    );
    assert.ok(Object.isFrozen(batch));
    assert.ok(Object.isFrozen(batch.operations));

    const valueOperation = batch.operations[0];
    assert.equal(valueOperation?.type, "value/set");
    if (valueOperation?.type === "value/set") {
      assert.ok(Object.isFrozen(valueOperation.value));
      assert.ok(Object.isFrozen(valueOperation.value.nested));
    }
    const listOperation = batch.operations[1];
    assert.equal(listOperation?.type, "list/insert");
    if (listOperation?.type === "list/insert") {
      assert.ok(Object.isFrozen(listOperation.value));
      assert.ok(Object.isFrozen(listOperation.id));
    }

    const commit = decodeServerCommit(
      Board,
      jsonRoundTrip(server.receive(batch).commit)
    );
    assert.ok(Object.isFrozen(commit));
    assert.ok(Object.isFrozen(commit.source));
    assert.ok(Object.isFrozen(commit.operations));
    client1.doc.receive(commit);
    client2.doc.receive(commit);

    for (const client of [client1.doc, client2.doc]) {
      assert.deepEqual(client.state.meta.value, {
        status: "ready",
        nested: { enabled: true },
        tags: ["wire"],
      });
      assert.deepEqual(client.state.items.toArray(), [{ label: "decode" }]);
      assert.equal(client.state.body.toString(), "Hi 😀");
    }
  });

  it("round-trips snapshots with List and Text tombstones for late join", () => {
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    assert.equal(server.openClient(), "client-2");
    assert.equal(server.openClient(), "client-3");
    const client1 = setupClient("client-1");
    const client2 = setupClient("client-2");

    client1.doc.transact(() => {
      client1.doc.state.items.push({ label: "gone" });
      client1.doc.state.body.insert(0, "A");
    });
    const baseCommit = decodeServerCommit(
      Board,
      jsonRoundTrip(
        server.receive(
          decodeClientBatch(Board, jsonRoundTrip(client1.batches[0]!))
        ).commit
      )
    );
    client1.doc.receive(baseCommit);
    client2.doc.receive(baseCommit);

    client1.doc.state.body.insert(1, "B");
    client2.doc.transact(() => {
      client2.doc.state.items.delete(0);
      client2.doc.state.body.delete(0);
    });
    const deleteCommit = decodeServerCommit(
      Board,
      jsonRoundTrip(
        server.receive(
          decodeClientBatch(Board, jsonRoundTrip(client2.batches[0]!))
        ).commit
      )
    );
    client1.doc.receive(deleteCommit);
    client2.doc.receive(deleteCommit);

    const snapshot = decodeSnapshot(Board, jsonRoundTrip(server.snapshot()));
    assert.ok(Object.isFrozen(snapshot));
    assert.ok(Object.isFrozen(snapshot.data));
    assert.ok(Object.isFrozen(snapshot.data.items));
    assert.ok(Object.isFrozen(snapshot.data.items.idList));
    assert.ok(snapshot.data.items.idList.some((range) => range.isDeleted));
    assert.ok(snapshot.data.body.idList.some((range) => range.isDeleted));

    const lateClient = createClient(Board, {
      clientId: "client-3",
      snapshot,
      onBatch: () => {},
    });
    assert.deepEqual(lateClient.state.items.toArray(), []);
    assert.equal(lateClient.state.body.toString(), "");

    const insertCommit = decodeServerCommit(
      Board,
      jsonRoundTrip(
        server.receive(
          decodeClientBatch(Board, jsonRoundTrip(client1.batches[1]!))
        ).commit
      )
    );
    client1.doc.receive(insertCommit);
    client2.doc.receive(insertCommit);
    lateClient.receive(insertCommit);
    assert.equal(client1.doc.state.body.toString(), "B");
    assert.equal(client2.doc.state.body.toString(), "B");
    assert.equal(lateClient.state.body.toString(), "B");
  });

  it("round-trips server checkpoints and restores tombstone anchors", () => {
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    assert.equal(server.openClient(), "client-2");
    const client1 = setupClient("client-1");
    const client2 = setupClient("client-2");

    client1.doc.transact(() => {
      client1.doc.state.items.push({ label: "gone" });
      client1.doc.state.body.insert(0, "A");
    });
    const baseCommit = server.receive(client1.batches[0]!).commit;
    client1.doc.receive(baseCommit);
    client2.doc.receive(baseCommit);

    client1.doc.state.body.insert(1, "B");
    client2.doc.transact(() => {
      client2.doc.state.items.delete(0);
      client2.doc.state.body.delete(0);
    });
    const deleteCommit = server.receive(client2.batches[0]!).commit;
    client1.doc.receive(deleteCommit);
    client2.doc.receive(deleteCommit);

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Known JSON fixture is made mutable to verify ownership or inject corruption; production decoders are tested separately.
    const input = jsonRoundTrip(server.checkpoint()) as {
      snapshot: {
        data: {
          meta: { nested: { enabled: boolean } };
        };
      };
      clients: Array<{ replay: { batch: { clientId: string } } }>;
    };
    const checkpoint = decodeServerCheckpoint(Board, input);
    assert.ok(Object.isFrozen(checkpoint));
    assert.ok(Object.isFrozen(checkpoint.snapshot));
    assert.ok(Object.isFrozen(checkpoint.clients));
    assert.ok(Object.isFrozen(checkpoint.clients[0]!.replay));
    assert.ok(Object.isFrozen(checkpoint.clients[0]!.replay!.batch));
    assert.ok(Object.isFrozen(checkpoint.clients[0]!.replay!.commit));
    assert.ok(Object.isFrozen(checkpoint.snapshot.data.meta.nested));
    assert.ok(
      checkpoint.snapshot.data.items.idList.some((range) => range.isDeleted)
    );
    assert.ok(
      checkpoint.snapshot.data.body.idList.some((range) => range.isDeleted)
    );

    input.snapshot.data.meta.nested.enabled = true;
    input.clients[0]!.replay.batch.clientId = "changed";
    assert.equal(checkpoint.snapshot.data.meta.nested.enabled, false);
    assert.equal(checkpoint.clients[0]?.replay?.batch.clientId, "client-1");

    const restored = createServer(Board, { checkpoint });
    const insertCommit = restored.receive(
      decodeClientBatch(Board, jsonRoundTrip(client1.batches[1]!))
    ).commit;
    assert.equal(insertCommit.serverSeq, 3);
    assert.equal(restored.snapshot().data.body.value, "B");
    assert.deepEqual(restored.snapshot().data.items.values, []);
  });

  it("refuses missing snapshot data even after the last edit to that collection left history", () => {
    const server = createServer(Board, { maxHistory: 1 });
    server.write(({ meta }) => { meta.value = { status: "sent", nested: { enabled: true }, tags: [] }; });
    server.write(({ body }) => { body.insert(0, "Later"); });
    const saved = server.checkpoint();
    const { meta: _meta, ...data } = saved.snapshot.data;
    const snapshot = { ...saved.snapshot, data };
    assertWireError(() => decodeSnapshot(Board, snapshot), "/data/meta");
    assertWireError(() => decodeServerCheckpoint(Board, { ...saved, snapshot }), "/snapshot/data/meta");
  });

  it("rejects missing, extra, sparse, unknown, and wrong-kind fields", () => {
    assertWireError(
      () => decodeClientBatch(Board, { seq: 1, baseSeq: 0, operations: [] }),
      "/clientId"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [],
          extra: true,
        }),
      "/extra"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: {},
        }),
      "/operations"
    );

    const sparseOperations = new Array<unknown>(1);
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: sparseOperations,
        }),
      "/operations"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [{ type: "bogus", path: "meta" }],
        }),
      "/operations/0/type"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "text/insert",
              path: "items",
              before: null,
              id: { bunchId: "one", counter: 0 },
              value: "x",
            },
          ],
        }),
      "/operations/0/path"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "list/delete",
              path: "items",
              id: { bunchId: "one", counter: 0 },
              extra: true,
            },
          ],
        }),
      "/operations/0/extra"
    );
  });

  it("validates sequences, ElementIds, Text ranges, and saved ranges", () => {
    assertWireError(
      () => decodeClientBatch(Board, { clientId: "", seq: 1, baseSeq: 0, operations: [] }),
      "/clientId"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 0, baseSeq: 0,
          operations: [],
        }),
      "/seq"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "text/insert",
              path: "body",
              before: null,
              id: { bunchId: "", counter: 0 },
              value: "x",
            },
          ],
        }),
      "/operations/0/id/bunchId"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "text/delete",
              path: "body",
              ranges: [],
            },
          ],
        }),
      "/operations/0/ranges"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "text/delete",
              path: "body",
              ranges: [
                { start: { bunchId: "one", counter: 0 }, count: 0 },
              ],
            },
          ],
        }),
      "/operations/0/ranges/0/count"
    );
    assertWireError(
      () =>
        decodeClientBatch(Board, {
          clientId: "client-1",
          seq: 1, baseSeq: 0,
          operations: [
            {
              type: "text/delete",
              path: "body",
              ranges: [
                {
                  start: { bunchId: "one", counter: Number.MAX_SAFE_INTEGER },
                  count: 2,
                },
              ],
            },
          ],
        }),
      "/operations/0/ranges/0/count"
    );
    assertWireError(
      () =>
        decodeServerCommit(Board, {
          serverSeq: 0,
          source: { clientId: "server", seq: 1 },
          operations: [],
        }),
      "/serverSeq"
    );
    assertWireError(
      () =>
        decodeSnapshot(Board, {
          serverSeq: 0,
          data: {
            meta: { status: "draft", nested: { enabled: false }, tags: [] },
            items: {
              idList: [
                {
                  bunchId: "one",
                  startCounter: 0,
                  count: 1,
                  isDeleted: "no",
                },
              ],
              values: [{ label: "x" }],
            },
            body: { idList: [], value: "" },
          },
        }),
      "/data/items/idList/0/isDeleted"
    );
  });

  it("deep-copies and freezes JSON values while rejecting non-JSON input", () => {
    const nested = {
      status: "ready",
      nested: { enabled: true },
      tags: ["a", { deep: 1 }],
    };
    const input = valueBatch(nested);
    const decoded = decodeClientBatch(Board, input);
    const operation = decoded.operations[0];
    assert.equal(operation?.type, "value/set");
    if (operation?.type !== "value/set") return;

    nested.status = "changed";
    nested.nested.enabled = false;
    nested.tags[0] = "changed";
    assert.deepEqual(operation.value, {
      status: "ready",
      nested: { enabled: true },
      tags: ["a", { deep: 1 }],
    });
    assert.ok(Object.isFrozen(operation.value));
    assert.ok(Object.isFrozen(operation.value.nested));
    assert.ok(Object.isFrozen(operation.value.tags));
    assert.ok(Object.isFrozen(operation.value.tags[1]));

    for (const invalid of [undefined, Number.NaN, Infinity, 1n, () => {}, Symbol()]) {
      assertWireError(
        () => decodeClientBatch(Board, valueBatch(invalid)),
        "/operations/0/value"
      );
    }
    assertWireError(
      () => decodeClientBatch(Board, valueBatch(new Date())),
      "/operations/0/value"
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assertWireError(
      () => decodeClientBatch(Board, valueBatch(cyclic)),
      "/operations/0/value/self"
    );
  });

  it("still copies and freezes null-prototype JSON after local validation", () => {
    const dictionary: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Only string data properties are added to this null-prototype fixture.
    dictionary.nested = { ok: true };
    const Data = defineDocument({ meta: valueSchema<JsonValue>(dictionary) });
    const local = createClient(Data, { clientId: "dictionary", onBatch() {} });
    local.state.meta.set(dictionary);
    const decoded = decodeClientBatch(Data, local.checkpoint().pendingBatches[0]);
    const copied = decoded.operations[0]!.value;
    assert.notStrictEqual(copied, dictionary);
    assert.equal(Object.isFrozen(dictionary), false);
    assert.ok(typeof copied === "object" && copied !== null && !Array.isArray(copied));
    assert.ok(Object.isFrozen(copied));
    assert.ok(Object.isFrozen(copied.nested));
    assert.equal(Object.getPrototypeOf(copied), Object.prototype);
    assert.deepEqual(copied, { nested: { ok: true } });
  });

  it("copies and freezes 20,000 levels of mixed JSON containers without recursion", () => {
    const Data = defineDocument({ meta: valueSchema<JsonValue>(null) });
    const depth = 10_000;
    const input: unknown = JSON.parse('[{"next":'.repeat(depth) + '0' + '}]'.repeat(depth));
    const operation = decodeClientBatch(Data, valueBatch(input)).operations[0]!;
    assert.equal(operation.type, "value/set");
    let original: unknown = input;
    let copied: unknown = operation.value;
    for (let index = 0; index < depth; index++) {
      assert.ok(Array.isArray(original));
      assert.ok(Array.isArray(copied));
      assert.notStrictEqual(copied, original);
      assert.ok(Object.isFrozen(copied));
      original = original[0];
      copied = copied[0];
      assert.ok(typeof original === "object" && original !== null && "next" in original);
      assert.ok(typeof copied === "object" && copied !== null && "next" in copied);
      assert.notStrictEqual(copied, original);
      assert.ok(Object.isFrozen(copied));
      original = original.next;
      copied = copied.next;
    }
    assert.equal(original, 0);
    assert.equal(copied, 0);
  });

  it("reports deep invalid leaves and cycles with escaped JSON Pointer paths", () => {
    const depth = 20_000;
    let invalid: unknown = Infinity;
    const cycle: Record<string, unknown> = {};
    let cyclic: unknown = cycle;
    for (let index = 0; index < depth; index++) {
      invalid = { "a/~": invalid };
      cyclic = { "a/~": cyclic };
    }
    cycle.back = cyclic;
    const path = "/operations/0/value" + "/a~1~0".repeat(depth);
    assertWireError(() => decodeClientBatch(Board, valueBatch(invalid)), path);
    assertWireError(() => decodeClientBatch(Board, valueBatch(cyclic)), path + "/back");
  });

  it("copies shared JSON branches separately without treating them as cycles", () => {
    const Data = defineDocument({ meta: valueSchema<JsonValue>(null) });
    const shared = { nested: [1] };
    const input = { left: shared, right: shared, ["__proto__"]: { safe: true } };
    const decoded = decodeClientBatch(Data, valueBatch(input)).operations[0]!.value;
    assert.ok(typeof decoded === "object" && decoded !== null && !Array.isArray(decoded));
    assert.notStrictEqual(decoded.left, shared);
    assert.notStrictEqual(decoded.left, decoded.right);
    assert.ok(Object.isFrozen(decoded.left));
    assert.ok(Object.isFrozen(decoded.right));
    assert.ok(Object.hasOwn(decoded, "__proto__"));
    shared.nested[0] = 9;
    assert.deepEqual(decoded, {
      left: { nested: [1] }, right: { nested: [1] }, ["__proto__"]: { safe: true },
    });
  });

  it("rejects nested sparse arrays and invalid descriptors without invoking getters", () => {
    let reads = 0;
    const getter = () => { reads++; return 1; };
    const object = Object.defineProperty({}, "bad/~", { get: getter, enumerable: true });
    assertWireError(
      () => decodeClientBatch(Board, valueBatch({ nested: object })),
      "/operations/0/value/nested/bad~1~0"
    );
    const array = Object.defineProperty([0], "0", { get: getter, enumerable: true });
    assertWireError(
      () => decodeClientBatch(Board, valueBatch({ nested: array })),
      "/operations/0/value/nested/0"
    );
    assert.equal(reads, 0);
    for (const invalid of [new Array<unknown>(1), { [Symbol("key")]: 1 }]) {
      assertWireError(
        () => decodeClientBatch(Board, valueBatch({ nested: invalid })),
        "/operations/0/value/nested"
      );
    }
    const hidden = Object.defineProperty({}, "hidden", { value: 1 });
    assertWireError(
      () => decodeClientBatch(Board, valueBatch({ nested: hidden })),
      "/operations/0/value/nested/hidden"
    );
  });

  it("distinguishes structural decoding from stateful runtime validation", () => {
    // Rebasing can leave a batch without operations. It still goes, so sequences have no holes.
    const empty = decodeClientBatch(Board, { clientId: "client-1", seq: 1, baseSeq: 0, operations: [] });
    assert.deepEqual(empty.operations, []);

    const rejectedCommit = decodeServerCommit(Board, {
      serverSeq: 1,
      source: { clientId: "client-1", seq: 1 },
      operations: [],
    });
    assert.deepEqual(rejectedCommit.operations, []);
    assert.ok(Object.isFrozen(rejectedCommit.operations));

    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    const structurallyValid = decodeClientBatch(Board, {
      clientId: "client-1",
      seq: 1, baseSeq: 0,
      operations: [
        {
          type: "text/insert",
          path: "body",
          before: { bunchId: "missing", counter: 0 },
          id: { bunchId: JSON.stringify(["client-1", "body", 1]), counter: 0 },
          value: "a",
        },
      ],
    });
    assert.throws(
      () => server.receive(structurallyValid),
      /Unknown text insertion anchor/
    );
    assert.deepEqual(server.snapshot(), {
      serverSeq: 0,
      data: {
        meta: { status: "draft", nested: { enabled: false }, tags: [] },
        items: { idList: [], values: [] },
        body: { idList: [], value: "" },
      },
    });

    const valid = decodeClientBatch(Board, {
      clientId: "client-1",
      seq: 1, baseSeq: 0,
      operations: [
        {
          type: "text/insert",
          path: "body",
          before: null,
          id: { bunchId: JSON.stringify(["client-1", "body", 1]), counter: 0 },
          value: "a",
        },
      ],
    });
    assert.equal(server.receive(valid).commit.serverSeq, 1);
  });

  it("reports the first invalid saved range after valid ones, with its path, and never reads a getter", () => {
    const Doc = defineDocument({ body: text() });
    const valid = (bunchId: string) => ({ bunchId, startCounter: 0, count: 1, isDeleted: true });
    let reads = 0;
    const cases: readonly (readonly [unknown, string, string])[] = [
      [{ bunchId: "b", startCounter: 0, count: 1 }, "/isDeleted", "field is required"],
      [{ ...valid("b"), extra: 1 }, "/extra", "field is not allowed"],
      [{ ...valid("b"), bunchId: "" }, "/bunchId", "Saved id range bunchId must not be empty"],
      [{ ...valid("b"), bunchId: 1 }, "/bunchId", "Saved id range bunchId must be a string"],
      [{ ...valid("b"), startCounter: -1 }, "/startCounter", "Saved id range startCounter must be a safe integer greater than or equal to 0"],
      [{ ...valid("b"), startCounter: 0.5 }, "/startCounter", "Saved id range startCounter must be a safe integer greater than or equal to 0"],
      [{ ...valid("b"), count: 0 }, "/count", "Saved id range count must be a safe integer greater than or equal to 1"],
      [{ ...valid("b"), startCounter: Number.MAX_SAFE_INTEGER, count: 2 }, "/count", "range end must be a safe integer"],
      [{ ...valid("b"), isDeleted: 0 }, "/isDeleted", "Saved id range isDeleted must be a boolean"],
      ["range", "", "Saved id range must be a plain object"],
      [[], "", "Saved id range must be a plain object"],
      [Object.assign(Object.setPrototypeOf({}, { inherited: 1 }), valid("b")), "", "Saved id range must be a plain object"],
      [Object.defineProperty({ bunchId: "b", startCounter: 0, isDeleted: true }, "count", { get: () => { reads++; return 1; }, enumerable: true }),
        "/count", "Saved id range fields must be enumerable data properties"],
      [Object.defineProperty({ bunchId: "b", startCounter: 0, isDeleted: true }, "count", { value: 1 }),
        "/count", "Saved id range fields must be enumerable data properties"],
      [{ [Symbol("key")]: 1, ...valid("b") }, "", "Saved id range must only have string keys"],
    ];
    for (const [range, field, message] of cases) {
      // Valid ranges first, then the invalid one, then another invalid one that must not be reported.
      const idList = [valid("a"), valid("c"), range, { bunchId: 7 }];
      assert.throws(() => decodeSnapshot(Doc, { serverSeq: 0, data: { body: { idList, value: "" } } }),
        { name: "WireDecodeError", message: `Invalid wire value at /data/body/idList/2${field}: ${message}` });
    }
    assert.equal(reads, 0);
    // Overlapping ranges of one bunch, in any order, name the one that starts later.
    const overlapping = [valid("x"), { bunchId: "b", startCounter: 3, count: 2, isDeleted: true }, valid("y"), { bunchId: "b", startCounter: 0, count: 4, isDeleted: true }];
    assert.throws(() => decodeSnapshot(Doc, { serverSeq: 0, data: { body: { idList: overlapping, value: "" } } }),
      { name: "WireDecodeError", message: "Invalid wire value at /data/body/idList/1/startCounter: saved id ranges must not overlap" });
    // A snapshot built by hand, not decoded, is still checked when a writer loads it.
    assert.throws(() => createClient(Doc, { clientId: "client-1", onBatch() {},
      snapshot: { serverSeq: 0, data: { body: { idList: overlapping, value: "" } } } }), /ranges must not overlap/);
    // A range keeps the values that were checked, even when reading it again would give others.
    const shifty = new Proxy(valid("p"), { get: (target, key): unknown => key === "bunchId" ? 1 : Reflect.get(target, key) });
    assert.deepEqual(decodeSnapshot(Doc, { serverSeq: 0, data: { body: { idList: [shifty], value: "" } } }).data.body.idList, [valid("p")]);
    // Adjacent ranges of one bunch, out of order, are fine.
    const adjacent = [{ bunchId: "b", startCounter: 2, count: 1, isDeleted: true }, { bunchId: "b", startCounter: 0, count: 2, isDeleted: true }];
    assert.deepEqual(decodeSnapshot(Doc, { serverSeq: 0, data: { body: { idList: adjacent, value: "" } } }).data.body.idList, adjacent);
  });

  it("streams huge Text delete ranges before rejecting unknown ids", () => {
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    const id = { bunchId: JSON.stringify(["client-1", "body", 1]), counter: 0 };
    const first = decodeClientBatch(Board, {
      clientId: "client-1",
      seq: 1, baseSeq: 0,
      operations: [
        {
          type: "text/insert",
          path: "body",
          before: null,
          id,
          value: "a",
        },
      ],
    });
    assert.equal(server.receive(first).commit.serverSeq, 1);

    const hugeDelete = decodeClientBatch(Board, {
      clientId: "client-1",
      seq: 2, baseSeq: 0,
      operations: [
        {
          type: "text/delete",
          path: "body",
          ranges: [
            {
              start: id,
              count: Number.MAX_SAFE_INTEGER,
            },
          ],
        },
      ],
    });
    assert.throws(() => server.receive(hugeDelete), {
      message: `Unknown text element id: ${JSON.stringify([id.bunchId, 1])}`,
    });
    assert.equal(server.snapshot().serverSeq, 1);

    const validDelete = decodeClientBatch(Board, {
      clientId: "client-1",
      seq: 2, baseSeq: 0,
      operations: [
        {
          type: "text/delete",
          path: "body",
          ranges: [
            { start: id, count: 1 },
          ],
        },
      ],
    });
    assert.equal(server.receive(validDelete).commit.serverSeq, 2);
  });

  it("rejects invalid snapshot shape and collection invariants", () => {
    assertWireError(
      () =>
        decodeSnapshot(Board, {
          serverSeq: 0,
          data: {
            meta: { status: "draft", nested: { enabled: false }, tags: [] },
            items: { idList: [], values: [] },
            body: { idList: [], value: "" },
            extra: null,
          },
        }),
      "/data/extra"
    );
    assertWireError(
      () =>
        decodeSnapshot(Board, {
          serverSeq: 0,
          data: {
            meta: { status: "draft", nested: { enabled: false }, tags: [] },
            items: {
              idList: [
                {
                  bunchId: "one",
                  startCounter: 0,
                  count: 1,
                  isDeleted: false,
                },
              ],
              values: [],
            },
            body: { idList: [], value: "" },
          },
        }),
      "/data/items"
    );
    assertWireError(
      () =>
        decodeSnapshot(Board, {
          serverSeq: 0,
          data: {
            meta: { status: "draft", nested: { enabled: false }, tags: [] },
            items: { idList: [], values: [] },
            body: {
              idList: [
                {
                  bunchId: "one",
                  startCounter: 0,
                  count: 2,
                  isDeleted: false,
                },
              ],
              value: "a",
            },
          },
        }),
      "/data/body"
    );
    assertWireError(
      () =>
        decodeSnapshot(Board, {
          serverSeq: 0,
          data: {
            meta: { status: "draft", nested: { enabled: false }, tags: [] },
            items: {
              idList: [
                {
                  bunchId: "one",
                  startCounter: 0,
                  count: 2,
                  isDeleted: false,
                },
                {
                  bunchId: "one",
                  startCounter: 1,
                  count: 1,
                  isDeleted: true,
                },
              ],
              values: [{ label: "a" }, { label: "b" }],
            },
            body: { idList: [], value: "" },
          },
        }),
      "/data/items/idList/1/startCounter"
    );
  });

  it("rejects invalid server checkpoint structure and metadata", () => {
    const replay = (clientId: string, seq: number, serverSeq: number) => ({
      batch: { clientId, seq, baseSeq: 0, operations: [{ type: "text/insert", path: "body",
        before: null, id: { bunchId: clientId, counter: 0 }, value: "A" }] },
      commit: { serverSeq, source: { clientId, seq }, operations: [] },
    });
    const snapshot = {
      serverSeq: 2,
      data: {
        meta: { status: "draft", nested: { enabled: false }, tags: [] },
        items: { idList: [], values: [] },
        body: { idList: [], value: "" },
      },
    };

    assertWireError(
      () => decodeServerCheckpoint(Board, { format: SAVED_DATA_FORMAT, lastClientNumber: 4, clients: [] }),
      "/snapshot"
    );
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot,
          history: [],
          lastClientNumber: 4, clients: [],
          extra: true,
        }),
      "/extra"
    );
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot,
          history: [],
          lastClientNumber: 4, clients: [
            replay("client-1", 1, 1),
            replay("client-1", 1, 2),
          ].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
        }),
      "/clients/1/clientId"
    );
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot,
          history: [],
          lastClientNumber: 4, clients: [replay("client-1", 3, 1)].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
        }),
      "/clients/0/replay/commit/serverSeq"
    );
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot: { ...snapshot, serverSeq: 0 },
          history: [],
          lastClientNumber: 4, clients: [replay("client-1", 0, 1)].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
        }),
      "/clients/0/replay/batch/seq"
    );
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot: {
            ...snapshot,
            data: { ...snapshot.data, body: undefined },
          },
          history: [],
          lastClientNumber: 4, clients: [
            replay("client-1", 1, 1),
            replay("client-2", 1, 2),
          ].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
        }),
      "/snapshot/data/body"
    );

    const sparseBatches = new Array<unknown>(1);
    assertWireError(
      () =>
        decodeServerCheckpoint(Board, {
          format: SAVED_DATA_FORMAT,
          snapshot: { ...snapshot, serverSeq: 0 },
          history: [],
          lastClientNumber: 4, clients: sparseBatches,
        }),
      "/clients"
    );
  });

  it("validates replay metadata and preserves nested JSON Pointer paths", () => {
    const server = createServer(Board);
    assert.equal(server.openClient(), "client-1");
    assert.equal(server.openClient(), "client-2");
    const a = setupClient("client-1");
    const b = setupClient("client-2");
    a.doc.state.body.insert(0, "A");
    b.doc.state.body.insert(0, "B");
    server.receive(a.batches[0]!);
    server.receive(b.batches[0]!);
    const valid = server.checkpoint();
    const first = valid.clients[0]!.replay!;
    const second = valid.clients[1]!.replay!;
    const operation = first.batch.operations[0]!;
    assert.equal(operation.type, "text/insert");
    if (operation.type !== "text/insert") return;
    const withFirst = (entry: unknown, serverSeq = 2) => ({
      format: SAVED_DATA_FORMAT,
      snapshot: { ...valid.snapshot, serverSeq },
      history: [],
      lastClientNumber: 4, clients: [{ clientId: "client-1", replay: entry }, { clientId: "client-2", replay: second }],
    });
    const withCommit = (commit: unknown) => withFirst({ ...first, commit });
    const cases: Array<[string, unknown]> = [
      ["/clients/0/replay/batch", withFirst({ commit: first.commit })],
      ["/clients/0/replay/commit", withFirst({ batch: first.batch })],
      ["/clients/0/replay/extra", withFirst({ ...first, extra: true })],
      ["/clients/0/replay/batch/operations", withFirst({
        ...first, batch: { ...first.batch, operations: null },
      })],
      ["/clients/0/replay/batch/operations/0/id/counter", withFirst({
        ...first, batch: { ...first.batch, operations: [
          { ...operation, id: { ...operation.id, counter: -1 } },
        ] },
      })],
      ["/clients/0/replay/commit/source/clientId", withCommit({
        ...first.commit, source: { ...first.commit.source, clientId: "wrong" },
      })],
      ["/clients/0/replay/commit/source/seq", withCommit({
        ...first.commit, source: { ...first.commit.source, seq: 2 },
      })],
      ["/clients/0/replay/commit/serverSeq", withCommit({ ...first.commit, serverSeq: 3 })],
      ["/clients/0/replay/commit/serverSeq", withCommit({ ...first.commit, serverSeq: 0 })],
      ["/clients/1/replay/commit/serverSeq", { ...valid, lastClientNumber: 4, clients: [first, {
        ...second, commit: { ...second.commit, serverSeq: 1 },
      }].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })) }],
      ["/clients/0/replay/commit/operations/0/value", withCommit({
        ...first.commit, operations: [{ ...operation, value: "" }],
      })],
      ["/clients/0/replay/commit/serverSeq", withFirst({ // A client second batch cannot be the first global commit.
        batch: { ...first.batch, seq: 2 },
        commit: { ...first.commit, source: { ...first.commit.source, seq: 2 } },
      }, 3)],
    ];
    for (const [path, input] of cases) {
      assertWireError(() => decodeServerCheckpoint(Board, input), path);
      assert.throws(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deliberately invalid typed input tests runtime validation; do not decode away the failure under test.
        () => createServer(Board, { checkpoint: input as typeof valid }),
        WireDecodeError
      );
    }
  });

  it("owns and freezes replay payloads, IDs, ranges, and empty reject commits", () => {
    const id = { bunchId: "a", counter: 0 };
    const input = {
      format: SAVED_DATA_FORMAT,
      snapshot: { serverSeq: 1, data: {
        meta: { status: "draft", nested: { enabled: false }, tags: [] },
        items: { idList: [], values: [] }, body: { idList: [], value: "" },
      } },
      history: [],
      lastClientNumber: 4, clients: [{
        batch: { clientId: "client-1", seq: 1, baseSeq: 0, operations: [
          { type: "list/insert", path: "items", before: null, id, value: { label: "original" } },
          { type: "text/delete", path: "body", ranges: [{ start: id, count: 1 }] },
        ] },
        commit: { serverSeq: 1, source: { clientId: "client-1", seq: 1 }, operations: [] },
      }].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
    };
    const checkpoint = decodeServerCheckpoint(Board, input);
    const entry = checkpoint.clients[0]!.replay!;
    const insert = entry.batch.operations[0]!;
    const deletion = entry.batch.operations[1]!;
    assert.equal(insert.type, "list/insert");
    assert.equal(deletion.type, "text/delete");
    if (insert.type !== "list/insert" || deletion.type !== "text/delete") return;
    for (const container of [checkpoint.clients, entry, entry.batch, entry.batch.operations,
      insert, insert.id, insert.value, deletion, deletion.ranges, deletion.ranges[0],
      deletion.ranges[0]!.start, entry.commit, entry.commit.source, entry.commit.operations]) {
      assert.ok(Object.isFrozen(container));
    }
    const mutableValue = input.clients[0]!.replay.batch.operations[0]!.value;
    assert.ok(mutableValue !== undefined);
    mutableValue.label = "changed";
    id.counter = 99;
    input.clients[0]!.replay.commit.source.clientId = "changed";
    assert.equal(insert.value.label, "original");
    assert.equal(insert.id.counter, 0);
    assert.equal(deletion.ranges[0]!.start.counter, 0);
    assert.equal(entry.commit.source.clientId, "client-1");
    const restored = createServer(Board, { checkpoint });
    assert.equal(restored.receive(entry.batch).replayed, true);
    assert.deepEqual(restored.snapshot(), checkpoint.snapshot);
  });

  it("rejects replay sequences that cannot form an ordered commit history", () => {
    const replayEntry = (clientId: string, seq: number, serverSeq: number) => ({
      batch: {
        clientId,
        seq, baseSeq: 0,
        operations: [{
          type: "value/set" as const,
          path: "meta" as const,
          value: { status: "draft", nested: { enabled: false }, tags: [] },
        }],
      },
      commit: { serverSeq, source: { clientId, seq }, operations: [] },
    });
    const cases = [
      // A second batch cannot have been accepted at the first global commit.
      { serverSeq: 3, lastClientNumber: 4, clients: [replayEntry("client-1", 2, 1), replayEntry("client-2", 1, 3)].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })), path: "/clients/0/replay/commit/serverSeq" },
      // By commit 3, a and b cannot already have completed four batches.
      { serverSeq: 5, lastClientNumber: 4, clients: [replayEntry("client-1", 2, 2), replayEntry("client-2", 2, 3), replayEntry("client-3", 1, 5)].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })), path: "/clients/1/replay/commit/serverSeq" },
    ];
    for (const { serverSeq, lastClientNumber, clients, path } of cases) {
      const input = { format: SAVED_DATA_FORMAT, snapshot: { ...createServer(Board).snapshot(), serverSeq }, lastClientNumber, clients, history: [] };
      assertWireError(() => decodeServerCheckpoint(Board, input), path);
      assert.throws(
        () => createServer(Board, { checkpoint: input }),
        WireDecodeError
      );
    }

    // Entry array order need not match global commit order.
    const input = {
      format: SAVED_DATA_FORMAT,
      snapshot: { ...createServer(Board).snapshot(), serverSeq: 5 },
      history: [],
      lastClientNumber: 4, clients: [replayEntry("client-3", 1, 5), replayEntry("client-2", 2, 4), replayEntry("client-1", 2, 2)].map((savedReplay) => ({ clientId: savedReplay.batch.clientId, replay: savedReplay })),
    };
    const checkpoint = decodeServerCheckpoint(Board, input);
    assert.deepEqual(checkpoint.clients.map((entry) => entry.clientId), ["client-3", "client-2", "client-1"]);
    assert.deepEqual(createServer(Board, { checkpoint }).snapshot(), checkpoint.snapshot);
  });
});
