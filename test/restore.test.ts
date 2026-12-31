import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, counterMap, createClient, createServer, decodeClientBatch, decodeServerCommit, defineDocument, list, map, restoreSnapshot, text, value,
  WireDecodeError, type ClientBatch, type DocumentOperation, type ServerResolver,
} from "@articollab/core";
import { ListState } from "../packages/core/dist/list.js";
import { TextState } from "../packages/core/dist/text.js";
import { restoreFrom } from "@articollab/core/adapter";

const Board = defineDocument({
  title: value(""),
  likes: counter(),
  votes: counterMap(),
  tags: map<string>(),
  items: list<string>(),
  body: text({ marks: { bold: { expand: "after" }, toString: { expand: "none" }, ["__proto__"]: { expand: "none" } },
    blocks: { heading: {}, constructor: {} }, embeds: { image: {} } }),
});
type Shape = typeof Board.definition;
const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

function network(resolve?: ServerResolver<Shape>) {
  const server = createServer(Board, resolve === undefined ? {} : { resolve });
  const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
  const writer = () => {
    const doc = createClient(Board, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    let seen = 0;
    return { doc, receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } } };
  };
  const a = writer(), b = writer();
  const deliver = () => { for (const batch of outbox.splice(0)) server.receive(batch); a.receive(); b.receive(); };
  return { server, a: a.doc, b: b.doc, deliver, outbox };
}

const types = (batch: ClientBatch<DocumentOperation<Shape>> | undefined) => batch?.operations.map((operation) => operation.type) ?? [];

describe("restoreSnapshot", () => {
  it("restores Counter and CounterMap across zero in one batch of safe additions", () => {
    const { server, a, b, deliver, outbox } = network();
    const max = Number.MAX_SAFE_INTEGER;
    const add = (delta: number) => { a.state.likes.add(delta); a.state.votes.add("card", delta); };
    a.transact(() => { add(1 - max); });
    deliver();
    const version = server.snapshot();
    a.transact(() => { add(max); add(max - 1); });
    deliver();
    restoreSnapshot(a, wire(version));
    assert.equal(outbox.length, 1);
    const { commit } = server.receive(decodeClientBatch(Board, wire(outbox.shift())));
    assert.deepEqual(commit.operations.map((op) => "delta" in op ? op.delta : undefined),
      [-max, 1 - max, -max, 1 - max]);
    const decoded = decodeServerCommit(Board, wire(commit));
    for (const doc of [a, b]) {
      doc.receive(decoded);
      assert.deepEqual([doc.state.likes.value, doc.state.votes.get("card")], [1 - max, 1 - max]);
    }
  });

  it("restores absent formatting keys without reading inherited properties", () => {
    const { server, a, b, deliver, outbox } = network();
    a.state.body.insert(0, "Line");
    deliver();
    const plain = server.snapshot();
    a.transact(() => {
      a.state.body.format(0, 4, "toString", true);
      a.state.body.format(0, 4, "__proto__", { level: 1 });
      a.state.body.formatBlocks(0, 0, "constructor", 2);
    });
    deliver();
    const formatted = server.snapshot();
    for (const version of [plain, formatted]) {
      restoreSnapshot(a, wire(version));
      assert.equal(outbox.length, 1);
      const batch = decodeClientBatch(Board, wire(outbox.shift()));
      const { commit } = server.receive(batch);
      const decoded = decodeServerCommit(Board, wire(commit));
      assert.equal(decoded.operations.length, 3);
      a.receive(decoded);
      b.receive(decoded);
      if (version === plain) {
        assert.ok(decoded.operations.every((op) => (op.type === "text/mark" || op.type === "text/block") && op.value === null));
        assert.deepEqual(b.state.body.toDelta(), [{ insert: "Line" }]);
        assert.deepEqual(b.state.body.blockAt(0), {});
      } else {
        assert.deepEqual(b.state.body.toDelta(), [{ insert: "Line", attributes: { toString: true, ["__proto__"]: { level: 1 } } }]);
        assert.deepEqual(b.state.body.blockAt(0), { constructor: 2 });
      }
    }
  });

  it("restores values, counters, counter maps and maps with as few operations as differ", () => {
    const { server, a, deliver } = network();
    a.transact(() => {
      a.state.title.value = "Plan";
      a.state.likes.add(3);
      a.state.votes.add("x", 2);
      a.state.tags.set("p", "one");
    });
    deliver();
    const version = server.snapshot();
    a.transact(() => {
      a.state.title.value = "Changed";
      a.state.likes.add(4);
      a.state.votes.add("x", 1);
      a.state.votes.add("y", 5);
      a.state.tags.set("p", "two");
      a.state.tags.set("q", "new");
    });
    deliver();
    const { batch } = a.track(() => { restoreSnapshot(a, version); });
    assert.deepEqual(types(batch).toSorted(), ["counter/add", "counterMap/add", "counterMap/add", "map/delete", "map/set", "value/set"].toSorted());
    assert.equal(a.state.title.value, "Plan");
    assert.equal(a.state.likes.value, 3);
    assert.deepEqual(a.state.votes.toObject(), { x: 2 });
    assert.deepEqual([...a.state.tags.entries()], [["p", "one"]]);
  });

  it("sends nothing when the document already reads as the snapshot", () => {
    const { server, a, deliver } = network();
    a.state.items.push("x");
    a.state.body.insert(0, "Hello");
    deliver();
    const { batch } = a.track(() => { restoreSnapshot(a, server.snapshot()); });
    assert.equal(batch, undefined);
  });

  it("keeps List elements, moves the fewest, and inserts deleted ones again", () => {
    const { server, a, deliver } = network();
    for (const item of ["a", "b", "c", "d", "e"]) a.state.items.push(item);
    deliver();
    const version = server.snapshot();
    a.state.items.move(4, 0); // e a b c d
    a.state.items.set(1, "A");
    a.state.items.delete(3); // e A b d
    a.state.items.push("f");
    deliver();
    // A snapshot kept as JSON, as an application stores it.
    const { batch } = a.track(() => { restoreSnapshot(a, JSON.parse(JSON.stringify(version))); });
    assert.deepEqual(a.state.items.toArray(), ["a", "b", "c", "d", "e"]);
    // One move (e back to the end), one set (A), one insert (c again), one delete (f).
    assert.deepEqual(types(batch).toSorted(), ["list/delete", "list/insert", "list/move", "list/set"]);
  });

  it("restores a Text's characters, marks, paragraphs and embeds, keeping unchanged text in place", () => {
    const { server, a, b, deliver } = network();
    a.state.body.insert(0, "Title\nHello world");
    a.state.body.formatBlocks(0, 0, "heading", 1);
    a.state.body.format(6, 5, "bold", true);
    a.state.body.insertEmbed(17, "image", "a.png");
    deliver();
    const version = server.snapshot();
    const expected = JSON.stringify([a.state.body.toDelta(), a.state.body.blocks()]);
    a.state.body.delete(6, 6); // "Title\nworld" and the image
    a.state.body.format(6, 5, "bold", true);
    a.state.body.formatBlocks(0, 0, "heading", null);
    a.state.body.setEmbed(11, "b.png");
    a.state.body.insert(0, "Draft: ");
    deliver();
    // B's caret bound to the start of "world", which both versions hold.
    const caret = b.state.body.cursorAt(13, "right");
    restoreSnapshot(a, version);
    deliver();
    assert.equal(JSON.stringify([b.state.body.toDelta(), b.state.body.blocks()]), expected);
    assert.equal(b.state.body.cursorIndex(caret), 12, "the caret stays before world");
  });

  it("merges with another writer's concurrent edits, in the server's order", () => {
    const { server, a, b, deliver } = network();
    a.state.body.insert(0, "one two");
    deliver();
    const version = server.snapshot();
    a.state.body.insert(7, " three");
    deliver();
    b.state.body.insert(0, ">> "); // Not yet delivered when A restores.
    restoreSnapshot(a, version);
    deliver();
    assert.equal(a.state.body.toString(), ">> one two");
    assert.equal(b.state.body.toString(), ">> one two");
  });

  it("is checked by the server's resolve like any other change", () => {
    // A policy that keeps every title from being cleared.
    const { server, a, deliver } = network(({ batch }) => batch.operations.filter((operation) =>
      operation.type !== "value/set" || operation.value !== ""));
    const version = server.snapshot();
    a.state.title.value = "Kept";
    deliver();
    restoreSnapshot(a, version);
    deliver();
    assert.equal(a.state.title.value, "Kept");
  });

  it("leaves local work untouched when a version is missing a collection", () => {
    const { a, server, outbox } = network();
    const { title: _title, ...data } = server.snapshot().data;
    a.state.title.value = "Named";
    a.state.body.insert(0, "Draft");
    const before = a.checkpoint();
    assert.throws(() => restoreSnapshot(a, { serverSeq: 0, data }), WireDecodeError);
    assert.deepEqual(a.checkpoint(), before);
    assert.equal(outbox.length, 2);
  });

  it("refuses a snapshot of another schema and an object that is not a client", () => {
    const { a } = network();
    const Other = defineDocument({ count: value(0) });
    const other = createServer(Other).snapshot();
    assert.throws(() => { restoreSnapshot(a, other); }, WireDecodeError);
    assert.throws(() => { restoreFrom(a, createClient(Other, { clientId: "o", snapshot: other, onBatch() {} })); }, TypeError);
    assert.throws(() => { restoreSnapshot({ state: {} } as unknown as typeof a, createServer(Board).snapshot()); }, TypeError); // oxlint-disable-line typescript/no-unsafe-type-assertion -- Not a client on purpose.
  });

  it("reads each List and Text once, not again for every element it moves or formats", (t) => {
    const { server, a, deliver } = network();
    const size = 400;
    a.transact(() => { for (let index = 0; index < size; index++) a.state.items.push(String(index)); });
    a.state.body.insert(0, "x".repeat(size * 5));
    for (let index = 0; index < size * 5; index += 20) a.state.body.format(index, 10, "bold", true);
    deliver();
    const version = server.snapshot();
    // Reverse the List and remove every mark.
    a.transact(() => { for (let index = 0; index < size - 1; index++) a.state.items.move(size - 1, index); });
    a.state.body.format(0, size * 5, "bold", null);
    deliver();
    const logical = t.mock.method(ListState.prototype, "logicalAt");
    const attributes = t.mock.method(TextState.prototype, "attributesAt");
    restoreSnapshot(a, version);
    assert.deepEqual(a.state.items.toArray(), Array.from({ length: size }, (_, index) => String(index)));
    assert.equal(JSON.stringify(a.state.body.toDelta()), JSON.stringify(createClient(Board, { clientId: "v", snapshot: version, onBatch() {} }).state.body.toDelta()));
    assert.ok(logical.mock.callCount() <= 6 * size, `List reads: ${logical.mock.callCount()}`);
    assert.ok(attributes.mock.callCount() <= 10, `Text attribute reads: ${attributes.mock.callCount()}`);
  });
});
