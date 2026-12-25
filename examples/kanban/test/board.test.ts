import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createClient, PayloadValidationError, type ClientBatch, type DocumentOperation } from "@articollab/core";
import { actions, Board, cardsIn, createSelection, MAX_TITLE_LENGTH, type Column, type Shape } from "../board.js";
import { createBoardServer } from "../server.ts";

/** One writer whose batches the server applies immediately. */
function writer(server = createBoardServer()) {
  const batches: ClientBatch<DocumentOperation<Shape>>[] = [];
  const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(),
    onBatch(batch) { batches.push(batch); doc.receive(server.receive(batch).commit); } });
  return {
    doc, batches,
    ids: (column: Column) => [...cardsIn(doc.state, column)],
    add: (id: string, column: Column, title = id) => doc.act(actions.addCard, { id, title, column }),
    move: (id: string, column: Column, before: string | null = null) => doc.act(actions.moveCard, { id, column, before }),
  };
}

describe("Kanban actions", () => {
  it("moves a card within a column and between columns, writing only that card", () => {
    const w = writer();
    assert.deepEqual(w.ids("todo"), ["seed-sketch", "seed-tests"]);
    w.move("seed-tests", "todo", "seed-sketch");
    assert.deepEqual(w.ids("todo"), ["seed-tests", "seed-sketch"]);
    w.move("seed-tests", "done", "seed-ship");
    assert.deepEqual([w.ids("todo"), w.ids("done")], [["seed-sketch"], ["seed-tests", "seed-ship"]]);
    w.move("seed-drag", "done", "seed-ship");
    assert.deepEqual([w.ids("doing"), w.ids("done")], [[], ["seed-tests", "seed-drag", "seed-ship"]]);
    w.move("seed-tests", "doing");
    assert.deepEqual(w.ids("doing"), ["seed-tests"], "into an empty column");
    for (const { operations } of w.batches) {
      assert.equal(operations.length, 1);
      assert.equal(operations[0]!.type, "map/update");
    }
  });

  it("sends nothing for a move to where the card is, or its own title", () => {
    const w = writer();
    w.move("seed-sketch", "todo", "seed-sketch");
    w.move("seed-sketch", "todo", "seed-tests");
    w.move("seed-tests", "todo");
    w.doc.act(actions.renameCard, { id: "seed-ship", title: "Ship articollab 0.7" });
    assert.equal(w.batches.length, 0);
  });

  it("adds a card last, renames it by its title alone, and deletes it with its votes", async () => {
    const w = writer();
    w.add("new", "todo", "New");
    assert.deepEqual(w.ids("todo"), ["seed-sketch", "seed-tests", "new"]);
    assert.deepEqual((await w.add("new", "done").settled)?.reason, { code: "cardExists" });
    w.doc.act(actions.renameCard, { id: "new", title: "Renamed" });
    assert.deepEqual(w.batches.at(-1)!.operations.map((operation) => "fields" in operation && operation.fields), [{ title: "Renamed" }]);
    w.doc.act(actions.voteCard, { id: "new" });
    assert.equal(w.doc.state.votes.get("new"), 1);
    w.doc.act(actions.deleteCard, { id: "new" });
    assert.deepEqual([w.doc.state.cards.has("new"), w.doc.state.votes.get("new")], [false, 0]);
  });

  it("refuses what the page itself can tell is wrong, and sends nothing", async () => {
    const w = writer();
    for (const title of ["", " padded ", "x".repeat(MAX_TITLE_LENGTH + 1)]) {
      assert.throws(() => w.add("new", "todo", title), PayloadValidationError);
      assert.throws(() => w.doc.act(actions.renameCard, { id: "seed-ship", title }), PayloadValidationError);
    }
    for (const change of [w.move("missing", "done"), w.doc.act(actions.voteCard, { id: "missing" }),
      w.doc.act(actions.renameCard, { id: "missing", title: "x" })]) {
      assert.deepEqual((await change.settled)?.reason, { code: "cardGone" });
    }
    w.doc.act(actions.deleteCard, { id: "missing" });
    assert.equal(w.batches.length, 0);
  });
});

describe("Selection", () => {
  it("follows a card by ID and falls back to a neighbour in its column once it is deleted", () => {
    const w = writer(), selection = createSelection(w.doc.state);
    const remove = (id: string) => { w.doc.act(actions.deleteCard, { id }); };
    assert.equal(selection.current(), undefined);
    assert.equal(selection.select("missing"), undefined);
    assert.equal(selection.select("seed-sketch"), "seed-sketch");
    w.move("seed-sketch", "done");
    w.add("last", "done");
    assert.equal(selection.current(), "seed-sketch");
    remove("seed-sketch");
    assert.equal(selection.current(), "last", "the next card of the column");
    remove("last");
    assert.equal(selection.current(), "seed-ship", "the previous card, at the end of the column");
    remove("seed-ship");
    assert.equal(selection.current(), undefined, "the column is empty");
    w.add("later", "done");
    assert.equal(selection.current(), undefined);
  });
});
