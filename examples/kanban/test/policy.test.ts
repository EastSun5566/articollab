import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  counterMap, createClient, createUndoManager, decodeClientBatch, decodeClientCheckpoint, defineDocument, map, PayloadValidationError,
  type ServerDocument,
} from "@articollab/core";
import { testRules } from "@articollab/core/testing";
import { actions, Board, cardsIn, COLUMNS, describeRefusal, type Column, type Shape } from "../board.js";
import { checks } from "../policy.ts";
import { createBoardServer } from "../server.ts";

/** Explicit, ordered delivery: tests decide when each writer sends and receives. */
function network(server: ServerDocument<Shape> = createBoardServer()) {
  function writer() {
    let sent = 0;
    const notices: string[] = [];
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    // As the page does.
    doc.on("transform", (event) => { const notice = describeRefusal(event); if (notice !== undefined) notices.push(notice); });
    return {
      doc, notices,
      add: (id: string, column: Column, title = id) => doc.act(actions.addCard, { id, title, column }),
      move: (id: string, column: Column, before: string | null = null) => doc.act(actions.moveCard, { id, column, before }),
      rename: (id: string, title: string) => doc.act(actions.renameCard, { id, title }),
      vote: (id: string) => doc.act(actions.voteCard, { id }),
      remove: (id: string) => doc.act(actions.deleteCard, { id }),
      title: (id: string) => doc.state.cards.get(id)?.title,
      /** Sends every unsent batch. */
      send() {
        for (const batch of doc.checkpoint().pendingBatches) if (batch.seq > sent) { sent = batch.seq; server.receive(batch); }
      },
      /** Receives every commit it has not seen yet. */
      receive() {
        for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit);
      },
      columns: () => COLUMNS.map((column) => [...cardsIn(doc.state, column)]),
    };
  }
  /** Sends the writers' edits in this order, until none has more to send, and checks that all see the same. */
  function sync(...writers: ReturnType<typeof writer>[]) {
    do {
      for (const each of writers) each.send();
      for (const each of writers) each.receive();
    } while (writers.some(({ doc }) => doc.checkpoint().pendingBatches.length > 0));
    const { data } = server.snapshot();
    for (const { doc } of writers) assert.deepEqual([doc.state.cards.toObject(), doc.state.votes.toObject()], [data.cards, data.votes]);
  }
  return { server, writer, sync };
}

describe("Kanban board under concurrent edits", () => {
  it("keeps one copy of a card two writers move at once: the later move wins whole", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.move("seed-drag", "done", "seed-ship");
    b.move("seed-drag", "todo", "seed-tests");
    n.sync(a, b);
    assert.deepEqual(a.columns(), [["seed-sketch", "seed-drag", "seed-tests"], [], ["seed-ship"]]);
    assert.deepEqual([a.notices, b.notices], [[], []]);
  });

  it("puts a card before the one its writer chose, wherever that is by then", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.move("seed-ship", "todo", "seed-sketch");
    a.add("new", "todo");
    b.move("seed-drag", "todo", "seed-tests");
    n.sync(a, b);
    assert.deepEqual(b.columns()[0], ["seed-ship", "seed-sketch", "seed-drag", "seed-tests", "new"]);
    // The chosen card has left the column: last.
    a.move("seed-tests", "done");
    b.move("seed-ship", "todo", "seed-tests");
    n.sync(a, b);
    assert.deepEqual(b.columns()[0], ["seed-sketch", "seed-drag", "new", "seed-ship"]);
  });

  it("keeps cards that two writers put in one place apart, so another still fits between them", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.move("seed-drag", "todo", "seed-tests");
    b.move("seed-ship", "todo", "seed-tests");
    n.sync(a, b);
    assert.deepEqual(a.columns()[0], ["seed-sketch", "seed-drag", "seed-ship", "seed-tests"]);
    a.add("new", "doing");
    a.move("new", "todo", "seed-ship");
    n.sync(a, b);
    assert.deepEqual(b.columns()[0], ["seed-sketch", "seed-drag", "new", "seed-ship", "seed-tests"]);
  });

  it("applies a rename and a concurrent move to the same card, in either order", () => {
    for (const first of [0, 1]) {
      const n = network(), a = n.writer(), b = n.writer();
      a.move("seed-tests", "done");
      b.rename("seed-tests", "Write policy tests");
      n.sync(...(first === 0 ? [a, b] : [b, a]));
      assert.deepEqual([a.title("seed-tests"), a.columns()[2]], ["Write policy tests", ["seed-ship", "seed-tests"]]);
      assert.deepEqual([a.notices, b.notices], [[], []]);
    }
  });

  it("refuses edits of a card another writer deleted, and tells their writer once the server decides", async () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.vote("seed-sketch");
    n.sync(a, b);
    a.remove("seed-sketch");
    const late = [b.rename("seed-sketch", "Too late"), b.move("seed-sketch", "done"), b.vote("seed-sketch"), b.remove("seed-sketch")];
    b.rename("seed-ship", "Kept");
    a.send();
    b.receive();
    assert.deepEqual(b.notices, [], "nothing is reported before the server decides");
    n.sync(b, a);
    for (const { settled } of late) assert.equal((await settled)?.status, "rejected");
    assert.deepEqual([a.notices, b.notices], [[], [
      "Not saved: “Too late”. Another writer deleted this card.",
      "Not moved: another writer deleted that card.",
      "Vote not counted: another writer deleted this card.",
    ]]);
    assert.deepEqual([a.doc.state.votes.toObject(), a.title("seed-ship")], [{}, "Kept"]);
  });

  it("reports a lost rename restored from a checkpoint, through the same event", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.remove("seed-tests");
    a.send();
    b.rename("seed-tests", "Typed before the reload");
    // The page reloads: a new client from B's checkpoint listens as before.
    const saved = decodeClientCheckpoint(Board, JSON.parse(JSON.stringify(b.doc.checkpoint())));
    const restored = createClient(Board, { clientId: saved.clientId, checkpoint: saved, onBatch() {} });
    const notices: (string | undefined)[] = [];
    restored.on("transform", (event) => notices.push(describeRefusal(event)));
    n.server.receive(saved.pendingBatches[0]!);
    for (const commit of n.server.commitsSince(saved.snapshot.serverSeq)!) restored.receive(commit);
    assert.deepEqual(notices, ["Not saved: “Typed before the reload”. Another writer deleted this card."]);
  });

  it("counts every concurrent vote, where a number in the card would keep only the last", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.vote("seed-ship"); a.vote("seed-ship");
    b.vote("seed-ship");
    assert.equal(b.doc.state.votes.get("seed-ship"), 1, "each writer sees its own votes at once");
    n.sync(a, b);
    assert.deepEqual(n.server.snapshot().data.votes, { "seed-ship": 3 });
  });
});

describe("Server checks", () => {
  it("refuses a page that skips the actions and the schemas", () => {
    const n = network();
    const Unchecked = defineDocument({ cards: map<{ title: string; column: string; rank: string }>(), votes: counterMap() });
    const attempt = (edit: (state: ReturnType<typeof createClient<typeof Unchecked.definition>>["state"]) => void) => {
      const rogue = createClient(Unchecked, { clientId: n.server.openClient(), snapshot: n.server.snapshot(), onBatch() {} });
      rogue.transact(() => { edit(rogue.state); });
      return n.server.receive(decodeClientBatch(Board, JSON.parse(JSON.stringify(rogue.checkpoint().pendingBatches[0])))).commit;
    };
    const before = n.server.snapshot().data;
    assert.throws(() => attempt(({ cards }) => { cards.set("x", { title: "x", column: "trash", rank: "a0" }); }),
      (error) => error instanceof PayloadValidationError && error.message.startsWith("Invalid payload at /cards/x: A card has a title"));
    assert.deepEqual(attempt(({ votes }) => { votes.add("missing", 5); }).reason, { code: "cardGone", detail: { id: "missing" } });
    n.server.write(({ votes }) => { votes.add("seed-ship", 1); });
    assert.deepEqual(attempt(({ cards }) => { cards.delete("seed-ship"); }).reason, { code: "cardHasVotes", detail: { id: "seed-ship" } });
    assert.deepEqual(attempt(({ cards, votes }) => { cards.delete("seed-ship"); votes.delete("seed-ship"); }).reason, undefined);
    assert.equal(Object.keys(n.server.snapshot().data.cards).length, Object.keys(before.cards).length - 1);
  });
});

describe("Undo on the board", () => {
  it("undoes and redoes adding, moving, renaming and deleting cards", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    b.vote("seed-drag"); b.vote("seed-drag");
    n.sync(a, b);
    const view = () => [a.columns(), a.title("new"), a.title("seed-drag"), a.doc.state.votes.toObject()];
    const views = [view()];
    for (const edit of [
      () => a.add("new", "todo"), () => a.move("new", "done", "seed-ship"), () => a.rename("new", "Renamed"),
      () => a.move("seed-tests", "todo", "seed-sketch"), () => a.vote("seed-drag"), () => a.remove("seed-drag"),
    ]) { edit(); n.sync(a, b); views.push(view()); }
    for (let index = views.length - 1; index > 0; index--) {
      assert.equal(history.undo(), true);
      n.sync(a, b);
      assert.deepEqual(view(), views[index - 1], `undo to ${index - 1}`);
    }
    for (let index = 1; index < views.length; index++) {
      assert.equal(history.redo(), true);
      n.sync(a, b);
      assert.deepEqual(view(), views[index], `redo to ${index}`);
    }
    assert.deepEqual([a.notices, b.notices], [[], []]);
  });

  it("leaves another writer's later rename and a deleted card alone", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.rename("seed-tests", "Mine");
    a.rename("seed-ship", "Mine too");
    n.sync(a, b);
    b.rename("seed-ship", "Theirs");
    b.remove("seed-tests");
    n.sync(b, a);
    assert.equal(history.undo(), false, "both renames were superseded");
    assert.deepEqual([a.title("seed-ship"), a.title("seed-tests")], ["Theirs", undefined]);
  });

  it("keeps another writer's move when a rename is undone", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.rename("seed-tests", "Mine");
    n.sync(a, b);
    b.move("seed-tests", "done");
    n.sync(b, a);
    assert.equal(history.undo(), true);
    n.sync(a, b);
    assert.deepEqual([b.title("seed-tests"), b.columns()[2]], ["Write board tests", ["seed-ship", "seed-tests"]]);
  });

  it("tells a writer whose undo came after the card was deleted, or got a vote", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.add("new", "todo");
    a.vote("seed-ship");
    a.rename("seed-tests", "Renamed");
    n.sync(a, b);
    b.vote("new");
    b.remove("seed-ship");
    b.remove("seed-tests");
    b.send();
    for (let step = 0; step < 3; step++) assert.ok(history.undo(), "before A hears of B's edits");
    n.sync(a, b);
    assert.deepEqual(a.notices, [
      "Not undone: another writer deleted this card.",
      "Not undone: another writer deleted this card.",
      "Not undone: another writer has voted for this card.",
    ]);
    assert.deepEqual([a.title("new"), a.doc.state.votes.toObject()], ["new", { new: 1 }]);
  });
});

it("keeps every vote with a card, whatever writers send", () => {
  const { actions: made, reasons } = testRules(Board, {
    server: { actions, checks },
    start(state) {
      state.cards.set("a", { title: "A", column: "todo", rank: "a" });
      state.cards.set("b", { title: "B", column: "doing", rank: "b" });
      state.votes.add("a", 1);
    },
    args: {
      addCard: [{ id: "c", title: "C", column: "done" }],
      moveCard: [{ id: "a", column: "doing", before: "b" }],
      renameCard: [{ id: "a", title: "New" }],
      voteCard: [{ id: "a" }],
      deleteCard: [{ id: "a" }],
    },
    rules: {
      votesHaveCards({ after }) {
        for (const id of after.votes.keys()) assert.ok(after.cards.has(id), `${id} has votes and no card`);
      },
    },
  });
  // The random edits got as far as every action and check.
  for (const name of Object.keys(actions)) assert.ok((made[name] ?? 0) > 0, name);
  for (const name of Object.keys(checks)) assert.ok((reasons[name] ?? 0) > 0, name);
});
