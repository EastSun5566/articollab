import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createClient, createServer, type ClientBatch } from "@articollab/core";
import { notePolicy, Note, type NoteOperation, type Thread } from "../schema.js";

/** A server with the example's policy, and writers whose batches it receives at once. */
function setup() {
  const server = createServer(Note, { resolve: notePolicy });
  const writer = () => {
    const clientId = server.openClient();
    const sent: ClientBatch<NoteOperation>[] = [];
    const doc = createClient(Note, { clientId, snapshot: server.snapshot(), onBatch(batch) { sent.push(batch); } });
    return {
      clientId, doc,
      /** Sends what this writer did, and returns the operations the server kept. */
      send() { return sent.splice(0).flatMap((batch) => server.receive(batch).commit.operations); },
    };
  };
  const a = writer(), b = writer();
  a.doc.state.body.insert(0, "The meeting is on Friday.");
  a.send();
  for (const commit of server.commitsSince(0) ?? []) b.doc.receive(commit);
  const thread = (author: string): Thread => ({ range: a.doc.state.body.rangeAt(18, 6), quote: "Friday", author, createdAt: 1, resolved: false });
  return { server, a, b, thread, data: () => server.snapshot().data };
}

describe("comment rules", () => {
  it("keeps a thread and comment by their own writer, and drops one that names another", () => {
    const { a, thread, data } = setup();
    a.doc.transact(() => {
      a.doc.state.threads.set("t1", thread(a.clientId));
      a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Monday?", createdAt: 1 });
    });
    assert.equal(a.send().length, 2);
    a.doc.transact(() => {
      a.doc.state.threads.set("t2", thread("client-99"));
      a.doc.state.comments.set("c2", { thread: "t1", author: "client-99", body: "Forged", createdAt: 1 });
      a.doc.state.comments.set("c3", { thread: "missing", author: a.clientId, body: "Nowhere", createdAt: 1 });
    });
    assert.deepEqual(a.send(), []);
    assert.deepEqual(Object.keys(data().threads), ["t1"]);
    assert.deepEqual(Object.keys(data().comments), ["c1"]);
  });

  it("lets only a comment's author change or delete it, and only its text", () => {
    const { a, b, thread, data } = setup();
    a.doc.transact(() => {
      a.doc.state.threads.set("t1", thread(a.clientId));
      a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Monday?", createdAt: 1 });
    });
    a.send();
    b.doc.state.comments.set("c1", { thread: "t1", author: b.clientId, body: "Taken over", createdAt: 1 });
    b.doc.state.comments.delete("c1");
    assert.deepEqual(b.send(), []);
    a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Monday, then.", createdAt: 1 });
    a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Moved", createdAt: 2 });
    assert.equal(a.send().length, 1);
    assert.equal(data().comments.c1?.body, "Monday, then.");
  });

  it("checks a field update by the value it leaves", () => {
    const { server, a, b, thread, data } = setup();
    a.doc.transact(() => {
      a.doc.state.threads.set("t1", thread(a.clientId));
      a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Monday?", createdAt: 1 });
    });
    a.send();
    for (const commit of server.commitsSince(b.doc.checkpoint().snapshot.serverSeq) ?? []) b.doc.receive(commit);
    // Anyone resolves a thread; only the author changes a comment's text, and never its author.
    b.doc.state.threads.update("t1", { resolved: true });
    b.doc.state.comments.update("c1", { body: "Taken over" });
    b.doc.state.comments.update("c1", { author: b.clientId });
    assert.equal(b.send().length, 1);
    a.doc.state.comments.update("c1", { body: "Monday, then." });
    assert.equal(a.send().length, 1);
    assert.equal(data().threads.t1?.resolved, true);
    assert.deepEqual(data().comments.c1, { thread: "t1", author: a.clientId, body: "Monday, then.", createdAt: 1 });
  });

  it("lets anyone resolve a thread, but only its author move it or delete it, once every comment in it is theirs", () => {
    const { a, b, thread, data } = setup();
    a.doc.transact(() => {
      a.doc.state.threads.set("t1", thread(a.clientId));
      a.doc.state.comments.set("c1", { thread: "t1", author: a.clientId, body: "Monday?", createdAt: 1 });
    });
    a.send();
    b.doc.state.threads.set("t1", { ...thread(a.clientId), resolved: true });
    assert.equal(b.send().length, 1);
    assert.equal(data().threads.t1?.resolved, true);
    b.doc.state.threads.set("t1", { ...thread(a.clientId), quote: "Elsewhere" });
    b.doc.state.threads.delete("t1");
    assert.deepEqual(b.send(), []);
    b.doc.state.comments.set("c2", { thread: "t1", author: b.clientId, body: "Fine by me", createdAt: 2 });
    b.send();
    a.doc.state.threads.set("t1", { ...thread(a.clientId), range: a.doc.state.body.rangeAt(4, 7), quote: "meeting" });
    assert.equal(a.send().length, 1, "its author moves it");
    // Deleting a thread with B's comment in it is refused; deleting A's own comment is kept.
    a.doc.transact(() => { a.doc.state.comments.delete("c1"); a.doc.state.threads.delete("t1"); });
    assert.deepEqual(a.send().map(({ path }) => path), ["comments"]);
    assert.deepEqual(Object.keys(data().threads), ["t1"]);
  });

  it("drops a value that is not a thread or comment, as the payload schema does", () => {
    const { a, server } = setup();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Not a thread, on purpose.
    assert.throws(() => { a.doc.state.threads.set("t9", { quote: "x" } as unknown as Thread); }, /Expected a thread/);
    // Another program could send it anyway: the policy checks the value too.
    const batch = { clientId: a.clientId, seq: 99, baseSeq: 0, operations: [{ type: "map/set", path: "threads", key: "t9", value: { quote: "x" } }] };
    const snapshot = server.snapshot();
    const state = createClient(Note, { clientId: "reader", snapshot, onBatch() {} }).state;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A forged batch, on purpose.
    assert.deepEqual(notePolicy({ batch: batch as unknown as ClientBatch<NoteOperation>, user: undefined, snapshot, state, concurrent: null, explain() {} }), []);
  });
});
