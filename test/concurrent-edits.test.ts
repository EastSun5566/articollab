// What a server policy can know about the edits a batch's writer had not seen: the batch says the
// last commit its writer had applied (`baseSeq`), and the resolver gets the commits after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientBatch, decodeClientCheckpoint, defineDocument, list, map, text,
  WireDecodeError, type ClientBatch, type ConcurrentChanges, type DocumentOperation,
} from "@articollab/core";

const Doc = defineDocument({ body: text(), items: list<string>(), owners: map<string>() });
type Shape = typeof Doc.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

function writer(server: ReturnType<typeof createServer<Shape>>) {
  const outbox: Batch[] = [];
  const doc = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  const receive = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
  return { doc, outbox, receive, send: () => server.receive(outbox.shift()!) };
}

describe("batch.baseSeq", () => {
  it("is the last commit the writer had applied when it made the batch", () => {
    const server = createServer(Doc);
    const a = writer(server), b = writer(server);
    a.doc.state.items.push("one");
    assert.equal(a.outbox[0]!.baseSeq, 0);
    a.send();
    b.doc.state.items.push("two");
    assert.equal(b.outbox[0]!.baseSeq, 0);
    b.receive();
    b.doc.state.items.push("three");
    assert.equal(b.outbox[1]!.baseSeq, 1);
  });

  it("stays what the writer had seen through a checkpoint, a rebase and a reconnect", () => {
    const server = createServer(Doc);
    const a = writer(server), b = writer(server);
    a.doc.state.items.push("one");
    a.send();
    b.doc.state.items.push("offline");
    const saved = JSON.parse(JSON.stringify(b.doc.checkpoint())) as unknown;
    const restored = createClient(Doc, { checkpoint: decodeClientCheckpoint(Doc, saved), onBatch() {}, clientId: b.doc.clientId });
    assert.equal(restored.checkpoint().pendingBatches[0]!.baseSeq, 0);
    restored.rebase(server.snapshot(), 0);
    assert.equal(restored.checkpoint().pendingBatches[0]!.baseSeq, 0);
    restored.state.items.push("after");
    assert.equal(restored.checkpoint().pendingBatches[1]!.baseSeq, 1);
  });

  it("decodes, and an invalid value is refused", () => {
    const operations = [{ type: "map/delete", path: "owners", key: "x" }];
    const batch = { clientId: "client-1", seq: 1, operations, baseSeq: 3 };
    assert.equal(decodeClientBatch(Doc, batch).baseSeq, 3);
    assert.equal(decodeClientBatch(Doc, { ...batch, baseSeq: 0 }).baseSeq, 0);
    assert.equal(decodeClientBatch(Doc, { clientId: "client-1", seq: 1, operations }).baseSeq, undefined);
    for (const baseSeq of [-1, 1.5, "3", null]) {
      assert.throws(() => decodeClientBatch(Doc, { ...batch, baseSeq }), WireDecodeError, String(baseSeq));
    }
  });

  it("is refused by the server when it is past the server's last commit", () => {
    const server = createServer(Doc);
    const a = writer(server);
    a.doc.state.items.push("one");
    assert.throws(() => server.receive({ ...a.outbox[0]!, baseSeq: 1 }), RangeError);
    // Nothing was applied, so the writer can send its real batch.
    assert.equal(a.send().commit.serverSeq, 1);
  });
});

describe("the resolver's concurrent changes", () => {
  /** A server that keeps what `concurrent` held for each batch it resolved. */
  function watching(options: { maxHistory?: number } = {}) {
    const seen: (ConcurrentChanges<Shape> | null)[] = [];
    const server = createServer(Doc, { ...options, resolve({ batch, concurrent }) { seen.push(concurrent); return batch.operations; } });
    return { server, seen };
  }

  it("are the commits other writers made after the batch's baseSeq", () => {
    const { server, seen } = watching();
    const a = writer(server), b = writer(server);
    a.doc.state.items.push("a1");
    a.send();
    b.doc.state.items.push("b1");
    b.doc.state.items.push("b2");
    a.doc.state.items.push("a2");
    a.send();
    // b's batches were both made after seeing nothing: a's two commits were concurrent with them,
    // and b's own first commit is not concurrent with its second.
    b.send();
    b.send();
    assert.deepEqual(seen.map((changes) => changes?.commits.map((commit) => commit.serverSeq)), [[], [], [1, 2], [1, 2]]);
  });

  it("include the server's own writes", () => {
    const { server, seen } = watching();
    const a = writer(server);
    a.doc.state.owners.set("x", "a");
    server.write((state) => { state.owners.set("x", "server"); });
    a.send();
    assert.deepEqual(seen[0]?.commits.map((commit) => commit.serverSeq), [1]);
    assert.deepEqual([...seen[0]?.keys("owners") ?? []], ["x"]);
  });

  it("are null for a batch without baseSeq, from an older writer", () => {
    const { server, seen } = watching();
    const a = writer(server);
    a.doc.state.items.push("one");
    const { baseSeq: _, ...older } = a.outbox.shift()!;
    server.receive(older);
    assert.deepEqual(seen, [null]);
  });

  it("are null when the server no longer keeps commits that old", () => {
    const { server, seen } = watching({ maxHistory: 2 });
    const a = writer(server), b = writer(server);
    for (const item of ["one", "two", "three"]) { a.doc.state.items.push(item); a.send(); }
    b.doc.state.items.push("late");
    b.send();
    assert.equal(seen.at(-1), null);
  });

  it("stay as they were for the batch when read after later commits", () => {
    let kept: { readonly concurrent: ConcurrentChanges<Shape> | null } | undefined;
    const server = createServer(Doc, { resolve(context) { kept ??= context; return context.batch.operations; } });
    const a = writer(server), b = writer(server);
    a.doc.state.items.push("one");
    b.doc.state.items.push("two");
    a.send();
    b.send();
    assert.deepEqual(kept!.concurrent?.commits, []);
  });

  it("say which Map keys and which List and Text elements were changed", () => {
    const { server, seen } = watching();
    const a = writer(server), b = writer(server);
    a.doc.transact(() => { a.doc.state.body.insert(0, "color"); a.doc.state.items.push("keep"); a.doc.state.items.push("drop"); a.doc.state.owners.set("x", "a"); });
    a.send();
    b.receive();
    const [o, r] = [b.doc.state.body.cursorAt(1, "right").anchor!, b.doc.state.body.cursorAt(4, "right").anchor!];
    const [keep, drop] = [b.doc.state.items.cursorAt(0, "right").anchor!, b.doc.state.items.cursorAt(1, "right").anchor!];
    a.doc.transact(() => {
      a.doc.state.body.delete(1, 3);
      a.doc.state.body.insert(0, "the ");
      a.doc.state.items.delete(1);
      a.doc.state.owners.delete("x");
      a.doc.state.owners.set("y", "a");
    });
    a.send();
    b.doc.state.items.push("b");
    b.send();
    const changes = seen.at(-1)!;
    assert.deepEqual([...changes.keys("owners")].sort(), ["x", "y"]);
    assert.deepEqual([...changes.keys("items")], []);
    assert.equal(changes.deleted("body", o), true);
    assert.equal(changes.deleted("body", r), false);
    assert.equal(changes.inserted("body", o), false);
    assert.equal(changes.deleted("items", drop), true);
    assert.equal(changes.deleted("items", keep), false);
    const inserted = a.doc.state.body.cursorAt(2, "right").anchor!;
    assert.equal(changes.inserted("body", inserted), true);
  });
});
