import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeClientCheckpoint, decodeServerCheckpoint, decodeServerLogEntry, decodeSnapshot,
  defineActions, defineDocument, list, map, restoreSnapshot, text, WireDecodeError,
  type ClientDocument, type CursorRange, type PayloadSchema, type ServerDocument, type ServerLogEntry,
} from "@articollab/core";

const Note = defineDocument({
  body: text({ marks: { bold: { expand: "after" } }, blocks: { type: {} } }),
  items: list<string>(),
  comments: map<{ range: CursorRange }>(),
});
type Shape = typeof Note.definition;

const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

/** What `connectSync` does with the server, without a network. */
function catchUp(doc: ClientDocument<Shape>, server: ServerDocument<Shape>): void {
  const commits = server.commitsSince(doc.checkpoint().snapshot.serverSeq);
  if (commits !== null) { for (const commit of commits) doc.receive(commit); return; }
  doc.rebase(server.snapshot(), server.listClients().find(({ clientId }) => clientId === doc.clientId)!.lastSeq);
}
function sync(doc: ClientDocument<Shape>, server: ServerDocument<Shape>): void {
  catchUp(doc, server);
  for (;;) {
    assert.equal(doc.replayConflict, null, doc.replayConflict?.message);
    const batch = doc.checkpoint().pendingBatches[0];
    if (batch === undefined) return;
    server.receive(batch);
    catchUp(doc, server);
  }
}
const open = (server: ServerDocument<Shape>) =>
  createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });

/** Ann and Bo see the same note; Ann is then away while Bo goes on. */
function setup(start = "", items: readonly string[] = []) {
  const server = createServer(Note);
  const ann = open(server), bo = open(server);
  ann.transact(() => {
    if (start !== "") ann.state.body.insert(0, start);
    for (const item of items) ann.state.items.push(item);
  });
  sync(ann, server);
  sync(bo, server);
  return { server, ann, bo };
}
const deletedRanges = (server: ServerDocument<Shape>, path: "body" | "items") =>
  server.snapshot().data[path].idList.filter(({ isDeleted }) => isDeleted);

describe("server.clean", () => {
  it("drops deleted IDs and the history, and takes a server sequence", () => {
    const { server, bo } = setup("one two three", ["a", "b", "c"]);
    bo.state.body.delete(3, 4);
    bo.state.items.delete(1);
    sync(bo, server);
    const before = server.snapshot();
    assert.equal(deletedRanges(server, "body").length + deletedRanges(server, "items").length, 2);

    assert.equal(server.clean(), true);
    const after = server.snapshot();
    assert.deepEqual([after.data.body.value, after.data.items.values], ["one three", ["a", "c"]]);
    assert.deepEqual([...deletedRanges(server, "body"), ...deletedRanges(server, "items")], []);
    assert.equal(after.serverSeq, before.serverSeq + 1);
    assert.deepEqual([before.cleanedSeq, after.cleanedSeq], [undefined, after.serverSeq]);
    assert.equal(server.commitsSince(before.serverSeq), null, "also for a writer that has every commit");
    assert.deepEqual(server.commitsSince(after.serverSeq), []);

    assert.equal(server.clean(), false, "nothing is left to drop");
    assert.deepEqual(server.snapshot(), after);
    sync(bo, server);
    bo.state.body.insert(3, "!");
    sync(bo, server);
    assert.equal(server.snapshot().data.body.value, "one! three");
    assert.equal(server.commitsSince(after.serverSeq)?.length, 1);
  });

  it("does nothing below minRanges, and checks its options", () => {
    const { server, bo } = setup("abcdef");
    bo.state.body.delete(1, 1);
    bo.state.body.delete(3, 1);
    sync(bo, server);
    const before = server.checkpoint();
    assert.equal(server.clean({ minRanges: 3 }), false);
    assert.deepEqual(server.checkpoint(), before);
    assert.equal(server.clean({ minRanges: 2 }), true);
    for (const minRanges of [0, 1.5, -1]) assert.throws(() => server.clean({ minRanges }), /minRanges/);
  });

  it("refuses to run while the server processes a batch", () => {
    const messages: unknown[] = [];
    const server: ServerDocument<Shape> = createServer(Note, { resolve({ batch }) {
      try { server.clean(); } catch (error) { messages.push(error); }
      return batch.operations;
    } });
    const ann = open(server);
    ann.state.items.push("a");
    sync(ann, server);
    assert.match(String(messages[0]), /server\.clean\(\) reentrantly/);
  });

  it("keeps the IDs that cursors name: in the document's values and in `keep`", () => {
    const { server, bo } = setup("one two three four");
    const inside = bo.state.body.rangeAt(4, 3), outside = bo.state.body.rangeAt(8, 5), lost = bo.state.body.rangeAt(14, 4);
    bo.state.comments.set("c1", { range: inside });
    bo.state.body.delete(3, 15);
    sync(bo, server);
    assert.equal(server.clean({ keep: [outside, { anchor: null, bind: "left" }] }), true);
    sync(bo, server);
    const { body, comments } = bo.state;
    assert.deepEqual(body.rangeIndex(comments.get("c1")!.range), { index: 3, count: 0 });
    assert.deepEqual(body.rangeIndex(outside), { index: 3, count: 0 });
    assert.equal(body.rangeIndex(lost), undefined);
    assert.deepEqual(deletedRanges(server, "body").map(({ count }) => count), [1, 1, 1, 1], "only the ends of the two ranges");
  });

  it("keeps formatting the same for text typed later", () => {
    for (const clean of [false, true]) {
      const { server, bo } = setup("ab[bold]cd");
      bo.state.body.format(2, 6, "bold", true);
      bo.state.body.format(8, 2, "bold", null);
      bo.state.body.delete(7, 1); // "]"
      bo.state.body.delete(2, 1); // "["
      bo.state.body.format(0, 1, "bold", true);
      bo.state.body.delete(0, 1); // The whole marked "a"
      sync(bo, server);
      if (clean) assert.equal(server.clean(), true);
      const reader = open(server);
      assert.deepEqual(reader.state.body.toDelta(), [
        { insert: "b" }, { insert: "bold", attributes: { bold: true } }, { insert: "cd" },
      ]);
      reader.state.body.insert(5, "!");
      reader.state.body.insert(1, "?");
      reader.state.body.insert(0, ">");
      assert.deepEqual(reader.state.body.toDelta(), [
        { insert: ">b?" }, { insert: "bold!", attributes: { bold: true } }, { insert: "cd" },
      ], clean ? "after cleaning" : "without cleaning");
      assert.equal(server.snapshot().data.body.marks?.length, clean ? 2 : 3, "a mark on nothing goes");
    }
  });

  it("keeps moved List elements the same elements", () => {
    const { server, ann, bo } = setup("", ["a", "b", "c", "d"]);
    bo.state.items.move(0, 2);
    bo.state.items.delete(0);
    sync(bo, server);
    assert.deepEqual(bo.state.items.toArray(), ["c", "a", "d"]);
    ann.state.items.set(0, "A"); // The moved one.
    ann.state.items.set(1, "B"); // The deleted one.
    assert.equal(server.clean(), true);
    sync(ann, server);
    assert.deepEqual(ann.state.items.toArray(), ["c", "A", "d"]);
    assert.equal(deletedRanges(server, "items").length, 1, "the original ID of the moved element");
  });

  it("replays from the log and restores from a checkpoint", () => {
    const server = createServer(Note);
    const entries: ServerLogEntry<Shape>[] = [];
    server.on("entry", (entry) => { entries.push(entry); });
    const ann = open(server);
    ann.state.body.insert(0, "one two three");
    const range = ann.state.body.rangeAt(4, 3);
    ann.state.body.delete(3, 10);
    sync(ann, server);
    server.clean({ keep: [range] });
    sync(ann, server);
    ann.state.body.insert(3, "!");
    sync(ann, server);

    const clean = entries.find((entry) => entry.type === "clean")!;
    assert.deepEqual(clean, { format: clean.format, type: "clean", serverSeq: 3, keep: [range.from.anchor, range.to.anchor] });
    const replayed = createServer(Note, { log: entries.map((entry) => decodeServerLogEntry(Note, json(entry))) });
    assert.deepEqual(replayed.checkpoint(), server.checkpoint());
    const restored = createServer(Note, { checkpoint: decodeServerCheckpoint(Note, json(server.checkpoint())) });
    assert.equal(restored.commitsSince(2), null, "writers from before still have a gap");
    assert.equal(restored.commitsSince(3)?.length, 1);

    const { snapshot } = server.checkpoint();
    for (const [cleanedSeq, pointer] of [[0, "/cleanedSeq"], [5, "/cleanedSeq"]] as const) {
      assert.throws(() => decodeSnapshot(Note, { ...snapshot, cleanedSeq }), (error) => error instanceof WireDecodeError && error.path === pointer);
    }
    for (const [entry, pointer] of [
      [{ ...clean, serverSeq: 0 }, "/serverSeq"], [{ ...clean, keep: null }, "/keep"],
      [{ ...clean, keep: [{ bunchId: "x", counter: -1 }] }, "/keep/0/counter"], [{ ...clean, extra: 1 }, "/extra"],
    ] as const) {
      assert.throws(() => decodeServerLogEntry(Note, entry), (error) => error instanceof WireDecodeError && error.path === pointer);
    }
    const at = entries.indexOf(clean);
    assert.throws(() => createServer(Note, { log: entries.map((entry, index) => index === at ? { ...clean, serverSeq: 9 } : entry) }), /server sequence 9, not 3/);
    assert.throws(() => createServer(Note, { log: [{ ...clean, serverSeq: 1 }] }), /cleans nothing/);
  });

  it("lets an older version be restored", () => {
    const { server, bo } = setup("one two", ["a", "b"]);
    const version = server.snapshot();
    bo.state.body.delete(3, 4);
    bo.state.items.delete(0);
    sync(bo, server);
    server.clean();
    sync(bo, server);
    restoreSnapshot(bo, version);
    sync(bo, server);
    assert.deepEqual([server.snapshot().data.body.value, server.snapshot().data.items.values], ["one two", ["a", "b"]]);
  });
});

describe("offline edits after server.clean", () => {
  /** Ann edits while Bo's changes are cleaned, then returns. */
  function away(start: string, items: readonly string[], annEdits: (doc: ClientDocument<Shape>) => void, boEdits: (doc: ClientDocument<Shape>) => void) {
    const { server, ann, bo } = setup(start, items);
    annEdits(ann);
    boEdits(bo);
    sync(bo, server);
    assert.equal(server.clean(), true);
    catchUp(ann, server);
    // A draft saved after the rebase opens too.
    const draft = ann.checkpoint();
    assert.deepEqual(decodeClientCheckpoint(Note, json(draft)), draft);
    sync(ann, server);
    sync(bo, server);
    assert.deepEqual(ann.checkpoint().snapshot, server.snapshot());
    assert.deepEqual(bo.state.body.toDelta(), ann.state.body.toDelta());
    return { server, ann, bo };
  }

  it("moves text right before the next element still there, in the order it was typed", () => {
    const { ann } = away("ABC", [], ({ state: { body } }) => {
      body.insert(2, "y");
      body.insert(2, "x"); // Both after "B".
      body.insert(4, "z");
    }, ({ state: { body } }) => { body.delete(1, 1); body.insert(1, "-"); });
    assert.equal(ann.state.body.toString(), "A-xyzC");
  });

  it("moves text to the end or the start when nothing is left there", () => {
    const end = away("ABC", [], ({ state: { body } }) => { body.insert(3, "x"); }, ({ state: { body } }) => { body.delete(1, 2); });
    assert.equal(end.ann.state.body.toString(), "Ax");
    const empty = away("ABC", [], ({ state: { body } }) => { body.insert(2, "x"); }, ({ state: { body } }) => { body.delete(0, 3); });
    assert.equal(empty.ann.state.body.toString(), "x");
  });

  it("leaves out edits of elements that are gone, and still sends the batch", () => {
    const { server, ann, bo } = setup("one two three\nfour", ["a", "b", "c"]);
    const sent: number[] = [];
    ann.state.items.set(1, "B");
    ann.state.items.delete(1);
    ann.state.items.move(1, 0); // "c" stays.
    ann.state.body.delete(2, 6); // "e", " two" and " "; only the ends stay.
    ann.state.body.format(4, 4, "bold", true); // "hree", which stays in part.
    ann.state.body.formatBlocks(ann.state.body.length, 0, "type", "h1"); // The line of "four".
    bo.state.items.delete(1);
    bo.state.body.delete(3, 4);
    bo.state.body.delete(bo.state.body.toString().indexOf("\n"), 1);
    sync(bo, server);
    server.clean();
    catchUp(ann, server);
    assert.deepEqual(ann.checkpoint().pendingBatches.map(({ seq, operations }) => [seq, operations.length]),
      [[2, 0], [3, 0], [4, 1], [5, 1], [6, 1], [7, 0]]);
    const receive = server.receive.bind(server);
    for (const batch of ann.checkpoint().pendingBatches) { receive(batch); sent.push(batch.seq); }
    catchUp(ann, server);
    assert.deepEqual(sent, [2, 3, 4, 5, 6, 7]);
    assert.deepEqual(ann.state.items.toArray(), ["c", "a"]);
    assert.equal(ann.state.body.toString(), "onthreefour");
    assert.deepEqual(ann.checkpoint().snapshot, server.snapshot());
  });

  it("places what comes after a move that is left out", () => {
    const { ann } = away("", ["a", "b", "c"], ({ state: { items } }) => {
      items.move(0, 1); // "a", which Bo deletes
      items.insert(2, "x"); // Right after it.
    }, ({ state: { items } }) => { items.delete(0); });
    assert.deepEqual(ann.state.items.toArray(), ["b", "x", "c"]);
  });

  it("moves the cursors inside values and action arguments", () => {
    type Args = { readonly range: CursorRange };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test passes only such arguments.
    const Arguments: PayloadSchema<Args> = { "~standard": { version: 1, vendor: "test", validate: (input) => ({ value: input as Args }) } };
    const actions = defineActions(Note, {
      comment: { args: Arguments, run({ comments, body }, { range }, { refuse }) {
        if (body.rangeIndex(range) === undefined) refuse("unknownRange");
        comments.set("by action", { range });
      } },
    });
    const server = createServer(Note, { actions });
    const ann = open(server), bo = open(server);
    ann.state.body.insert(0, "one two three");
    sync(ann, server); sync(bo, server);
    const range = ann.state.body.rangeAt(4, 9); // "two three"
    ann.state.comments.set("by hand", { range });
    const change = ann.act(actions.comment, { range });
    bo.state.body.delete(4, 4);
    sync(bo, server);
    server.clean();
    sync(ann, server);
    for (const key of ["by hand", "by action"]) {
      assert.deepEqual(ann.state.body.rangeIndex(ann.state.comments.get(key)!.range), { index: 4, count: 5 }, key);
    }
    return change.settled.then((outcome) => { assert.equal(outcome?.status, "accepted"); });
  });

  it("follows edits the server had processed without an answer", () => {
    const { server, ann, bo } = setup("ABC");
    ann.state.body.insert(1, "new");
    server.receive(ann.checkpoint().pendingBatches[0]!);
    ann.state.body.insert(4, "x"); // Right after "new".
    sync(bo, server);
    bo.state.body.delete(1, 4); // "newB"
    sync(bo, server);
    server.clean();
    sync(ann, server);
    assert.equal(ann.state.body.toString(), "AxC");
  });

  it("still conflicts on text the server refused, when nothing was cleaned", () => {
    const server = createServer(Note, { maxHistory: 0, resolve: ({ batch }) =>
      batch.operations.filter((operation) => operation.type !== "list/insert" || operation.value !== "no") });
    const ann = open(server), bo = open(server);
    ann.state.items.push("no");
    server.receive(ann.checkpoint().pendingBatches[0]!);
    ann.state.items.push("after");
    bo.state.items.push("b");
    server.receive(bo.checkpoint().pendingBatches[0]!);
    catchUp(ann, server);
    assert.notEqual(ann.replayConflict, null);
  });

  it("keeps undo working for what is still there", () => {
    const { server, ann, bo } = setup("one two", ["a", "b"]);
    const history = createUndoManager(ann, { captureTimeout: 0 });
    ann.state.items.set(0, "A");
    ann.state.body.delete(3, 4);
    sync(ann, server); sync(bo, server);
    server.clean();
    sync(ann, server);
    history.undo();
    assert.equal(ann.state.body.toString(), "one", "a deletion from before the cleaning cannot be undone");
    history.undo();
    assert.deepEqual(ann.state.items.toArray(), ["a", "b"]);
    sync(ann, server);
    assert.deepEqual(ann.checkpoint().snapshot, server.snapshot());
  });

  it("never loses or doubles text, and every writer ends with the server's document", () => {
    for (let seed = 1; seed <= 300; seed++) {
      let state = Math.imul(seed, 2654435761) >>> 0 || 1;
      const random = (limit: number) => {
        state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
        return state % limit;
      };
      const server = createServer(Note), docs = [open(server), open(server), open(server)];
      const typed = new Set<string>(), deleted = new Set<string>();
      let letter = 0x4e00;
      for (let step = 0; step < 80; step++) {
        const doc = docs[random(3)]!, { body, items, comments } = doc.state, at = random(body.length + 1);
        switch (random(9)) {
          case 0: case 1: case 2: { const each = String.fromCodePoint(letter++); typed.add(each); body.insert(at, each); break; }
          case 3: case 4: {
            const count = Math.min(random(4), body.length - at);
            // oxlint-disable-next-line typescript/no-misused-spread -- Every element is one code point.
            for (const each of [...body.toString()].slice(at, at + count)) deleted.add(each);
            if (count > 0) body.delete(at, count);
            break;
          }
          case 5: if (at < body.length) body.format(at, 1 + random(body.length - at), "bold", random(2) === 0 ? null : true); break;
          case 6: if (items.length > 1 && random(2) === 0) items.move(random(items.length), random(items.length)); else items.insert(random(items.length + 1), String(step)); break;
          case 7: if (at < body.length) comments.set(String(random(2)), { range: body.rangeAt(at, 1) }); else if (items.length > 0) items.delete(random(items.length)); break;
          default: {
            sync(doc, server);
            // Sometimes the answer to the next edit is lost.
            if (random(2) === 0) { body.insert(0, "0"); body.delete(0, 1); server.receive(doc.checkpoint().pendingBatches[0]!); }
          }
        }
        if (random(12) === 0) server.clean();
      }
      for (const doc of [...docs, ...docs]) sync(doc, server);
      for (const doc of docs) assert.deepEqual(doc.checkpoint().snapshot, server.snapshot(), `seed ${seed}`);
      const { body, comments } = docs[0]!.state;
      // oxlint-disable-next-line typescript/no-misused-spread -- Every element is one code point.
      assert.deepEqual([...body.toString()].sort(), [...typed].filter((each) => !deleted.has(each)).sort(), `seed ${seed}`);
      for (const { range } of Object.values(comments.toObject())) assert.notEqual(body.rangeIndex(range), undefined, `seed ${seed}`);
    }
  });
});
