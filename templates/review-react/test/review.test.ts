import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket as NodeWebSocket } from "ws";
import type { ClientDocument } from "@articollab/core";
import { connectSync, createHttpTransport, createWebSocketTransport } from "@articollab/sync";
import { addCard, cardsIn, moveCard } from "../src/board.ts";
import { approve, proposeMove, proposeReplacement, rangeOf, type Approval } from "../src/proposals.ts";
import { Review, type Proposal, type Shape } from "../src/schema.ts";
import { start } from "../server/server.ts";

type Doc = ClientDocument<Shape>;

/** A running app on a fresh data directory. */
async function app(t: TestContext) {
  const data = await mkdtemp(join(tmpdir(), "articollab-review-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const server = await start({ port: 0, data });
  t.after(() => server.close());
  return { url: server.url, data, server };
}

/** The session cookie a browser gets when it loads the page: one person. */
async function session(url: string): Promise<string> {
  const response = await fetch(url + "/");
  await response.text();
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  assert.ok(cookie.startsWith("session="));
  return cookie;
}

/** Waits until `condition` holds, while the writers sync. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A writer over WebSocket, as the page connects. */
async function writer(t: TestContext, url: string, cookie: string) {
  class WithCookie extends NodeWebSocket { constructor(target: string) { super(target, { headers: { cookie } }); } }
  const sync = await connectSync(Review, {
    transport: createWebSocketTransport({ url: `${url.replace("http", "ws")}/sync/plan/socket`, WebSocket: WithCookie }),
  });
  t.after(() => { sync.close(); });
  return sync;
}

/**
 * A writer over HTTP whose network the test controls: `offline` fails every request before it is
 * sent, and `lose` fails a request after the server has handled it, as a dropped response would.
 */
async function httpWriter(t: TestContext, url: string, cookie: string) {
  const network = { offline: false, lose: (_body: string): boolean => false };
  const sync = await connectSync(Review, {
    transport: createHttpTransport({
      url: `${url}/sync/plan/`,
      async fetch(input, init) {
        if (network.offline) throw new TypeError("Offline");
        const headers = new Headers(init?.headers);
        headers.set("cookie", cookie);
        const response = await fetch(input, { ...init, headers });
        if (typeof init?.body === "string" && network.lose(init.body)) {
          await response.arrayBuffer();
          throw new TypeError("The response was lost");
        }
        return response;
      },
    }),
    pollInterval: 20, push: false, retry: { initialDelay: 10, maxDelay: 50 },
  });
  t.after(() => { sync.close(); });
  return { sync, network };
}

/** Approves as the person with `cookie`, through the page's own helper. */
function approveAs(url: string, cookie: string, key: string): Promise<Approval> {
  return approve("plan", key, (input, init) => fetch(input, { ...init, headers: { ...init?.headers, cookie } }), url);
}

/** Proposes replacing the first `original` in the note. */
function proposeText(doc: Doc, original: string, replacement: string, replaces?: string): string {
  const at = doc.state.body.toString().indexOf(original);
  assert.notEqual(at, -1, `the note holds “${original}”`);
  const range = rangeOf(doc, { from: doc.state.body.cursorAt(at, "right"), to: doc.state.body.cursorAt(at + original.length, "left") });
  if (typeof range === "string") return assert.fail(range);
  return proposeReplacement(doc, range, replacement, replaces);
}

const text = (doc: Doc) => doc.state.body.toString();
const proposal = (doc: Doc, key: string): Proposal | undefined => doc.state.proposals.get(key);
const statusOf = (result: Approval) => result.ok ? result.proposal.status : result.proposal?.status;

test("a replacement is proposed, approved by someone else after other edits, and revised after a conflict", async (t) => {
  const { url, data, server } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "The meeting is on Friday.");
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  assert.equal(text(b.doc), "The meeting is on Friday.", "proposing changes nothing yet");

  for (const missing of ["nothing", "constructor", "__proto__"]) {
    const result = await approveAs(url, bob, missing);
    assert.deepEqual([result.ok, !result.ok && result.error], [false, "There is no such proposal."], missing);
  }
  const own = await approveAs(url, alice, key);
  assert.deepEqual([own.ok, own.ok ? "" : own.error], [false, "Someone else must approve your proposal."]);

  // Bob edits before the selection, then approves: the replacement follows the text.
  b.doc.state.body.insert(0, "Note: ");
  await b.sync();
  const approved = await approveAs(url, bob, key);
  assert.equal(statusOf(approved), "applied");
  await until(() => text(a.doc) === "Note: The meeting is on Monday." && proposal(a.doc, key)?.status === "applied", "Alice to see it applied");

  // The response was lost, so Bob approves again: nothing changes.
  assert.equal(statusOf(await approveAs(url, bob, key)), "applied");
  await b.sync();
  assert.equal(text(b.doc), "Note: The meeting is on Monday.");

  // A conflict: Bob changes a character inside the selection before approving.
  const word = proposeText(a.doc, "meeting", "call");
  await until(() => proposal(b.doc, word) !== undefined, "Bob to see the second proposal");
  b.doc.state.body.delete(b.doc.state.body.toString().indexOf("meeting") + 1, 1);
  await b.sync();
  const conflict = await approveAs(url, bob, word);
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.proposal && { ...conflict.proposal, start: undefined, end: undefined }, {
    kind: "replace", start: undefined, end: undefined, original: "meeting", replacement: "call", by: a.doc.clientId,
    status: "conflict", reason: "The selected text changed.", current: "meting",
  });
  assert.equal(text(b.doc), "Note: The meting is on Monday.", "nothing was replaced");

  // Alice revises it with the text as it is now, and Bob approves the revision.
  await until(() => proposal(a.doc, word)?.status === "conflict", "Alice to see the conflict");
  proposeText(a.doc, "meting", "call", word);
  await a.sync();
  assert.equal(statusOf(await approveAs(url, bob, word)), "applied");
  await until(() => text(a.doc) === "Note: The call is on Monday.", "the revision to apply");

  // Proposals are part of the document, so they are saved with it.
  await server.close();
  const again = await start({ port: 0, data });
  t.after(() => again.close());
  const c = await writer(t, again.url, alice);
  assert.deepEqual([proposal(c.doc, key)?.status, proposal(c.doc, word)?.status, text(c.doc)], ["applied", "applied", "Note: The call is on Monday."]);
});

test("a replacement in a paragraph someone moved since is a conflict, and is proposed again where it is now", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "The meeting is on Friday.\nAgenda");
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  // Bob drags the first paragraph below the agenda: its text is a copy, and the range points to where it was.
  b.doc.state.body.moveBlocks(0, 1, 2);
  await b.sync();
  const conflict = await approveAs(url, bob, key);
  assert.deepEqual([conflict.ok, conflict.proposal?.status === "conflict" && conflict.proposal.reason], [false, "The selected text was deleted."]);
  assert.equal(text(b.doc), "Agenda\nThe meeting is on Friday.", "nothing was replaced");

  await until(() => proposal(a.doc, key)?.status === "conflict" && text(a.doc) === "Agenda\nThe meeting is on Friday.", "Alice to see the move and the conflict");
  proposeText(a.doc, "Friday", "Monday", key);
  await a.sync();
  assert.equal(statusOf(await approveAs(url, bob, key)), "applied");
  await until(() => text(a.doc) === "Agenda\nThe meeting is on Monday.", "the revision to apply");
});

test("a card move is approved, refused while Doing is full, and revised", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  const [x, y, z] = ["Write", "Review", "Ship"].map((title) => addCard(a.doc, title)) as [string, string, string];
  moveCard(a.doc, y, "doing");

  const key = proposeMove(a.doc, z, "doing");
  await until(() => proposal(b.doc, key) !== undefined, "Bob to see the move");
  assert.equal(statusOf(await approveAs(url, bob, key)), "applied");
  await until(() => proposal(a.doc, key)?.status === "applied", "Alice to see it applied");
  assert.deepEqual(cardsIn(a.doc.state, "doing"), [y, z], "the card is at the end of Doing");

  // Doing has two cards: approval keeps the proposal in conflict, with the reason.
  const full = proposeMove(a.doc, x, "doing");
  await a.sync();
  const refused = await approveAs(url, bob, full);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.proposal, {
    kind: "move", cardId: x, title: "Write", fromColumn: "todo", toColumn: "doing", by: a.doc.clientId,
    status: "conflict", reason: "Doing already has 2 cards.", current: "todo",
  });
  // Bob revises it to Done, so Alice can approve it.
  await until(() => proposal(b.doc, full)?.status === "conflict", "Bob to see the conflict");
  proposeMove(b.doc, x, "done", full);
  await b.sync();
  const self = await approveAs(url, bob, full);
  assert.deepEqual([self.ok, !self.ok && self.error], [false, "Someone else must approve your proposal."], "the reviser is now its author");
  assert.equal(statusOf(await approveAs(url, alice, full)), "applied");
  await until(() => cardsIn(b.doc.state, "done").includes(x), "the card to reach Done");

  // A card moved by hand before approval: the proposal sees where it is now.
  const stale = proposeMove(a.doc, y, "done");
  await a.sync();
  moveCard(b.doc, y, "todo");
  await b.sync();
  const moved = await approveAs(url, bob, stale);
  assert.deepEqual([moved.ok, moved.proposal?.status === "conflict" && moved.proposal.reason], [false, "The card has moved to another column."]);
});

test("the server keeps writers from approving, impersonating or rewriting proposals, and from filling Doing", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "Hello world");
  const applied = proposeText(a.doc, "world", "there");
  await a.sync();
  assert.equal(statusOf(await approveAs(url, bob, applied)), "applied");
  await until(() => proposal(a.doc, applied)?.status === "applied", "Alice to see it applied");
  const pending = proposeText(a.doc, "Hello", "Hi");
  await until(() => proposal(b.doc, pending) !== undefined, "Bob to see the pending one");

  const forged = (doc: Doc, key: string, value: Proposal) => doc.track(() => { doc.state.proposals.set(key, value); }).settled;
  const base = { kind: "move", cardId: "c", title: "", fromColumn: "todo", toColumn: "done" } as const;
  for (const [what, outcome] of [
    ["marks its own proposal applied", forged(a.doc, "self", { ...base, by: a.doc.clientId, status: "applied" })],
    ["proposes as another writer", forged(a.doc, "other", { ...base, by: b.doc.clientId, status: "pending" })],
    ["rewrites an applied proposal", forged(a.doc, applied, { ...base, by: a.doc.clientId, status: "pending" })],
    ["rewrites someone else's pending one", forged(b.doc, pending, { ...base, by: b.doc.clientId, status: "pending" })],
    ["withdraws someone else's", b.doc.track(() => { b.doc.state.proposals.delete(pending); }).settled],
  ] as const) {
    // The policy dropped the batch's only operation.
    assert.equal((await outcome)?.status, "rejected", what);
  }
  await a.sync(); await b.sync();
  assert.deepEqual([proposal(a.doc, "self"), proposal(a.doc, "other"), proposal(a.doc, applied)?.status, proposal(b.doc, pending)?.kind],
    [undefined, undefined, "applied", "replace"]);
  // Its author may withdraw it.
  assert.equal((await a.doc.track(() => { a.doc.state.proposals.delete(pending); }).settled)?.status, "accepted");

  // Two cards may be in Doing; a third direct move is dropped, and the card stays where it was.
  const cards = ["One", "Two", "Three"].map((title) => addCard(a.doc, title)) as [string, string, string];
  moveCard(a.doc, cards[0], "doing");
  moveCard(a.doc, cards[1], "doing");
  const third = a.doc.track(() => { moveCard(a.doc, cards[2], "doing"); });
  assert.equal((await third.settled)?.status, "transformed");
  assert.equal(a.doc.state.cards.get(cards[2])?.column, "todo");
  // Nor can a batch put cards in Doing before adding them to the board.
  moveCard(a.doc, cards[1], "todo");
  const ghosts = ["g1", "g2"];
  await a.doc.track(() => {
    for (const id of ghosts) a.doc.state.cards.set(id, { title: id, column: "doing" });
    for (const id of ghosts) a.doc.state.order.push(id);
  }).settled;
  await b.sync();
  assert.deepEqual(cardsIn(b.doc.state, "doing"), [cards[0], "g1"]);
});

test("approval refuses a proposal when the server no longer knows who made it", async (t) => {
  const { url, data, server } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice);
  a.doc.state.body.insert(0, "Ship on Friday");
  const key = proposeText(a.doc, "Friday", "Monday");
  await a.sync();
  a.close();
  // The record of who opened each writer is lost, as after a crash or a deleted file.
  await server.close();
  await rm(join(data, ".writers.json"));
  const again = await start({ port: 0, data });
  t.after(() => again.close());
  for (const cookie of [alice, bob]) {
    const result = await approveAs(again.url, cookie, key);
    assert.deepEqual([result.ok, !result.ok && result.error], [false, "The server cannot tell who made this proposal. Propose it again."]);
  }
});

test("a lost response: approving twice applies once, and a proposal whose acknowledgement was lost is sent once", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const { sync: a, network } = await httpWriter(t, url, alice);
  const b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "Ship on Friday");
  await a.sync();

  // The server applies Alice's proposal, but its answer never reaches her: she sends it again.
  let lost = 0;
  network.lose = (body) => body.includes("proposals") && lost++ === 0;
  const { value: key, settled } = a.doc.track(() => proposeText(a.doc, "Friday", "Monday"));
  assert.equal((await settled)?.status, "accepted");
  // Her client learned the outcome from the server's commits, which include its own batch, and did
  // not need to send it again. Had it resent, the server would have answered with the same commit.
  assert.equal(lost, 1, "the answer to the only request carrying the proposal was lost");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  assert.deepEqual([...b.doc.state.proposals.keys()], [key], "one proposal");

  // Two approvals at once, as from a double click or a retry: the host runs them one after the other.
  const results = await Promise.all([approveAs(url, bob, key), approveAs(url, bob, key)]);
  assert.deepEqual(results.map(statusOf), ["applied", "applied"]);
  await until(() => text(a.doc) === "Ship on Monday", "the replacement");
  await b.sync();
  assert.equal(text(b.doc), "Ship on Monday", "applied once");
});

test("offline: a proposal waits for the connection, and edits that arrive after approval still merge", async (t) => {
  const { url } = await app(t);
  const [alice, bob, carol] = [await session(url), await session(url), await session(url)];
  const { sync: a, network } = await httpWriter(t, url, alice);
  const b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "The meeting is on Friday.");
  const [todo, other] = ["Plan", "Book"].map((title) => addCard(a.doc, title)) as [string, string];
  await a.sync();
  await until(() => text(b.doc) !== "", "Bob to load the note");

  // Offline, Alice proposes. Nobody sees it until she reconnects.
  network.offline = true;
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => a.status === "retrying", "Alice to be offline");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await b.sync();
  assert.equal(proposal(b.doc, key), undefined);
  network.offline = false;
  await until(() => proposal(b.doc, key)?.status === "pending", "the proposal to arrive");

  // Alice goes offline again, edits the selected word and adds a sentence. Bob approves meanwhile:
  // the server checks the note as it has it, without her edits, so approval succeeds.
  network.offline = true;
  await until(() => a.status === "retrying" || a.status === "idle", "Alice's client to settle");
  const at = text(a.doc).indexOf("Friday");
  a.doc.state.body.delete(at + 3, 3); // "Friday" → "Fri"
  a.doc.state.body.insert(at + 3, "-ish");
  a.doc.state.body.insert(text(a.doc).length, " Bring notes.");
  assert.equal(statusOf(await approveAs(url, bob, key)), "applied");
  await until(() => text(b.doc) === "The meeting is on Monday.", "Bob to see the replacement");

  // Her edits arrive late. What she typed inside the word approval replaced goes with it, as the
  // policy deletes text typed into a concurrent deletion; her new sentence merges. Approval checked a
  // moment; it is not a lock.
  network.offline = false;
  await until(() => text(a.doc) === text(b.doc) && proposal(a.doc, key)?.status === "applied" && text(a.doc).includes("Bring"), "the late edits to merge");
  assert.equal(text(a.doc), "The meeting is on Monday. Bring notes.");

  // The same holds for cards: a move made offline and sent after an approved move wins, as the later
  // write to the card's column. A rule that must hold, like the limit on Doing, belongs in the policy.
  const move = proposeMove(b.doc, todo, "doing");
  await b.sync();
  await until(() => proposal(a.doc, move) !== undefined, "Alice to see Bob's proposal");
  network.offline = true;
  await until(() => a.status === "retrying" || a.status === "idle", "Alice's client to settle");
  moveCard(a.doc, todo, "done");
  moveCard(a.doc, other, "doing");
  assert.equal(statusOf(await approveAs(url, carol, move)), "applied");
  await until(() => b.doc.state.cards.get(todo)?.column === "doing", "the approved move");
  network.offline = false;
  await until(() => a.status === "idle" && b.doc.state.cards.get(todo)?.column === "done", "the late move to win");
  assert.equal(proposal(b.doc, move)?.status, "applied", "the proposal still reads as applied");
  assert.equal(b.doc.state.cards.get(other)?.column, "doing");
});
