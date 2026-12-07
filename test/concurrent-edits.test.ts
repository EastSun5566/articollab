// What a server policy can know about the edits a batch's writer had not seen: the batch says the
// last commit its writer had applied (`baseSeq`), and the resolver gets the commits after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientBatch, decodeClientCheckpoint, defineDocument, list, map, text,
  WireDecodeError, type ClientBatch, type DocumentOperation,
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
