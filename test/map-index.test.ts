import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineActions, defineDocument, defineIndex, map, restoreSnapshot,
  type ClientBatch, type DocumentOperation, type MapIndex, type PayloadSchema,
} from "@articollab/core";

type Card = { readonly title: string; readonly column: string; readonly rank: number; readonly tags?: string[] };
const Board = defineDocument({ cards: map<Card>() });
type Shape = typeof Board.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

const byColumn = defineIndex<Card>({ by: (card) => card.column, order: (card) => card.rank });
const byTag = defineIndex<Card>({ by: (card) => card.tags, compare: (left, right) => right.rank - left.rank });
const card = (column: string, rank: number, tags?: string[]): Card =>
  ({ title: "", column, rank, ...(tags === undefined ? {} : { tags }) });

function board(cards: Record<string, Card> = {}) {
  const server = createServer(Board);
  server.write((state) => { for (const [id, value] of Object.entries(cards)) state.cards.set(id, value); });
  const outbox: Batch[] = [];
  const doc = createClient(Board, {
    clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { outbox.push(batch); },
  });
  return { server, doc, outbox, cards: doc.state.cards };
}

/** An index that counts how many values it looked at. */
function counting() {
  let reads = 0;
  const index = defineIndex<Card>({ by: (value) => { reads++; return value.column; }, order: (value) => value.rank });
  return { index, take: () => { const seen = reads; reads = 0; return seen; } };
}

describe("Map group()", () => {
  it("lists a group's keys in order, and by key where the order is equal", () => {
    const { cards } = board({ d: card("todo", 2), b: card("todo", 1), a: card("todo", 2), c: card("done", 0) });
    assert.deepEqual(cards.group(byColumn, "todo"), ["b", "a", "d"]);
    assert.deepEqual(cards.group(byColumn, "done"), ["c"]);
    assert.deepEqual(cards.group(byColumn, "missing"), []);
    const unordered = defineIndex<Card>({ by: (value) => value.column });
    assert.deepEqual(cards.group(unordered, "todo"), ["a", "b", "d"]);
  });

  it("puts a value in several groups or none", () => {
    const { cards } = board({ a: card("todo", 1, ["ui", "bug", "ui"]), b: card("todo", 2, ["bug"]), c: card("todo", 3), d: card("todo", 4, []) });
    assert.deepEqual(cards.group(byTag, "bug"), ["b", "a"]);
    assert.deepEqual(cards.group(byTag, "ui"), ["a"]);
    cards.update("a", { tags: ["bug"] });
    assert.deepEqual(cards.group(byTag, "ui"), []);
    assert.deepEqual(cards.group(byTag, "bug"), ["b", "a"]);
    cards.update("b", { tags: undefined });
    assert.deepEqual(cards.group(byTag, "bug"), ["a"]);
  });

  it("orders numbers before strings", () => {
    const Mixed = defineDocument({ items: map<string | number>() });
    const { items } = createClient(Mixed, { clientId: createServer(Mixed).openClient(), onBatch() {} }).state;
    const all = defineIndex<string | number>({ by: () => "all", order: (value) => value });
    items.set("a", "1");
    items.set("b", 10);
    items.set("c", 9);
    items.set("d", "B");
    items.set("e", "a");
    assert.deepEqual(items.group(all, "all"), ["c", "b", "a", "d", "e"]);
  });

  it("follows every kind of edit, also inside a transaction and after it is rolled back", () => {
    const { doc, cards } = board({ a: card("todo", 1), b: card("todo", 2), c: card("done", 1) });
    assert.deepEqual(cards.group(byColumn, "todo"), ["a", "b"]);
    assert.throws(() => doc.transact(() => {
      cards.update("b", { rank: 0 });
      assert.deepEqual(cards.group(byColumn, "todo"), ["b", "a"]);
      cards.set("d", card("todo", 0.5));
      cards.delete("a");
      assert.deepEqual(cards.group(byColumn, "todo"), ["b", "d"]);
      throw new Error("stop");
    }), /stop/);
    assert.deepEqual(cards.group(byColumn, "todo"), ["a", "b"]);
    cards.update("a", { column: "done", rank: 2 });
    assert.deepEqual([cards.group(byColumn, "todo"), cards.group(byColumn, "done")], [["b"], ["c", "a"]]);
    cards.clear();
    assert.deepEqual([cards.group(byColumn, "todo"), cards.group(byColumn, "done")], [[], []]);
  });

  it("keeps a group's frozen array while the group stays the same", () => {
    const { cards } = board({ a: card("todo", 1), b: card("done", 1) });
    const todo = cards.group(byColumn, "todo"), done = cards.group(byColumn, "done");
    assert.ok(Object.isFrozen(todo) && Object.isFrozen(cards.group(byColumn, "missing")));
    cards.update("a", { title: "Renamed" });
    assert.equal(cards.group(byColumn, "todo"), todo);
    cards.set("c", card("done", 2));
    assert.equal(cards.group(byColumn, "todo"), todo);
    assert.deepEqual([done, cards.group(byColumn, "done")], [["b"], ["b", "c"]]);
  });

  it("looks only at changed values once built, also for remote edits under pending ones", () => {
    const { index, take } = counting();
    const { server, doc, cards } = board(Object.fromEntries(Array.from({ length: 2_000 }, (_, at) => [`c${at}`, card("todo", at)])));
    assert.equal(take(), 0, "nothing is built before the first read");
    cards.group(index, "todo");
    assert.equal(take(), 2_000);
    cards.group(index, "done");
    assert.equal(take(), 0);
    cards.update("c5", { column: "done" }); // Stays pending.
    for (let at = 100; at < 110; at++) {
      doc.receive(server.write((state) => { state.cards.update(`c${at}`, { column: "done" }); }).commit!);
      assert.equal(cards.group(index, "done").length, at - 98);
    }
    assert.ok(take() < 100, "remote edits do not rebuild the index");
    // Many edits between two reads cost one update.
    doc.transact(() => { for (let at = 200; at < 1_700; at++) cards.update(`c${at}`, { column: "done" }); });
    assert.equal(cards.group(index, "done").length, 1_511);
    assert.ok(take() <= 4_000);
  });

  it("reads the right version in checks and actions, and after a refusal", () => {
    const any: PayloadSchema<{ id: string; column: string }> = { "~standard": { version: 1, vendor: "test",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only this test calls the action.
      validate: (value) => ({ value: value as { id: string; column: string } }) } };
    const actions = defineActions(Board, {
      move: { args: any, run(state, { id, column }) {
        const last = state.cards.group(byColumn, column).at(-1);
        state.cards.update(id, { column, rank: last === undefined ? 1 : state.cards.get(last)!.rank + 1 });
      } },
    });
    const seen: (readonly string[])[] = [];
    const server = createServer(Board, { actions, checks: { limit: { paths: ["cards"], test({ before, after, reject }) {
      seen.push(before.cards.group(byColumn, "doing"), after.cards.group(byColumn, "doing"));
      if (after.cards.group(byColumn, "doing").length > 2) reject();
    } } } });
    server.write((state) => { for (const id of ["a", "b", "c"]) state.cards.set(id, card("todo", 1)); });
    const writer = () => {
      const outbox: Batch[] = [];
      const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { outbox.push(batch); } });
      return { doc, outbox };
    };
    const ann = writer(), bo = writer();
    ann.doc.act(actions.move, { id: "a", column: "doing" });
    bo.doc.act(actions.move, { id: "b", column: "doing" });
    bo.doc.act(actions.move, { id: "c", column: "doing" });
    seen.length = 0;
    const commits = [...ann.outbox, ...bo.outbox].map((batch) => server.receive(batch).commit);
    assert.deepEqual(seen, [[], ["a"], ["a"], ["a", "b"], ["a", "b"], ["a", "b", "c"]]);
    for (const { doc } of [ann, bo]) {
      for (const commit of commits) doc.receive(commit);
      assert.deepEqual(doc.state.cards.group(byColumn, "doing"), ["a", "b"]);
      assert.deepEqual(doc.state.cards.group(byColumn, "todo"), ["c"]);
    }
  });

  it("reads the document before the batch in resolve", () => {
    const server = createServer(Board, {
      resolve: ({ batch, state }) => state.cards.group(byColumn, "todo").length < 2 ? batch.operations : [],
    });
    const doc = createClient(Board, { clientId: server.openClient(), onBatch: (batch) => { server.receive(batch); } });
    for (const id of ["a", "b", "c"]) doc.state.cards.set(id, card("todo", 1));
    assert.deepEqual(Object.keys(server.snapshot().data.cards), ["a", "b"]);
  });

  it("reads a restored checkpoint and follows undo", () => {
    const { doc, cards, server } = board({ a: card("todo", 1), b: card("todo", 2) });
    const undo = createUndoManager(doc, { captureTimeout: 0 });
    cards.update("a", { rank: 3 });
    assert.deepEqual(cards.group(byColumn, "todo"), ["b", "a"]);
    const restored = createClient(Board, { clientId: doc.clientId, checkpoint: doc.checkpoint(), onBatch() {} });
    assert.deepEqual(restored.state.cards.group(byColumn, "todo"), ["b", "a"]);
    undo.undo();
    assert.deepEqual(cards.group(byColumn, "todo"), ["a", "b"]);
    cards.clear();
    restoreSnapshot(doc, server.snapshot());
    assert.deepEqual(cards.group(byColumn, "todo"), ["a", "b"]);
  });

  it("gives an index's own error only to who reads it, and works again once the value is fixed", () => {
    const { server, doc, cards } = board({ a: card("todo", 1) });
    const strict = defineIndex<Card>({ by: (value) => {
      if (value.title === "bad") throw new RangeError("no group");
      return value.column;
    } });
    assert.deepEqual(cards.group(strict, "todo"), ["a"]);
    doc.receive(server.write((state) => { state.cards.set("b", { ...card("todo", 2), title: "bad" }); }).commit!);
    assert.throws(() => cards.group(strict, "todo"), RangeError);
    assert.deepEqual(cards.group(byColumn, "todo"), ["a", "b"]);
    cards.update("b", { title: "good" });
    assert.deepEqual(cards.group(strict, "todo"), ["a", "b"]);
  });

  it("keeps every key once when compare() contradicts itself", () => {
    const { cards } = board();
    let turn = 0;
    const random = defineIndex<Card>({ by: (value) => value.column, compare: () => (turn = (turn * 7 + 3) % 11) - 5 });
    const columns = ["todo", "done"];
    for (let step = 0; step < 400; step++) {
      const id = `c${step * 13 % 40}`;
      if (step % 7 === 0) cards.delete(id);
      else cards.set(id, card(columns[step % 2]!, step));
      const listed = columns.flatMap((column) => cards.group(random, column));
      assert.deepEqual(new Set(listed), new Set(cards.keys()));
      assert.equal(listed.length, cards.size);
    }
  });

  it("refuses wrong definitions, indexes, names and results", () => {
    const { cards } = board({ a: card("todo", 1) });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Definitions that TypeScript refuses.
    const define = defineIndex as (definition: unknown) => MapIndex<Card>;
    const by = (value: Card) => value.column;
    assert.throws(() => define(undefined), /needs a by function/);
    assert.throws(() => define({ order: by }), /needs a by function/);
    assert.throws(() => define({ by, order: by, compare: () => 0 }), /not both/);
    assert.throws(() => define({ by, order: "rank" }), /order must be a function/);
    assert.throws(() => define({ by, compare: "rank" }), /compare must be a function/);
    // @ts-expect-error -- Not made by defineIndex().
    assert.throws(() => cards.group({ by }, "todo"), /defineIndex/);
    // @ts-expect-error -- Group names are strings.
    assert.throws(() => cards.group(byColumn, 1), /must be strings/);
    assert.throws(() => cards.group(define({ by: () => 1 }), "1"), /by\(\) must return/);
    assert.throws(() => cards.group(define({ by: () => ["a", 1] }), "a"), /by\(\) must return/);
    cards.set("b", card("todo", 2));
    for (const rank of [undefined, null, Number.NaN, {}]) {
      assert.throws(() => cards.group(define({ by, order: () => rank }), "todo"), /order\(\) must return/);
    }
  });

  it("checks the value type of an index", () => {
    const { cards } = board({ a: card("todo", 1) });
    // An index of part of a value works for a Map of whole values.
    const narrow: MapIndex<Card> = defineIndex<{ readonly column: string }>({ by: ({ column }) => column });
    assert.deepEqual(cards.group(narrow, "todo"), ["a"]);
    const other = defineIndex<{ readonly folder: string }>({ by: ({ folder }) => folder });
    // @ts-expect-error -- Cards have no folder.
    assert.deepEqual(cards.group(other, "todo"), []);
  });
});
