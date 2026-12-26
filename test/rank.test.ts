import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineActions, defineDocument, defineIndex, map, rankBetween,
  type ClientBatch, type DocumentOperation, type PayloadSchema,
} from "@articollab/core";
import { seededRandom } from "./random.ts";

type Card = { column: string; rank: string };
const Board = defineDocument({ cards: map<Card>() });
type Shape = typeof Board.definition;
const byColumn = defineIndex<Card>({ by: (card) => card.column, order: (card) => card.rank });

function board() {
  const server = createServer(Board);
  const writer = () => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { outbox.push(batch); } });
    const { cards } = doc.state;
    const put = (id: string, before?: string | null, column = "todo") => {
      cards.set(id, { column, rank: cards.rankIn(byColumn, column, id, before) });
    };
    return { doc, outbox, cards, put, todo: () => cards.group(byColumn, "todo") };
  };
  const sync = (...writers: ReturnType<typeof writer>[]) => {
    for (const { outbox } of writers) for (const batch of outbox.splice(0)) server.receive(batch);
    for (const { doc } of writers) for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit);
  };
  return { server, writer, sync };
}

describe("rankBetween()", () => {
  it("always finds room, whichever two neighbours it goes between", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const pick = seededRandom(seed), ranks: string[] = [];
      for (let step = 0; step < 400; step++) {
        // Anywhere, or near the start, the end or the last place, which makes the longest ranks.
        const at = [pick(ranks.length + 1), 0, ranks.length, ranks.length >> 1][seed % 4 === 0 ? 0 : pick(4)]!;
        const rank = rankBetween(ranks[at - 1] ?? null, ranks[at] ?? null, `k${step}`);
        assert.ok((ranks[at - 1] ?? "") < rank && (ranks[at] === undefined || rank < ranks[at]), `seed ${seed}, step ${step}`);
        ranks.splice(at, 0, rank);
      }
    }
  });

  it("spreads these 500 keys across ranks in one place and repeats a key's rank", () => {
    for (const [low, high] of [[null, null], ["a0", null], [null, "a0"], ["a0", "a1"], ["a1V", "a1W"]] as const) {
      const ranks = Array.from({ length: 500 }, (_, at) => rankBetween(low, high, `card-${at}`));
      assert.equal(new Set(ranks).size, 500);
      assert.equal(rankBetween(low, high, "card-7"), ranks[7]);
      const [first, second] = ranks.sort((left, right) => left < right ? -1 : 1);
      const between = rankBetween(first!, second!, "new");
      assert.ok(first! < between && between < second!);
    }
  });

  it("stays short when values are added at the start or the end", () => {
    let last = rankBetween(null, null, "k"), first = last;
    for (let at = 0; at < 20_000; at++) {
      const next = rankBetween(last, null, `k${at}`), previous = rankBetween(null, first, `k${at}`);
      assert.ok(last < next && previous < first);
      last = next;
      first = previous;
    }
    assert.ok(last.length <= 8 && first.length <= 8, `${first} to ${last}`);
  });

  it("continues past the longest integers and next to ranks of the fractional-indexing package", () => {
    const smallest = `A${"0".repeat(26)}`, largest = `z${"z".repeat(26)}`;
    for (const [low, high] of [[null, `${smallest}1`], [null, `${smallest}001`], [largest, null], [`${largest}z`, null],
      ["Zz", "a0"], ["a0", "a0V"], ["a0V", "a1"], ["az", "b00"], ["Zzzz", "a00001"], ["a1", "a11"], ["aZ", "aa"]] as const) {
      const rank = rankBetween(low, high, "k");
      assert.ok((low ?? "") < rank && (high === null || rank < high), `${low} < ${rank} < ${high}`);
      // The result takes neighbours too.
      assert.ok(rankBetween(low, rank, "k2") < rank && rank < rankBetween(rank, high, "k3"));
    }
  });

  it("refuses what is not a rank, or not in order", () => {
    for (const wrong of ["", "a", "5", "b0", "a0V0", "a0-", "a0\n", `A${"0".repeat(26)}`, "Å1"]) {
      assert.throws(() => rankBetween(wrong, null, "k"), /Not a rank/, wrong);
      assert.throws(() => rankBetween(null, wrong, "k"), /Not a rank/, wrong);
    }
    assert.throws(() => rankBetween("a0", "a0", "k"), RangeError);
    assert.throws(() => rankBetween("a1", "a0", "k"), RangeError);
    // @ts-expect-error -- The key is what keeps ranks apart.
    assert.throws(() => rankBetween(null, null), /needs the key/);
  });
});

describe("Map rankIn()", () => {
  it("places a key before another, last, or where it is", () => {
    const { cards, put, todo } = board().writer();
    for (const id of ["a", "b", "c"]) put(id);
    assert.deepEqual(todo(), ["a", "b", "c"]);
    put("d", "b");
    put("e", "a");
    assert.deepEqual(todo(), ["e", "a", "d", "b", "c"]);
    put("e", null);
    put("a", "c");
    put("b", "gone");
    assert.deepEqual(todo(), ["d", "a", "c", "e", "b"]);
    const before = cards.toObject();
    put("a", "a"); // Dropped on itself.
    put("a", "c"); // Right before its next card.
    put("b");
    assert.deepEqual(cards.toObject(), before);
    put("d", null, "done");
    assert.deepEqual([todo(), cards.group(byColumn, "done")], [["a", "c", "e", "b"], ["d"]]);
  });

  it("matches an array under random moves, and changes only the key it places", () => {
    for (let seed = 1; seed <= 15; seed++) {
      const { cards, put, todo } = board().writer(), pick = seededRandom(seed);
      let expected: string[] = [];
      for (let step = 0; step < 250; step++) {
        const id = `c${pick(25)}`, before = pick(5) === 0 ? null : expected[pick(expected.length || 1)] ?? null;
        const others = new Map([...cards].filter(([key]) => key !== id));
        put(id, before);
        for (const [key, value] of others) assert.equal(cards.get(key), value);
        if (before !== id) {
          expected = expected.filter((key) => key !== id);
          expected.splice(before === null ? expected.length : expected.indexOf(before), 0, id);
        }
        assert.deepEqual(todo(), expected, `seed ${seed}, step ${step}`);
      }
    }
  });

  it("leaves room between cards that two writers put in one place, and after an undo", () => {
    const { writer, sync } = board();
    const ann = writer();
    for (const id of ["a", "b"]) ann.put(id);
    sync(ann);
    const bo = writer();
    ann.put("x", "b");
    bo.put("y", "b");
    sync(ann, bo);
    sync(ann, bo);
    const [, first, second] = ann.todo();
    assert.deepEqual(new Set([first, second]), new Set(["x", "y"]));
    bo.put("z", second);
    assert.deepEqual(bo.todo(), ["a", first, "z", second, "b"]);

    // x leaves, w takes its place, and x comes back to the rank it had.
    const undo = createUndoManager(ann.doc, { captureTimeout: 0 });
    ann.put("x", null, "done");
    ann.put("w", ann.todo()[1]);
    undo.undo();
    undo.undo();
    ann.put("w", ann.todo()[1]);
    assert.equal(new Set([...ann.cards.values()].map(({ rank }) => rank)).size, 5);
  });

  it("breaks ties by key when two writers generate the same rank in the same gap", () => {
    const { writer, sync } = board(), ann = writer(), bob = writer();
    // These two keys have the same four-character suffix. Send the larger key first.
    ann.put("card-8580");
    bob.put("card-539");
    const rank = ann.cards.get("card-8580")!.rank;
    assert.equal(bob.cards.get("card-539")!.rank, rank);
    sync(ann, bob);
    for (const page of [ann, bob]) assert.deepEqual(page.todo(), ["card-539", "card-8580"]);
    assert.throws(() => rankBetween(rank, rank, "new"), RangeError);
    bob.put("new", "card-8580");
    sync(bob, ann);
    for (const page of [ann, bob]) assert.deepEqual(page.todo(), ["new", "card-539", "card-8580"]);
  });

  it("places a key next to ranks that are equal or not ranks, without changing them", () => {
    const { cards, put, todo } = board().writer();
    for (const [id, rank] of Object.entries({ a: "!", b: "a0", c: "a1", d: "a1", e: "a1", f: "a2", g: "~~" })) {
      cards.set(id, { column: "todo", rank });
    }
    put("x", "d");
    assert.deepEqual(todo(), ["a", "b", "x", "c", "d", "e", "f", "g"], "before all that share a rank");
    put("x", "b");
    assert.deepEqual(todo(), ["a", "x", "b", "c", "d", "e", "f", "g"]);
    put("x");
    assert.deepEqual(todo(), ["a", "b", "c", "d", "e", "f", "x", "g"], "after the last rank");
    put("d", "c"); // One of the equal ranks moves away, so the next move has room.
    put("x", "c");
    assert.deepEqual(todo(), ["a", "b", "d", "x", "c", "e", "f", "g"]);
    cards.clear();
    cards.set("a", { column: "todo", rank: "" });
    put("x", "a");
    assert.deepEqual(todo(), ["a", "x"]);
  });

  it("needs an index ordered by a string", () => {
    const { cards, put } = board().writer();
    put("a");
    const by = (card: Card) => card.column;
    assert.throws(() => cards.rankIn(defineIndex<Card>({ by }), "todo", "b"), /with an order/);
    assert.throws(() => cards.rankIn(defineIndex<Card>({ by, compare: () => 0 }), "todo", "b"), /with an order/);
    assert.throws(() => cards.rankIn(defineIndex<Card>({ by, order: () => 1 }), "todo", "b"), /order is a string/);
    // @ts-expect-error -- Keys are strings.
    assert.throws(() => cards.rankIn(byColumn, "todo", 1), /must be strings/);
  });
});

describe("ranks with actions and undo", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only this test calls the action.
  const args: PayloadSchema<{ id: string; column: string; before: string | null }> = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as { id: string; column: string; before: string | null } }) } };
  const actions = defineActions(Board, {
    place: { args, run({ cards }, { id, column, before }) { cards.set(id, { column, rank: cards.rankIn(byColumn, column, id, before) }); } },
  });

  it("keeps these twelve keys at distinct ranks as three writers edit and undo offline", () => {
    let undone = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const pick = seededRandom(seed), server = createServer(Board, { actions });
      const writers = [0, 1, 2].map(() => {
        const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
        const doc = createClient(Board, { clientId: server.openClient(), onBatch: (batch) => { outbox.push(batch); } });
        return { doc, outbox, undo: createUndoManager(doc, { captureTimeout: 0 }) };
      });
      const receive = ({ doc }: typeof writers[number]) => {
        for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit);
      };
      for (let step = 0; step < 70; step++) {
        const writer = writers[pick(3)]!, { cards } = writer.doc.state, kind = pick(10);
        const id = `c${pick(12)}`, column = pick(3) === 0 ? "done" : "todo";
        const before = pick(3) === 0 ? null : cards.group(byColumn, column)[pick(4)] ?? null;
        if (kind < 4) writer.doc.act(actions.place, { id, column, before });
        else if (kind < 5) cards.set(id, { column, rank: cards.rankIn(byColumn, column, id, before) }); // A plain edit.
        else if (kind < 7) { if (pick(4) === 0 ? writer.undo.redo() : writer.undo.undo()) undone++; }
        else if (kind < 9) { for (const batch of writer.outbox.splice(0, 1 + pick(3))) server.receive(batch); }
        else receive(writer);
      }
      // An undo made before the server answered an action corrects itself after the answer, with another batch.
      do {
        for (const { outbox } of writers) for (const batch of outbox.splice(0)) server.receive(batch);
        writers.forEach(receive);
      } while (writers.some(({ outbox }) => outbox.length > 0));
      const cards = Object.values(server.snapshot().data.cards);
      assert.equal(new Set(cards.map(({ column, rank }) => `${column} ${rank}`)).size, cards.length, `seed ${seed}`);
      for (const { doc } of writers) assert.deepEqual(doc.state.cards.toObject(), server.snapshot().data.cards);
    }
    assert.ok(undone > 500, `${undone} undone`);
  });
});
