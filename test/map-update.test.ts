// Map field updates: `map.update(key, fields, { expect })` changes some top-level fields of an object
// value, and the server applies them to the value it has, or rejects the batch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyMapUpdate, createClient, createServer, createUndoManager, decodeClientBatch, decodeClientCheckpoint, defineDocument, list, map,
  decodeServerCheckpoint, PayloadValidationError,
  WireDecodeError,
  type ClientBatch, type DocumentOperation, type JsonValue, type PayloadSchema, type ServerLogEntry,
} from "@articollab/core";

type Card = { title: string; column: "todo" | "doing" | "done"; assignee: string | null; note?: string };

function isCard(input: unknown): input is Card {
  if (typeof input !== "object" || input === null) return false;
  const { title, column, assignee, note } = { title: undefined, column: undefined, assignee: undefined, note: undefined, ...input };
  return typeof title === "string" && title !== "" &&
    (column === "todo" || column === "doing" || column === "done") &&
    (assignee === null || typeof assignee === "string") &&
    (note === undefined || typeof note === "string") &&
    (column !== "done" || typeof assignee === "string");
}

/** A card in "done" needs an assignee: a rule across two fields. */
const cardSchema: PayloadSchema<Card> = { "~standard": { version: 1, vendor: "test",
  validate: (input) => isCard(input) ? { value: input } : { issues: [{ message: "Not a valid card" }] } } };

const Board = defineDocument({ cards: map(cardSchema), tags: map<string>(), loose: map(), order: list<string>() });
type Shape = typeof Board.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

const card = (title: string, extra: Partial<Card> = {}): Card => ({ title, column: "todo", assignee: null, ...extra });

function setup() {
  const server = createServer(Board);
  const writer = () => {
    const outbox: Batch[] = [];
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    const send = () => {
      const batch = outbox.shift()!;
      return { batch, commit: server.receive(batch).commit };
    };
    return { doc, outbox, send };
  };
  const seed = writer();
  seed.doc.state.cards.set("c1", card("Write docs"));
  seed.send();
  const read = () => createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state;
  return { server, writer, read };
}

describe("map.update()", () => {
  it("changes only the named fields, removes undefined ones, and sends only those fields", () => {
    const { writer, read } = setup();
    const a = writer();
    a.doc.state.cards.update("c1", { note: "draft" });
    a.send();
    assert.equal(a.doc.state.cards.update("c1", { column: "doing", note: undefined }), true);
    assert.deepEqual(a.doc.state.cards.get("c1"), card("Write docs", { column: "doing" }));
    const { batch, commit } = a.send();
    assert.deepEqual(batch.operations, [{ type: "map/update", path: "cards", key: "c1", fields: { column: "doing" }, remove: ["note"] }]);
    assert.deepEqual(commit.operations, batch.operations);
    assert.deepEqual(read().cards.get("c1"), card("Write docs", { column: "doing" }));
  });

  it("records nothing for an absent key, and refuses a value that is not an object or an empty update", () => {
    const { writer } = setup();
    const a = writer();
    assert.equal(a.doc.state.cards.update("missing", { title: "x" }), false);
    a.doc.state.loose.set("n", 1);
    assert.throws(() => a.doc.state.loose.update("n", { x: 1 }), /Only an object value/);
    assert.throws(() => a.doc.state.cards.update("c1", {}), /needs a field/);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Not JSON, as plain JavaScript could pass.
    assert.throws(() => a.doc.state.cards.update("c1", { title: (() => {}) as unknown as string }), TypeError);
    a.doc.state.tags.set("t", "label");
    // @ts-expect-error -- A Map of strings has no fields to update.
    assert.throws(() => a.doc.state.tags.update("t", { x: 1 }), /Only an object value/);
    assert.equal(a.outbox.length, 2); // Only the two sets.
  });

  it("lets TypeScript remove only optional fields", () => {
    const { writer } = setup();
    const a = writer();
    // @ts-expect-error -- `title` is required, so it cannot be removed.
    assert.throws(() => a.doc.state.cards.update("c1", { title: undefined }), PayloadValidationError);
    const Plain = defineDocument({ cards: map<Card>() });
    const server = createServer(Plain);
    const doc = createClient(Plain, { clientId: server.openClient(), onBatch() {} });
    doc.state.cards.set("c1", card("Write docs", { note: "draft" }));
    assert.equal(doc.state.cards.update("c1", { note: undefined }), true);
    assert.deepEqual(doc.state.cards.get("c1"), card("Write docs"));
    a.doc.state.loose.set("x", { y: 1 });
    assert.equal(a.doc.state.loose.update("x", { y: undefined, z: 2 }), true);
  });

  it("checks the merged value against the payload schema", () => {
    const { writer } = setup();
    const a = writer();
    assert.throws(() => a.doc.state.cards.update("c1", { column: "done" }), PayloadValidationError);
    assert.deepEqual(a.doc.state.cards.get("c1"), card("Write docs"));
    assert.equal(a.outbox.length, 0);
    assert.equal(a.doc.state.cards.update("c1", { column: "done", assignee: "ana" }), true);
  });

  it("stores the validated object and preserves writes made during validation", () => {
    let onValidate: ((input: unknown) => void) | undefined;
    const payload: PayloadSchema<Card> = { "~standard": { ...cardSchema["~standard"], validate(input) {
      const run = onValidate;
      onValidate = undefined;
      run?.(input);
      return cardSchema["~standard"].validate(input);
    } } };
    const doc = createClient(defineDocument({ cards: map(payload) }), { clientId: "c", onBatch() {} });
    const { cards } = doc.state;
    cards.set("a", card("First"));
    let checked: unknown;
    onValidate = (input) => { checked = input; cards.set("b", card("Second")); };
    assert.equal(cards.update("a", { title: "Updated" }), true);
    assert.equal(cards.get("a"), checked);
    assert.deepEqual(cards.get("b"), card("Second"));

    onValidate = () => { cards.set("a", card("Replacement")); };
    assert.equal(cards.update("a", { note: "stale" }), false);
    assert.deepEqual(cards.get("a"), card("Replacement"));
    assert.deepEqual(doc.checkpoint().pendingBatches.flatMap(batch => batch.operations.map(op => op.type)),
      ["map/set", "map/set", "map/update", "map/set"]);
  });

  it("keeps __proto__ as an ordinary field", () => {
    const { writer, read } = setup();
    const a = writer();
    a.doc.state.loose.set("x", {});
    const fields: unknown = JSON.parse('{"__proto__":{"polluted":true}}');
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse makes "__proto__" an own field.
    a.doc.state.loose.update("x", fields as Record<string, JsonValue>);
    a.send();
    a.send();
    const value = read().loose.get("x")!;
    assert.deepEqual(Object.keys(value), ["__proto__"]);
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("reports a set change to observers", () => {
    const { writer } = setup();
    const a = writer();
    const changes: unknown[] = [];
    a.doc.state.cards.observe((event) => { changes.push(...event.changes); });
    a.doc.state.cards.update("c1", { title: "Write more docs" });
    assert.deepEqual(changes, [{ type: "set", key: "c1", value: card("Write more docs"), previous: card("Write docs") }]);
  });

  it("travels on the wire, and the decoder refuses malformed updates", () => {
    const { writer } = setup();
    const a = writer();
    a.doc.state.cards.update("c1", { title: "T", note: undefined }, { expect: { assignee: null } });
    const sent = { ...a.outbox[0]! };
    assert.deepEqual(decodeClientBatch(Board, sent), a.outbox[0]);
    const bad = (operation: Record<string, unknown>) => () =>
      decodeClientBatch(Board, { ...sent, operations: [{ type: "map/update", path: "cards", key: "c1", fields: {}, ...operation }] });
    assert.throws(bad({}), WireDecodeError);
    assert.throws(bad({ fields: { title: "T" }, remove: ["title"] }),
      (error) => error instanceof WireDecodeError && error.path === "/operations/0/remove" && /both set and removed/.test(error.message));
    assert.throws(bad({ fields: { title: "T" }, remove: ["note", "note"] }), /repeat/);
    assert.throws(bad({ fields: { title: "T" }, remove: [] }), /empty/);
    assert.throws(bad({ fields: { title: "T" }, expect: { note: "x" }, expectMissing: ["note"] }),
      (error) => error instanceof WireDecodeError && error.path === "/operations/0/expectMissing" && /expected and missing/.test(error.message));
    assert.throws(bad({ fields: [] }), WireDecodeError);
    assert.throws(bad({ fields: { title: "T" }, extra: 1 }), /not allowed/);
    assert.throws(bad({ path: "order", fields: { title: "T" } }), WireDecodeError);
  });

  it("keeps a pending update in a client checkpoint", () => {
    const { server, writer } = setup();
    const a = writer();
    a.doc.state.cards.update("c1", { title: "Offline" });
    const restored = createClient(Board, { clientId: a.doc.clientId, checkpoint: decodeClientCheckpoint(Board, JSON.parse(JSON.stringify(a.doc.checkpoint()))), onBatch() {} });
    assert.equal(restored.state.cards.get("c1")?.title, "Offline");
    assert.equal(server.receive(a.outbox.shift()!).commit.operations.length, 1);
  });

  it("works in server.write(), is shown to a resolver, and restores from the log", () => {
    const seen: string[] = [];
    const entries: ServerLogEntry<Shape>[] = [];
    const server = createServer(Board, { resolve({ batch }) {
      seen.push(...batch.operations.map((operation) => operation.type));
      return batch.operations;
    } });
    server.on("entry", (entry) => { entries.push(entry); });
    server.write((state) => { state.cards.set("c1", card("Plan")); });
    const { value } = server.write((state) => state.cards.update("c1", { column: "doing" }));
    assert.equal(value, true);
    const outbox: Batch[] = [];
    const a = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    a.state.cards.update("c1", { title: "Plan it" });
    server.receive(outbox.shift()!);
    assert.deepEqual(seen, ["map/update"]);
    const restored = createServer(Board, { log: entries });
    assert.deepEqual(restored.snapshot(), server.snapshot());
    assert.deepEqual(restored.snapshot().data.cards, { c1: card("Plan it", { column: "doing" }) });
  });
});

describe("applyMapUpdate()", () => {
  it("computes the value an update leaves, as the server does, or undefined if it does not apply", () => {
    const update = { type: "map/update", path: "cards", key: "c1", fields: { title: "New", owner: "ana" }, remove: ["note"],
      expect: { column: "todo" } } as const;
    assert.deepEqual(applyMapUpdate({ title: "Old", column: "todo", note: "x" }, update), { title: "New", column: "todo", owner: "ana" });
    assert.deepEqual(Object.keys(applyMapUpdate({ title: "Old", column: "todo" }, update)!), ["title", "column", "owner"]);
    assert.equal(applyMapUpdate({ title: "Old", column: "done" }, update), undefined);
    assert.equal(applyMapUpdate(undefined, update), undefined);
    assert.equal(applyMapUpdate("text", update), undefined);
  });

  it("rejects contradictory fields before checking whether the update applies", () => {
    const update = { type: "map/update", path: "cards", key: "c1", fields: { title: "New" }, expect: { column: "todo" } } as const;
    for (const current of [undefined, "text", { title: "Old", column: "todo" }, { column: "todo" }, { column: "done" }] as const) {
      assert.throws(() => applyMapUpdate(current, { ...update, remove: ["title"] }), { name: "TypeError", message: /both set and removed: title/ });
      assert.throws(() => applyMapUpdate(current, { ...update, expectMissing: ["column"] }), { name: "TypeError", message: /both expected and missing: column/ });
    }
  });

  it("uses own fields and lets a field be checked before removal", () => {
    for (const field of ["toString", "constructor", "__proto__"]) {
      const fields = { [field]: "value" };
      const update = { type: "map/update", path: "loose", key: "x", fields: {}, remove: [field] } as const;
      assert.deepEqual(applyMapUpdate(fields, { ...update, expect: fields }), {});
      assert.deepEqual(applyMapUpdate({}, { ...update, expectMissing: [field] }), {});
      assert.throws(() => applyMapUpdate(fields, { ...update, fields }), TypeError);
      assert.throws(() => applyMapUpdate({}, { ...update, expect: fields, expectMissing: [field] }), TypeError);
    }
  });
});

describe("contradictory typed Map operations", () => {
  const update = { type: "map/update", path: "cards", key: "c1", fields: { title: "New" } } as const;
  const invalid = { ...update, remove: ["title"] } as const;
  const set = { type: "map/set", path: "tags", key: "c1", value: "updated" } as const;

  for (const boundary of ["receive", "reject", "resolver"] as const) {
    it(`keeps server state and receipts atomic at the ${boundary} boundary`, () => {
      let resolutions = 0;
      let transform = boundary === "resolver";
      const server = createServer(Board, { resolve({ batch }) {
        resolutions++;
        return transform ? [set, invalid] : batch.operations;
      } });
      const clientId = server.openClient();
      server.write((state) => state.cards.set("c1", card("Old")));
      const checkpoint = server.checkpoint();
      const entries: ServerLogEntry<Shape>[] = [];
      server.on("entry", (entry) => { entries.push(entry); });
      const batch: Batch = { clientId, seq: 1, baseSeq: 0, operations: [set, transform ? update : invalid] };

      assert.throws(() => boundary === "reject" ? server.reject(batch) : server.receive(batch),
        { name: "TypeError", message: /both set and removed: title/ });
      assert.deepEqual(server.checkpoint(), checkpoint);
      assert.deepEqual(server.commitsSince(checkpoint.snapshot.serverSeq), []);
      assert.deepEqual(entries, []);
      assert.equal(resolutions, boundary === "resolver" ? 1 : 0);

      transform = false;
      const corrected = { ...batch, operations: [set, update] };
      const receipt = boundary === "reject" ? server.reject(corrected) : server.receive(corrected);
      assert.equal(receipt.commit.serverSeq, checkpoint.snapshot.serverSeq + 1);
      assert.equal(receipt.commit.operations.length, boundary === "reject" ? 0 : 2);
      assert.deepEqual(server.receive(corrected), { commit: receipt.commit, replayed: true });
      const restored = createServer(Board, { checkpoint: decodeServerCheckpoint(Board, JSON.parse(JSON.stringify(server.checkpoint()))) });
      assert.deepEqual(restored.checkpoint(), server.checkpoint());
    });
  }

  it("rejects an invalid authoritative commit without applying earlier operations or clearing pending work", () => {
    const { server, writer } = setup();
    const a = writer(), b = writer();
    a.doc.state.cards.update("c1", { note: "local" });
    b.doc.state.tags.set("c1", "peer");
    const { commit } = b.send();
    const checkpoint = a.doc.checkpoint();
    let changes = 0;
    a.doc.on("change", () => { changes++; });
    a.doc.state.tags.observe(() => { changes++; });

    assert.throws(() => a.doc.receive({ ...commit, operations: [...commit.operations, invalid] }),
      { name: "TypeError", message: /both set and removed: title/ });
    assert.deepEqual(a.doc.checkpoint(), checkpoint);
    assert.equal(a.doc.state.tags.has("c1"), false);
    assert.equal(a.doc.state.cards.get("c1")?.note, "local");
    assert.equal(changes, 0);

    a.doc.receive(commit);
    assert.equal(a.doc.state.tags.get("c1"), "peer");
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1);
    a.doc.receive(server.receive(a.outbox[0]!).commit);
    assert.equal(a.doc.checkpoint().pendingBatches.length, 0);
  });
});

describe("an update the server can no longer apply", () => {
  it("rejects the whole batch when the key was deleted", async () => {
    const { writer, read } = setup();
    const a = writer(), b = writer();
    a.doc.transact(() => {
      a.doc.state.cards.update("c1", { title: "Renamed" });
      a.doc.state.tags.set("c1", "renamed");
    });
    b.doc.state.cards.delete("c1");
    const deleted = b.send().commit;
    a.doc.receive(deleted);
    // Before the server answers, the writer no longer shows a batch the server will reject.
    assert.equal(a.doc.state.cards.has("c1"), false);
    assert.equal(a.doc.state.tags.has("c1"), false);
    const { batch, commit } = a.send();
    assert.deepEqual(commit.operations, []);
    const outcome = a.doc.settled(batch);
    a.doc.receive(commit);
    assert.equal((await outcome).status, "rejected");
    assert.equal(read().cards.has("c1"), false);
    assert.equal(read().tags.has("c1"), false);
  });

  it("rejects the batch when the merged value fails the payload schema", () => {
    const { writer, read } = setup();
    const a = writer();
    a.doc.state.cards.update("c1", { assignee: "ana" });
    a.send();
    const b = writer(), c = writer();
    b.doc.state.cards.update("c1", { column: "done" }); // Valid here, with Ana assigned.
    c.doc.state.cards.update("c1", { assignee: null }); // Valid here, in "todo".
    assert.equal(c.send().commit.operations.length, 1);
    // B's "done" was valid only alongside the assignee C has since removed.
    assert.deepEqual(b.send().commit.operations, []);
    assert.deepEqual(read().cards.get("c1"), card("Write docs"));
  });
});

describe("expect", () => {
  it("applies only while the expected fields hold, here and on the server", () => {
    const { writer, read } = setup();
    const a = writer(), b = writer();
    assert.equal(a.doc.state.cards.update("c1", { assignee: "ana" }, { expect: { assignee: null } }), true);
    assert.equal(b.doc.state.cards.update("c1", { assignee: "ben" }, { expect: { assignee: null } }), true);
    assert.equal(a.send().commit.operations.length, 1);
    assert.deepEqual(b.send().commit.operations, []);
    assert.equal(read().cards.get("c1")?.assignee, "ana");
    // Here, the expectation no longer holds: nothing is recorded.
    const c = writer();
    assert.equal(c.doc.state.cards.update("c1", { assignee: "cy" }, { expect: { assignee: null } }), false);
    assert.equal(c.outbox.length, 0);
  });

  it("treats an undefined expectation as a field that must be absent, and allows an update that only expects", () => {
    const { writer, read } = setup();
    const a = writer(), b = writer();
    a.doc.transact(() => {
      a.doc.state.cards.update("c1", {}, { expect: { note: undefined } });
      a.doc.state.order.push("c1");
    });
    b.doc.state.cards.update("c1", { note: "taken" });
    b.send();
    assert.deepEqual(a.send().commit.operations, []);
    assert.deepEqual(read().order.toArray(), []);
  });
});

describe("undoing an update", () => {
  /** A and B start from the seeded card; every commit reaches both. */
  function pair() {
    const { writer, read } = setup();
    const a = writer(), b = writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    const sync = (from: { send: () => { commit: Parameters<typeof a.doc.receive>[0] }; outbox: Batch[] }) => {
      while (from.outbox.length > 0) {
        const { commit } = from.send();
        a.doc.receive(commit);
        b.doc.receive(commit);
      }
    };
    return { a, b, history, sync, read };
  }

  it("reverts only the fields it changed, keeping another writer's change to another field", () => {
    const { a, b, history, sync, read } = pair();
    a.doc.state.cards.update("c1", { title: "Renamed", note: "new" });
    sync(a);
    b.doc.state.cards.update("c1", { column: "doing" });
    sync(b);
    assert.equal(history.undo(), true);
    sync(a);
    assert.deepEqual(read().cards.get("c1"), card("Write docs", { column: "doing" }));
    assert.deepEqual(a.doc.state.cards.get("c1"), read().cards.get("c1"));
    assert.equal(history.redo(), true);
    sync(a);
    assert.deepEqual(read().cards.get("c1"), card("Renamed", { column: "doing", note: "new" }));
  });

  it("leaves a field that someone else changed since", () => {
    const { a, b, history, sync, read } = pair();
    a.doc.state.cards.update("c1", { title: "Renamed", note: "new" });
    sync(a);
    b.doc.state.cards.update("c1", { title: "Theirs" });
    sync(b);
    assert.equal(history.undo(), true);
    sync(a);
    assert.deepEqual(read().cards.get("c1"), card("Theirs"));
  });

  it("skips a revert the payload schema would refuse", () => {
    const { a, b, history, sync, read } = pair();
    a.doc.state.cards.update("c1", { assignee: "ana" });
    sync(a);
    b.doc.state.cards.update("c1", { column: "done" });
    sync(b);
    // Removing the assignee now would leave a done card without one.
    assert.equal(history.undo(), false);
    assert.deepEqual(read().cards.get("c1"), card("Write docs", { column: "done", assignee: "ana" }));
  });
});
