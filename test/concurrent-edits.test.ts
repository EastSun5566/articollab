// What a server policy can know about the edits a batch's writer had not seen: the batch says the
// last commit its writer had applied (`baseSeq`), and the resolver gets the commits after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientBatch, decodeClientCheckpoint, decodeServerCheckpoint, decodeServerLogEntry, defineDocument, list, map, text,
  WireDecodeError, type ClientBatch, type ClientDocument, type ConcurrentChanges, type DocumentOperation, type ServerLogEntry, type ServerResolver,
} from "@articollab/core";

import { concurrent as bothOrders } from "./fixtures/concurrency.ts";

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
    assert.throws(() => decodeClientBatch(Doc, { clientId: "client-1", seq: 1, operations }),
      { name: "WireDecodeError", path: "/baseSeq" });
    for (const baseSeq of [-1, 1.5, "3", null]) {
      assert.throws(() => decodeClientBatch(Doc, { ...batch, baseSeq }), WireDecodeError, String(baseSeq));
    }
  });

  it("rejects incomplete batches in pending edits, server retries and log entries", () => {
    const server = createServer(Doc);
    const a = writer(server);
    a.doc.state.items.push("one");
    const { baseSeq: _, ...batch } = a.outbox[0]!;
    const pending = { ...a.doc.checkpoint(), pendingBatches: [batch] };
    assert.throws(() => decodeClientCheckpoint(Doc, pending), { name: "WireDecodeError", path: "/pendingBatches/0/baseSeq" });
    const { commit } = a.send();
    const saved = { ...server.checkpoint(), clients: [{ clientId: batch.clientId, replay: { batch, commit } }] };
    assert.throws(() => decodeServerCheckpoint(Doc, saved), { name: "WireDecodeError", path: "/clients/0/replay/batch/baseSeq" });
    assert.throws(() => decodeServerLogEntry(Doc, { type: "batch", batch, commit }), { name: "WireDecodeError", path: "/batch/baseSeq" });
  });

  it("is required and cannot be past the last commit", () => {
    const server = createServer(Doc);
    const a = writer(server);
    a.doc.state.items.push("one");
    const before = server.checkpoint();
    const { baseSeq: _, ...missing } = a.outbox[0]!;
    // @ts-expect-error -- a JS writer must supply baseSeq too.
    const invalid = () => server.receive(missing);
    assert.throws(invalid, RangeError);
    assert.throws(() => server.receive({ ...a.outbox[0]!, baseSeq: 1 }), RangeError);
    assert.deepEqual(server.checkpoint(), before);
    // Nothing was applied, so the writer can send its real batch.
    assert.equal(a.send().commit.serverSeq, 1);
    assert.throws(invalid, RangeError);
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

describe("concurrent.textInsideDeletions()", () => {
  const Note = defineDocument({ body: text() });
  type NoteShape = typeof Note.definition;
  /** Deletes text typed inside a deletion it was concurrent with, as the concurrency docs do. */
  const dropStranded: ServerResolver<NoteShape> = ({ batch, concurrent }) => {
    const stranded = concurrent?.textInsideDeletions("body", batch.operations) ?? [];
    return stranded.length === 0 ? batch.operations
      : [...batch.operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
  };
  const body = (doc: ClientDocument<NoteShape>) => doc.state.body.toString();
  const color = (doc: ClientDocument<NoteShape>) => { doc.state.body.insert(0, "The color red"); };

  it("drops text typed inside a deleted word, in either order, with plain edits", () => {
    const result = bothOrders(Note, { setup: color, view: body, resolve: dropStranded,
      a: (doc) => { doc.state.body.delete(4, 6); },
      b: (doc) => { doc.state.body.insert(8, "u"); } });
    assert.deepEqual([result.ab.view, result.ba.view], ["The red", "The red"]);
  });

  it("keeps text typed right before or right after the deleted word", () => {
    for (const at of [4, 9]) {
      const result = bothOrders(Note, { setup: color, view: body, resolve: dropStranded,
        a: (doc) => { doc.state.body.delete(4, 5); },
        b: (doc) => { doc.state.body.insert(at, "!"); } });
      assert.deepEqual([result.ab.view, result.ba.view], ["The ! red", "The ! red"], `at ${at}`);
    }
  });

  it("keeps text typed at the start of the document before a deleted first word", () => {
    const result = bothOrders(Note, { setup: color, view: body, resolve: dropStranded,
      a: (doc) => { doc.state.body.delete(0, 4); },
      b: (doc) => { doc.state.body.insert(0, "See "); } });
    assert.deepEqual([result.ab.view, result.ba.view], ["See color red", "See color red"]);
  });

  it("drops a run typed in several batches", () => {
    const result = bothOrders(Note, { setup: color, view: body, resolve: dropStranded,
      a: (doc) => { doc.state.body.delete(4, 6); },
      b: (doc) => { doc.state.body.insert(6, "l"); doc.state.body.insert(7, "o"); doc.state.body.insert(8, "u"); } });
    assert.deepEqual([result.ab.view, result.ba.view], ["The red", "The red"]);
  });

  it("drops text inside two neighbouring deletions by different writers", () => {
    const server = createServer(Note, { resolve: dropStranded });
    const [seed, a, b, c] = [0, 1, 2, 3].map(() => {
      const outbox: ClientBatch<DocumentOperation<NoteShape>>[] = [];
      const doc = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      return { doc, outbox };
    });
    color(seed!.doc);
    const { commit } = server.receive(seed!.outbox.shift()!);
    for (const each of [a, b, c]) each!.doc.receive(commit);
    a!.doc.state.body.delete(4, 3);
    b!.doc.state.body.delete(7, 3);
    c!.doc.state.body.insert(7, "x");
    for (const each of [a, b, c]) server.receive(each!.outbox.shift()!);
    assert.equal(body(createClient(Note, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} })), "The red");
  });

  it("keeps the writer unblocked: its later edit next to the dropped text still applies", () => {
    const result = bothOrders(Note, { setup: color, view: body, resolve: dropStranded,
      a: (doc) => { doc.state.body.delete(4, 6); },
      b: (doc) => { doc.state.body.insert(8, "u"); doc.state.body.insert(9, "!"); doc.state.body.insert(15, "dish"); } });
    assert.deepEqual([result.ab.view, result.ba.view], ["The reddish", "The reddish"]);
  });

  it("is skipped when the concurrent deletion has been evicted", () => {
    const server = createServer(Note, { resolve: dropStranded, maxHistory: 1 });
    const outboxes: ClientBatch<DocumentOperation<NoteShape>>[][] = [[], [], []];
    const [seed, a, b] = outboxes.map((outbox) =>
      createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } }));
    color(seed!);
    const { commit } = server.receive(outboxes[0]!.shift()!);
    for (const doc of [a, b]) doc!.receive(commit);
    a!.state.body.delete(4, 6);
    b!.state.body.insert(8, "u");
    server.receive(outboxes[1]!.shift()!);
    server.write((state) => { state.body.insert(0, "!"); });
    server.receive(outboxes[2]!.shift()!);
    assert.equal(body(createClient(Note, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} })), "!The ured");
  });

  it("refuses a path that is not Text", () => {
    const errors: unknown[] = [];
    const server = createServer(Doc, { resolve({ batch, concurrent }) {
      // @ts-expect-error -- "items" is a List.
      try { concurrent?.textInsideDeletions("items", batch.operations); } catch (error) { errors.push(error); }
      return batch.operations;
    } });
    const a = writer(server);
    a.doc.state.items.push("one");
    a.send();
    assert.ok(errors[0] instanceof TypeError);
  });
});

describe("judged as the writer who deleted saw the text", () => {
  const Note = defineDocument({ body: text() });
  type NoteShape = typeof Note.definition;
  const dropStranded: ServerResolver<NoteShape> = ({ batch, concurrent }) => {
    const stranded = concurrent?.textInsideDeletions("body", batch.operations) ?? [];
    return stranded.length === 0 ? batch.operations
      : [...batch.operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
  };

  /**
   * A third writer inserts next to the text first; the deleter has seen that, the typist has not.
   * Returns the text in both orders of the deleter's and the typist's batches.
   */
  function threeWriters(initial: string, third: (body: ClientDocument<NoteShape>["state"]["body"]) => void,
    deleter: (body: ClientDocument<NoteShape>["state"]["body"]) => void, typist: (body: ClientDocument<NoteShape>["state"]["body"]) => void) {
    return ["deleter first", "typist first"].map((order) => {
      const server = createServer(Note, { resolve: dropStranded });
      const make = () => {
        const outbox: ClientBatch<DocumentOperation<NoteShape>>[] = [];
        const doc = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
        const catchUp = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
        return { doc, catchUp, send: () => { server.receive(outbox.shift()!); } };
      };
      const seed = make();
      seed.doc.state.body.insert(0, initial);
      seed.send();
      const [e, d, w] = [make(), make(), make()];
      for (const each of [e, d, w]) each.catchUp();
      e.doc.transact(() => { third(e.doc.state.body); });
      e.send();
      d.catchUp();
      d.doc.transact(() => { deleter(d.doc.state.body); });
      w.doc.transact(() => { typist(w.doc.state.body); });
      if (order === "deleter first") { d.send(); w.send(); } else { w.send(); d.send(); }
      return createClient(Note, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.body.toString();
    });
  }

  it("drops text typed next to what the deleter saw inserted inside the deleted text", () => {
    // "hi" → "hMi"; the deleter, having seen M, deletes "hM"; the typist, not having seen it, types z after h.
    const result = threeWriters("hi", (body) => { body.insert(1, "M"); }, (body) => { body.delete(0, 2); }, (body) => { body.insert(1, "z"); });
    assert.deepEqual(result, ["i", "i"]);
  });

  it("keeps text typed next to what the deleter saw and kept between two deletions", () => {
    // "ab" → "aQb"; the deleter deletes a and b but keeps Q; the typist types z after a.
    const result = threeWriters("ab", (body) => { body.insert(1, "Q"); },
      (body) => { body.delete(2, 1); body.delete(0, 1); }, (body) => { body.insert(1, "z"); });
    assert.deepEqual(result, ["zQ", "zQ"]);
  });

  it("are remembered in server checkpoints, so a restored server judges the same way", () => {
    const server = createServer(Note, { resolve: dropStranded });
    const outboxes: ClientBatch<DocumentOperation<NoteShape>>[][] = [[], [], [], []];
    const docs = outboxes.map((outbox) =>
      createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } }));
    const [seed, e, d, w] = docs;
    seed!.state.body.insert(0, "hi");
    const first = server.receive(outboxes[0]!.shift()!).commit;
    for (const doc of [e, d, w]) doc!.receive(first);
    e!.state.body.insert(1, "M");
    d!.receive(server.receive(outboxes[1]!.shift()!).commit);
    d!.state.body.delete(0, 2);
    w!.state.body.insert(1, "z");
    server.receive(outboxes[2]!.shift()!);
    const saved = server.checkpoint();
    assert.deepEqual(saved.historyBaseSeqs, [[1, 0], [2, 1], [3, 2]]);
    const restored = createServer(Note, { resolve: dropStranded, checkpoint: decodeServerCheckpoint(Note, JSON.parse(JSON.stringify(saved))) });
    restored.receive(outboxes[3]!.shift()!);
    assert.equal(createClient(Note, { clientId: "reader", snapshot: restored.snapshot(), onBatch() {} }).state.body.toString(), "i");
  });

  it("decodes checkpoints with and without base sequences, and refuses invalid ones", () => {
    const server = createServer(Note);
    const a = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    a.state.body.insert(0, "x");
    const checkpoint: Record<string, unknown> = { ...server.checkpoint() };
    assert.deepEqual(decodeServerCheckpoint(Note, checkpoint).historyBaseSeqs, [[1, 0]]);
    const { historyBaseSeqs: _, ...older } = checkpoint;
    assert.equal(decodeServerCheckpoint(Note, older).historyBaseSeqs, undefined);
    assert.deepEqual(decodeServerCheckpoint(Note, { ...checkpoint, historyBaseSeqs: [] }).historyBaseSeqs, []);
    for (const historyBaseSeqs of [[1, 0], [[1]], [[1, 0, 0]], [[0, 0]], [[1, 1]], [[1, -1]], [["1", 0]], [[2, 0], [2, 1]], [[3, 0], [2, 1]], null]) {
      assert.throws(() => decodeServerCheckpoint(Note, { ...checkpoint, historyBaseSeqs }), WireDecodeError, JSON.stringify(historyBaseSeqs));
    }
  });

  it("restores base sequences from a log, as the live server kept them", () => {
    const server = createServer(Note);
    const entries: ServerLogEntry<typeof Note.definition>[] = [];
    server.on("entry", (entry) => { entries.push(entry); });
    const a = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    a.state.body.insert(0, "x");
    server.write((state) => { state.body.insert(1, "y"); });
    a.state.body.insert(1, "z");
    assert.deepEqual(server.checkpoint().historyBaseSeqs, [[1, 0], [2, 1], [3, 0]]);
    assert.deepEqual(createServer(Note, { log: entries }).checkpoint(), server.checkpoint());
  });

  it("keeps base sequences only for the history a checkpoint holds", () => {
    const server = createServer(Note);
    const a = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    a.state.body.insert(0, "x");
    a.state.body.insert(1, "y");
    const saved = server.checkpoint();
    assert.deepEqual(saved.historyBaseSeqs, [[1, 0], [2, 0]]);
    // History replaced on the checkpoint, as when trimming it: the other pair no longer applies.
    const trimmed = createServer(Note, { checkpoint: { ...saved, history: saved.history.slice(1) } });
    assert.deepEqual(trimmed.checkpoint().historyBaseSeqs, [[2, 0]]);
    assert.equal(createServer(Note, { checkpoint: { ...saved, history: [] } }).checkpoint().historyBaseSeqs, undefined);
    // A stray future pair must not attach to a new commit at that sequence.
    const restored = createServer(Note, { maxHistory: 1, checkpoint: { ...saved, historyBaseSeqs: [[1, 0], [2, 0], [3, 1]] } });
    restored.receive({ clientId: restored.openClient(), seq: 1, baseSeq: 0, operations: [] });
    assert.deepEqual(restored.checkpoint().historyBaseSeqs, [[3, 0]]);
  });
});

describe("concurrent.lostReplacements()", () => {
  const Note = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });
  type NoteShape = typeof Note.definition;
  type Body = ClientDocument<NoteShape>["state"]["body"];
  /** The losing runs' text as each batch saw them, and the document, in both orders. */
  function run(initial: string, a: (body: Body) => void, b: (body: Body) => void) {
    return ["ab", "ba"].map((order) => {
      const lost: string[] = [];
      const server = createServer(Note, { resolve({ batch, concurrent }) {
        lost.push(...(concurrent?.lostReplacements("body", batch.operations) ?? []).map((found) => found.text));
        return batch.operations;
      } });
      const make = () => {
        const outbox: ClientBatch<DocumentOperation<NoteShape>>[] = [];
        const doc = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
        return { doc, outbox };
      };
      const seed = make();
      seed.doc.state.body.insert(0, initial);
      server.receive(seed.outbox.shift()!);
      const [x, y] = [make(), make()];
      x.doc.transact(() => { a(x.doc.state.body); });
      y.doc.transact(() => { b(y.doc.state.body); });
      for (const next of order === "ab" ? [x, y] : [y, x]) server.receive(next.outbox.shift()!);
      return lost;
    });
  }

  it("is the replacement that arrives second", () => {
    const replace = (value: string) => (body: Body) => { body.delete(8, 6); body.insert(8, value); };
    assert.deepEqual(run("See you Friday.", replace("Monday"), replace("Sunday")), [["Sunday"], ["Monday"]]);
  });

  it("is only the run typed in place of the deleted text, not other typing in the batch", () => {
    // Replace "alpha" and append "END", while the other writer deletes "alpha".
    assert.deepEqual(run("alpha beta", (body) => { body.delete(0, 5); body.insert(0, "ALPHA"); body.insert(10, "END"); },
      (body) => { body.delete(0, 5); }), [[], ["ALPHA"]]);
  });

  it("is nothing for a deletion that only overlaps another, with typing elsewhere", () => {
    assert.deepEqual(run("The quick brown fox jumps.", (body) => { body.delete(4, 16); body.insert(0, "Hi: "); },
      (body) => { body.delete(4, 6); }), [[], []]);
  });
});
