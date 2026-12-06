import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineDocument, list, text, value,
  type ChangeEvent, type ClientBatch, type DocumentOperation, type ServerResolver,
} from "@articollab/core";

const Note = defineDocument({ title: value(""), items: list<string>(), body: text() });
type Shape = typeof Note.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

/**
 * A server that keeps only `maxHistory` commits, and writers whose batches wait in an outbox. A
 * writer that is "offline" neither sends nor receives.
 */
function network(maxHistory: number, resolve?: ServerResolver<Shape>) {
  const server = createServer(Note, { maxHistory, ...(resolve === undefined ? {} : { resolve }) });
  const writer = () => {
    const outbox: Batch[] = [];
    const clientId = server.openClient();
    const doc = createClient(Note, { clientId, snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return {
      clientId, doc, outbox,
      /** Sends the queued batches; the server processes them, but this writer hears nothing back. */
      send() { for (const batch of outbox.splice(0)) server.receive(batch); },
      /** Catches up, or returns false when history no longer reaches this writer. */
      receive() {
        const commits = server.commitsSince(doc.checkpoint().snapshot.serverSeq);
        if (commits === null) return false;
        for (const commit of commits) doc.receive(commit);
        return true;
      },
      /** What `connectSync` does after a gap: rebase onto the server's snapshot and session progress. */
      rebase() {
        const session = server.listClients().find((each) => each.clientId === clientId)!;
        doc.rebase(server.snapshot(), session.lastSeq);
      },
      sync() { this.send(); return this.receive(); },
    };
  };
  return { server, writer };
}

const view = (doc: ReturnType<ReturnType<typeof network>["writer"]>["doc"]) =>
  JSON.stringify([doc.state.title.value, doc.state.items.toArray(), doc.state.body.toString()]);

/** B types `count` characters, one batch each, so history moves on. */
function typeAway(b: ReturnType<ReturnType<typeof network>["writer"]>, count: number) {
  for (let index = 0; index < count; index++) { b.doc.state.body.insert(b.doc.state.body.length, "."); b.sync(); }
}

describe("doc.rebase", () => {
  it("replays edits the server has not seen on top of a newer snapshot, then converges", () => {
    const { server, writer } = network(5);
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "Hello"); a.sync(); b.receive();
    // A goes offline and edits.
    a.doc.state.body.insert(5, " world");
    a.doc.state.items.push("offline");
    typeAway(b, 10);
    assert.equal(a.receive(), false, "history no longer reaches A");
    const events: ChangeEvent<DocumentOperation<Shape>>[] = [];
    a.doc.on("change", (event) => { events.push(event); });
    a.rebase();
    assert.deepEqual(events, [{ origin: "rebase", serverSeq: server.snapshot().serverSeq }]);
    assert.equal(a.doc.state.body.toString(), "Hello world..........");
    assert.equal(a.outbox.length, 2, "its own batches are still queued");
    assert.equal(a.sync(), true);
    b.receive();
    assert.equal(view(a.doc), view(b.doc));
    assert.equal(view(b.doc), JSON.stringify(["", ["offline"], "Hello world.........."]));
  });

  it("drops the batches the server already processed, so nothing is applied twice", () => {
    const { writer } = network(3);
    const a = writer(), b = writer();
    a.doc.state.items.push("one");
    a.doc.state.items.push("two");
    a.send(); // The server processes both, but A never hears back.
    a.doc.state.items.push("three");
    typeAway(b, 6);
    assert.equal(a.receive(), false);
    a.rebase();
    assert.deepEqual(a.doc.state.items.toArray(), ["one", "two", "three"]);
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1, "only the unsent batch is still pending");
    a.sync(); b.receive();
    assert.deepEqual(b.doc.state.items.toArray(), ["one", "two", "three"]);
  });

  it("settles the batches it drops as unknown, and the rest when they are acknowledged", { timeout: 5000 }, async () => {
    const { writer } = network(3);
    const a = writer(), b = writer();
    const first = a.doc.track(() => a.doc.state.items.push("one"));
    a.doc.state.items.push("two");
    const second = a.doc.settled(a.outbox[1]!);
    a.send(); // The server processes both, but A never hears back.
    const unsent = a.doc.track(() => a.doc.state.items.push("three"));
    typeAway(b, 6);
    assert.equal(a.receive(), false);
    a.rebase();
    for (const outcome of [await first.settled, await second]) {
      assert.equal(outcome?.status, "unknown");
      assert.equal(outcome.commit, undefined);
      assert.deepEqual([outcome.dropped, outcome.added, outcome.discarded], [[], [], []]);
      assert.ok(Object.isFrozen(outcome));
    }
    assert.equal((await first.settled)?.batch, first.batch);
    a.sync();
    const last = await unsent.settled;
    assert.equal(last?.status, "accepted");
    assert.equal(last.commit?.source.seq, 3);
  });

  it("blocks when an edit depends on one the server dropped, as after any commit", () => {
    // The server refuses items named "no".
    const { writer } = network(2, ({ batch }) => batch.operations.filter((operation) =>
      operation.type !== "list/insert" || operation.value !== "no"));
    const a = writer(), b = writer();
    a.doc.state.items.push("no");
    a.send();
    a.doc.state.items.set(0, "yes, please"); // Depends on the item the server dropped.
    typeAway(b, 4);
    assert.equal(a.receive(), false);
    a.rebase();
    assert.notEqual(a.doc.replayConflict, null);
    assert.deepEqual(a.doc.state.items.toArray(), []);
  });

  it("keeps elements both hold, so cursors and observers follow, and undo still works", () => {
    const { writer } = network(2);
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "keep this"); a.sync(); b.receive();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    const caret = a.doc.state.body.cursorAt(4);
    const changes: string[] = [];
    a.doc.state.body.observe((event) => { changes.push(JSON.stringify(event.changes)); });
    a.doc.state.body.insert(9, "!");
    b.doc.state.body.insert(0, ">> "); b.sync();
    typeAway(b, 3);
    assert.equal(a.receive(), false);
    changes.length = 0;
    a.rebase();
    assert.equal(a.doc.state.body.toString(), ">> keep this!...");
    assert.equal(a.doc.state.body.cursorIndex(caret), 7, "the caret stays after keep");
    assert.equal(changes.length, 1, "observers hear one change");
    assert.equal(history.undo(), true);
    assert.equal(a.doc.state.body.toString(), ">> keep this...");
  });

  it("refuses an older snapshot, a processed sequence out of range, and a call in a transaction, changing nothing", () => {
    const { server, writer } = network(10);
    const a = writer(), b = writer();
    const old = server.snapshot();
    b.doc.state.title.value = "Newer"; b.sync(); a.receive();
    a.doc.state.items.push("x");
    const before = JSON.stringify(a.doc.checkpoint());
    assert.throws(() => { a.doc.rebase(old, 0); }, /before this writer/);
    assert.throws(() => { a.doc.rebase(server.snapshot(), 2); }, RangeError);
    assert.throws(() => { a.doc.rebase(server.snapshot(), -1); }, RangeError);
    // @ts-expect-error A sequence is a number.
    assert.throws(() => { a.doc.rebase(server.snapshot(), "0"); }, TypeError);
    assert.throws(() => { a.doc.transact(() => { a.doc.rebase(server.snapshot(), 0); }); }, /during a transaction/);
    const other = createServer(defineDocument({ other: value(1) })).snapshot();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Another schema's snapshot, on purpose.
    assert.throws(() => { a.doc.rebase(other as unknown as typeof old, 0); });
    assert.equal(JSON.stringify(a.doc.checkpoint()), before);
    // A rebase that changes nothing visible tells no listener.
    let told = 0;
    a.doc.on("change", () => { told++; });
    a.doc.rebase(server.snapshot(), 0);
    assert.equal(told, 0);
  });
});
