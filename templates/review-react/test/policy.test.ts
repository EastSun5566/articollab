import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, createServer, type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentState } from "@articollab/core";
import { reviewChecks, reviewPolicy } from "../server/policy.ts";
import { addCard, boardActions, cardsIn, moveCard, placeCard } from "../src/board.ts";
import { Review, type Shape } from "../src/schema.ts";

type Doc = ClientDocument<Shape>;

/** A server with the review policy, and writers whose batches reach it only when `deliver` sends them. */
function board() {
  const server = createServer(Review, { actions: boardActions, resolve: reviewPolicy, checks: reviewChecks });
  const writers: { doc: Doc; outbox: ClientBatch<DocumentOperation<Shape>>[] }[] = [];
  return {
    writer(): Doc {
      const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
      const doc = createClient(Review, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      writers.push({ doc, outbox });
      return doc;
    },
    /** Sends each writer's batches, in this order, and gives every writer the commits. */
    deliver(...docs: Doc[]): void {
      for (const doc of docs) {
        const outbox = writers.find((each) => each.doc === doc)?.outbox ?? [];
        for (const batch of outbox.splice(0)) {
          const { commit } = server.receive(batch);
          for (const each of writers) each.doc.receive(commit);
        }
      }
    },
    /** Changes the document as the server, which skips the policy and its checks. */
    write(edit: (state: DocumentState<Shape>) => void): void {
      const { commit } = server.write(edit);
      if (commit !== undefined) for (const each of writers) each.doc.receive(commit);
    },
    /** The document as the server has it. */
    read(): Doc {
      return createClient(Review, { clientId: "reader", snapshot: server.snapshot(), onBatch() { throw new Error("The reader does not edit"); } });
    },
  };
}

test("a writer cannot mark a proposal applied with a field update", () => {
  const { writer, deliver, read } = board();
  const a = writer();
  a.state.proposals.set("p", { kind: "move", cardId: "c", title: "Card", fromColumn: "todo", toColumn: "done", by: a.clientId, status: "pending" });
  deliver(a);
  a.state.proposals.update("p", { status: "applied" });
  deliver(a);
  assert.equal(read().state.proposals.get("p")?.status, "pending");
  assert.equal(a.state.proposals.get("p")?.status, "pending", "the dropped update disappears from its writer");
});

test("the server stamps each proposal in a batch and reuses those revisions for a retry", () => {
  const server = createServer(Review, { resolve: reviewPolicy, checks: reviewChecks });
  const doc = createClient(Review, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
  const { batch } = doc.track(() => {
    const value = {
      kind: "move", cardId: "c", title: "Card", fromColumn: "todo", toColumn: "done",
      by: doc.clientId, status: "pending", revision: "supplied-by-writer",
    } as const;
    doc.state.proposals.set("p", value);
    doc.state.proposals.set("q", value);
  });
  assert.ok(batch);
  const { commit } = server.receive(batch);
  const retry = server.receive(batch);
  assert.equal(retry.replayed, true);
  assert.equal(retry.commit, commit);
  doc.receive(commit);
  assert.deepEqual(
    ["p", "q"].map((key) => doc.state.proposals.get(key)?.revision),
    [0, 1].map((index) => JSON.stringify([doc.clientId, batch.seq, index])),
  );
});

test("text typed into a sentence another writer deletes goes with it, whichever arrives first", () => {
  for (const first of ["a", "b"] as const) {
    const { writer, deliver, read } = board();
    const seed = writer();
    seed.state.body.insert(0, "Keep this. Drop this one. End.");
    deliver(seed);
    const a = writer(), b = writer();
    a.state.body.delete(11, 15);
    for (const [offset, character] of Array.from(" now").entries()) b.state.body.insert(20 + offset, character);
    deliver(...(first === "a" ? [a, b] : [b, a]));
    for (const doc of [read(), a, b]) assert.equal(doc.state.body.toString(), "Keep this. End.", `${first} first`);
  }
});

test("text typed in a paragraph another writer drags elsewhere follows it, and its links are still checked", () => {
  for (const first of ["a", "b"] as const) {
    const { writer, deliver, read } = board();
    const seed = writer();
    seed.state.body.insert(0, "Moved\nSecond\nThird");
    deliver(seed);
    const a = writer(), b = writer();
    // Drags the first paragraph below the last, as the editor writes a drop.
    a.state.body.moveBlocks(0, 1, 3);
    b.state.body.insert(5, " safe unsafe");
    b.state.body.format(6, 4, "link", "https://example.com");
    b.state.body.format(11, 6, "link", "javascript:alert(1)");
    deliver(...(first === "a" ? [a, b] : [b, a]));
    for (const doc of [read(), a, b]) {
      assert.deepEqual(doc.state.body.toDelta(), [
        { insert: "Second\nThird\nMoved " }, { insert: "safe", attributes: { link: "https://example.com" } }, { insert: " unsafe" },
      ], `${first} first`);
    }
  }
});

test("a card renamed and moved at the same time keeps both changes, whichever arrives first", () => {
  for (const first of ["a", "b"] as const) {
    const { writer, deliver, read } = board();
    const seed = writer();
    const card = addCard(seed, "Write");
    deliver(seed);
    const a = writer(), b = writer();
    a.state.cards.update(card, { title: "Write the plan" });
    moveCard(b, card, "done");
    deliver(...(first === "a" ? [a, b] : [b, a]));
    for (const doc of [read(), a, b]) assert.deepEqual(doc.state.cards.get(card), { title: "Write the plan", column: "done" }, `${first} first`);
  }
});

test("a third card in Doing is refused, whether moved, updated or set", () => {
  const { writer, deliver, read } = board();
  const a = writer();
  const [one, two, three] = ["One", "Two", "Three"].map((title) => addCard(a, title)) as [string, string, string];
  moveCard(a, one, "doing");
  moveCard(a, two, "doing");
  deliver(a);
  a.state.cards.update(three, { column: "doing" });
  deliver(a);
  a.state.cards.set(three, { title: "Three", column: "doing" });
  deliver(a);
  a.transact(() => { placeCard(a.state, three, "doing"); });
  deliver(a);
  assert.deepEqual(cardsIn(read().state, "doing"), [one, two]);
  assert.deepEqual(read().state.cards.get(three), { title: "Three", column: "todo" });
  // Another update to a card in Doing, such as a new title, stays.
  a.state.cards.update(one, { title: "One, renamed" });
  deliver(a);
  assert.equal(read().state.cards.get(one)?.title, "One, renamed");

  // Reordering the two cards already in Doing is allowed even at capacity.
  const order = a.state.order.toArray();
  a.state.order.move(order.indexOf(two), order.indexOf(one));
  deliver(a);
  assert.deepEqual(cardsIn(read().state, "doing"), [two, one]);
});

test("the server runs a move again on its own board", async () => {
  const { writer, deliver, read } = board();
  const a = writer(), b = writer();
  const [one, two, three, done] = ["One", "Two", "Three", "Done"].map((title) => addCard(a, title)) as [string, string, string, string];
  moveCard(a, done, "done");
  deliver(a);
  // Neither sees the other's move. Both put a card right after the last one in Done.
  const late = moveCard(a, one, "done");
  moveCard(b, two, "done");
  deliver(b, a);
  assert.deepEqual(cardsIn(read().state, "done"), [done, two, one], "the later move ends last, not in the middle");
  assert.equal((await late.settled)?.status, "transformed");

  // Both move the same card into Doing, which it fills: the second finds it there, and that is fine.
  moveCard(a, one, "doing");
  deliver(a);
  const again = moveCard(a, two, "doing");
  moveCard(b, two, "doing");
  deliver(b, a);
  assert.notEqual((await again.settled)?.status, "rejected");
  assert.deepEqual(cardsIn(read().state, "doing"), [one, two]);

  // With Doing full, the page refuses the move itself.
  const refused = moveCard(a, three, "doing");
  assert.equal(refused.batch, undefined);
  assert.deepEqual((await refused.settled)?.reason, { code: "doingLimit" });

  // Someone else removes the card in the meantime.
  const gone = moveCard(a, three, "done");
  b.transact(() => { b.state.order.delete(b.state.order.toArray().indexOf(three)); b.state.cards.delete(three); });
  deliver(b, a);
  assert.deepEqual((await gone.settled)?.reason, { code: "cardGone" });
  assert.equal(read().state.cards.get(three), undefined);
  for (const doc of [a, b]) assert.deepEqual(doc.state.order.toArray(), read().state.order.toArray());
});

/** Three cards, two of them in Doing, and what became of one more batch. */
function fullBoard() {
  const { writer, deliver, read, write } = board();
  const doc = writer();
  const ids = ["A", "B", "C"].map((title) => addCard(doc, title)) as [string, string, string];
  moveCard(doc, ids[0], "doing");
  moveCard(doc, ids[1], "doing");
  deliver(doc);
  return {
    ids, doc, read, write,
    /** Makes `edit` in one batch, delivers it, and gives its outcome: "accepted", or the reason's code. */
    attempt(edit: (state: DocumentState<Shape>) => void): string {
      let outcome = "accepted";
      const off = doc.on("transform", ({ commit, reason }) => {
        assert.deepEqual(commit.operations, [], "a refused batch is undone as a whole");
        outcome = reason?.code ?? "no reason";
      });
      doc.transact(() => { edit(doc.state); });
      deliver(doc);
      off();
      return outcome;
    },
  };
}

test("the rules hold for every operation that can break them, and only for the state a batch leaves", () => {
  // Replacing a card's place on the board with a Doing card that was not on it.
  {
    const { ids: [, , c], attempt, read } = fullBoard();
    const before = read().checkpoint().snapshot.data;
    assert.equal(attempt((state) => {
      state.cards.set("d", { title: "D", column: "doing" });
      state.order.set(state.order.toArray().indexOf(c), "d");
    }), "doingLimit");
    assert.deepEqual(read().checkpoint().snapshot.data, before);
  }
  // Listing a card twice.
  {
    const { ids: [a, b, c], attempt, read } = fullBoard();
    assert.equal(attempt((state) => { state.order.push(a); }), "doingLimit");
    assert.equal(attempt((state) => { state.order.push(c); }), "cardsOnBoard");
    assert.deepEqual(cardsIn(read().state, "doing"), [a, b]);
  }
  // Making room and using it in one batch.
  {
    const { ids: [a, b, c], attempt, read } = fullBoard();
    assert.equal(attempt((state) => {
      state.cards.update(c, { column: "doing" });
      state.order.delete(state.order.toArray().indexOf(a));
      state.cards.delete(a);
    }), "accepted");
    assert.deepEqual(cardsIn(read().state, "doing"), [c, b]);
  }
  // A card that no column shows.
  {
    const { ids: [, , c], attempt } = fullBoard();
    assert.equal(attempt((state) => { state.cards.set("d", { title: "D", column: "todo" }); }), "cardsOnBoard");
    assert.equal(attempt((state) => { state.order.delete(state.order.toArray().indexOf(c)); }), "cardsOnBoard");
  }
});

test("a board that already breaks a rule can be edited and put right", () => {
  const { ids: [a, , c], attempt, write } = fullBoard();
  write((state) => {
    state.cards.update(c, { column: "doing" });
    state.cards.set("hidden", { title: "Hidden", column: "todo" });
  });
  assert.equal(attempt((state) => { state.cards.update(a, { title: "A, renamed" }); }), "accepted");
  assert.equal(attempt((state) => { state.cards.update(a, { column: "done" }); }), "accepted");
  assert.equal(attempt((state) => { state.order.push("hidden"); }), "accepted");
  assert.equal(attempt((state) => { state.cards.update(a, { column: "doing" }); }), "doingLimit");
});
