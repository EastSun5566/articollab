import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket as NodeWebSocket } from "ws";
import { defineActions, type ClientCheckpoint, type ClientDocument } from "@articollab/core";
import { connectSync, createHttpTransport, createWebSocketTransport, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";
import { addCard, cardsIn, hasRoom, moveCard, placeCard } from "../src/board.ts";
import { approve, proposeMove, proposeReplacement, rangeOf, type Approval } from "../src/proposals.ts";
import { watchRefusals } from "../src/refusals.ts";
import { Review, standardSchema, type Column, type Proposal, type Shape } from "../src/schema.ts";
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
async function httpWriter(t: TestContext, url: string, cookie: string, checkpoint?: ClientCheckpoint<Shape>) {
  const network = { offline: false, lose: (_body: string): boolean => false };
  const sync = await connectSync(Review, {
    ...(checkpoint === undefined ? {} : { checkpoint }),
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
function approveAs(url: string, cookie: string, key: string, revision: string | null): Promise<Approval> {
  return approve("plan", key, revision, (input, init) => fetch(input, { ...init, headers: { ...init?.headers, cookie } }), url);
}

function postApproval(url: string, cookie: string, body: object): Promise<Response> {
  return fetch(url + "/review/plan/approve", {
    method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body),
  });
}

function revisionOf(doc: Doc, key: string): string {
  const revision = doc.state.proposals.get(key)?.revision;
  assert.ok(revision, "the writer has the server's revision");
  return revision;
}

async function assertStaleApproval(url: string, cookie: string, key: string, revision: string, current: Doc) {
  const snapshot = current.checkpoint().snapshot;
  const response = await postApproval(url, cookie, { key, revision });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "This proposal has changed. Review the current version before approving.",
    proposal: current.state.proposals.get(key),
  });
  const transport = createHttpTransport({ url: `${url}/sync/plan/`, headers: () => ({ cookie }) });
  assert.deepEqual(await transport.commitsSince(snapshot.serverSeq), { commits: [], readOnly: false }, "an outdated approval must make no commit");
  assert.deepEqual(current.checkpoint().snapshot, snapshot);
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

test("a conflict reports the current text even when it became emoji", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  const original = "a" + "x".repeat(298) + "b";
  a.doc.state.body.insert(0, `[${original}]`);
  const key = proposeText(a.doc, original, "short");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  // 298 emoji: 300 code points, as the proposal counts, but 598 UTF-16 code units.
  b.doc.state.body.delete(2, 298);
  b.doc.state.body.insert(2, "🍊".repeat(298));
  await b.sync();
  const conflict = await approveAs(url, bob, key, revisionOf(b.doc, key));
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.proposal?.status === "conflict" && [conflict.proposal.reason, conflict.proposal.current],
    ["The selected text changed.", "a" + "🍊".repeat(298) + "b"]);
});

test("a replacement is proposed, approved by someone else after other edits, and revised after a conflict", async (t) => {
  const { url, data, server } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "The meeting is on Friday.");
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  const revision = revisionOf(b.doc, key);
  assert.equal(text(b.doc), "The meeting is on Friday.", "proposing changes nothing yet");

  for (const missing of ["nothing", "constructor", "__proto__"]) {
    const result = await approveAs(url, bob, missing, null);
    assert.deepEqual([result.ok, !result.ok && result.error], [false, "There is no such proposal."], missing);
  }
  const own = await approveAs(url, alice, key, revision);
  assert.deepEqual([own.ok, own.ok ? "" : own.error], [false, "Someone else must approve your proposal."]);

  // Bob edits before the selection, then approves: the replacement follows the text.
  b.doc.state.body.insert(0, "Note: ");
  await b.sync();
  const approved = await approveAs(url, bob, key, revision);
  assert.equal(statusOf(approved), "applied");
  await until(() => text(a.doc) === "Note: The meeting is on Monday." && proposal(a.doc, key)?.status === "applied", "Alice to see it applied");

  // The response was lost, so Bob approves again: nothing changes.
  assert.equal(statusOf(await approveAs(url, bob, key, revision)), "applied");
  await b.sync();
  assert.equal(text(b.doc), "Note: The meeting is on Monday.");

  // A conflict: Bob changes a character inside the selection before approving.
  const word = proposeText(a.doc, "meeting", "call");
  await until(() => proposal(b.doc, word) !== undefined, "Bob to see the second proposal");
  const previous = revisionOf(b.doc, word);
  b.doc.state.body.delete(b.doc.state.body.toString().indexOf("meeting") + 1, 1);
  await b.sync();
  const conflict = await approveAs(url, bob, word, previous);
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.proposal && { ...conflict.proposal, start: undefined, end: undefined }, {
    kind: "replace", start: undefined, end: undefined, original: "meeting", replacement: "call", by: a.doc.clientId,
    status: "conflict", reason: "The selected text changed.", current: "meting", revision: previous,
  });
  assert.equal(text(b.doc), "Note: The meting is on Monday.", "nothing was replaced");

  // Alice revises it with the text as it is now, and Bob approves the revision.
  await until(() => proposal(a.doc, word)?.status === "conflict", "Alice to see the conflict");
  const revised = a.doc.track(() => proposeText(a.doc, "meting", "huddle", word));
  assert.equal((await revised.settled)?.status, "transformed");
  const current = revisionOf(a.doc, word);
  assert.notEqual(current, previous);
  await assertStaleApproval(url, bob, word, previous, a.doc);
  assert.equal(statusOf(await approveAs(url, bob, word, current)), "applied");
  await until(() => text(a.doc) === "Note: The huddle is on Monday.", "the revision to apply");

  // Proposals are part of the document, so they are saved with it.
  await server.close();
  const again = await start({ port: 0, data });
  t.after(() => again.close());
  const c = await writer(t, again.url, alice);
  assert.deepEqual([revisionOf(c.doc, key), revisionOf(c.doc, word), text(c.doc)], [revision, current, "Note: The huddle is on Monday."]);
});

test("a replacement in a paragraph someone moved since is a conflict, and is proposed again where it is now", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "The meeting is on Friday.\nAgenda");
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  const previous = revisionOf(b.doc, key);
  // Bob drags the first paragraph below the agenda: its text is a copy, and the range points to where it was.
  b.doc.state.body.moveBlocks(0, 1, 2);
  await b.sync();
  const conflict = await approveAs(url, bob, key, previous);
  assert.deepEqual([conflict.ok, conflict.proposal?.status === "conflict" && conflict.proposal.reason], [false, "The selected text was deleted."]);
  assert.equal(text(b.doc), "Agenda\nThe meeting is on Friday.", "nothing was replaced");

  await until(() => proposal(a.doc, key)?.status === "conflict" && text(a.doc) === "Agenda\nThe meeting is on Friday.", "Alice to see the move and the conflict");
  const revised = a.doc.track(() => proposeText(a.doc, "Friday", "Monday", key));
  assert.equal((await revised.settled)?.status, "transformed");
  const current = revisionOf(a.doc, key);
  assert.notEqual(current, previous, "a repeated replacement gets a new revision");
  await assertStaleApproval(url, bob, key, previous, a.doc);
  assert.equal(statusOf(await approveAs(url, bob, key, current)), "applied");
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
  assert.equal(statusOf(await approveAs(url, bob, key, revisionOf(b.doc, key))), "applied");
  await until(() => proposal(a.doc, key)?.status === "applied", "Alice to see it applied");
  assert.deepEqual(cardsIn(a.doc.state, "doing"), [y, z], "the card is at the end of Doing");

  // Doing has two cards: approval keeps the proposal in conflict, with the reason.
  const full = proposeMove(a.doc, x, "doing");
  await until(() => proposal(b.doc, full)?.status === "pending", "Bob to see the move into Doing");
  const previous = revisionOf(b.doc, full);
  const beforeOrder = b.doc.state.order.toArray();
  const refused = await approveAs(url, bob, full, previous);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.proposal, {
    kind: "move", cardId: x, title: "Write", fromColumn: "todo", toColumn: "doing", by: a.doc.clientId,
    status: "conflict", reason: "Doing already has 2 cards.", current: "todo", revision: previous,
  });
  // Bob revises it to Done, so Alice can approve it.
  await until(() => proposal(b.doc, full)?.status === "conflict", "Bob to see the conflict");
  assert.deepEqual(b.doc.state.order.toArray(), beforeOrder, "approval leaves order unchanged when Doing is full");
  assert.equal(b.doc.state.cards.get(x)?.column, "todo");
  const revised = b.doc.track(() => proposeMove(b.doc, x, "done", full));
  assert.equal((await revised.settled)?.status, "transformed");
  const current = revisionOf(b.doc, full);
  const self = await approveAs(url, bob, full, current);
  assert.deepEqual([self.ok, !self.ok && self.error], [false, "Someone else must approve your proposal."], "the reviser is now its author");
  await assertStaleApproval(url, alice, full, previous, b.doc);
  assert.equal(statusOf(await approveAs(url, alice, full, current)), "applied");
  await until(() => cardsIn(b.doc.state, "done").includes(x), "the card to reach Done");

  // A card moved by hand before approval: the proposal sees where it is now.
  const stale = proposeMove(a.doc, y, "done");
  await until(() => proposal(b.doc, stale)?.status === "pending", "Bob to see the second move");
  moveCard(b.doc, y, "todo");
  await b.sync();
  const moved = await approveAs(url, bob, stale, revisionOf(b.doc, stale));
  assert.deepEqual([moved.ok, moved.proposal?.status === "conflict" && moved.proposal.reason], [false, "The card has moved to another column."]);

  // A card that someone took off the board.
  const gone = proposeMove(a.doc, z, "done");
  await until(() => proposal(b.doc, gone)?.status === "pending", "Bob to see the third move");
  const removed = b.doc.track(() => { b.doc.state.order.delete(b.doc.state.order.toArray().indexOf(z)); b.doc.state.cards.delete(z); });
  assert.equal((await removed.settled)?.status, "accepted");
  const missing = await approveAs(url, bob, gone, revisionOf(b.doc, gone));
  assert.ok(missing.proposal?.status === "conflict");
  assert.deepEqual([missing.ok, missing.proposal.reason, missing.proposal.current], [false, "The card is no longer on the board.", null]);
});

test("a writer cannot run the server's own approval action by naming it", async (t) => {
  const { url } = await app(t);
  const a = await writer(t, url, await session(url));
  const id = addCard(a.doc, "Write"), key = proposeMove(a.doc, id, "done");
  await a.sync();
  const { apply } = defineActions(Review, {
    apply: {
      args: standardSchema((input): input is { readonly key: string } => typeof input === "object" && input !== null && "key" in input, "Not a key"),
      run(state) {
        const pending = state.proposals.get(key);
        assert.ok(pending?.status === "pending");
        state.proposals.set(key, { ...pending, status: "applied" });
      },
    },
  });
  await a.doc.act(apply, { key }).settled;
  assert.equal(proposal(a.doc, key)?.status, "pending");
  assert.deepEqual(cardsIn(a.doc.state, "todo"), [id]);
});

test("the server keeps writers from approving, impersonating or rewriting proposals, and from filling Doing", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  a.doc.state.body.insert(0, "Hello world");
  const applied = proposeText(a.doc, "world", "there");
  await until(() => proposal(b.doc, applied)?.status === "pending", "Bob to see the proposal");
  assert.equal(statusOf(await approveAs(url, bob, applied, revisionOf(b.doc, applied))), "applied");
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

  // Two cards may be in Doing; a third direct move is refused, and the card stays where it was.
  const cards = ["One", "Two", "Three"].map((title) => addCard(a.doc, title)) as [string, string, string];
  moveCard(a.doc, cards[0], "doing");
  moveCard(a.doc, cards[1], "doing");
  const third = a.doc.track(() => { placeCard(a.doc.state, cards[2], "doing"); });
  assert.equal((await third.settled)?.status, "rejected");
  assert.equal(a.doc.state.cards.get(cards[2])?.column, "todo");
  // Nor can a batch put cards in Doing before adding them to the board: it is refused whole.
  moveCard(a.doc, cards[1], "todo");
  const ghosts = ["g1", "g2"];
  await a.doc.track(() => {
    for (const id of ghosts) a.doc.state.cards.set(id, { title: id, column: "doing" });
    for (const id of ghosts) a.doc.state.order.push(id);
  }).settled;
  await b.sync();
  assert.deepEqual(cardsIn(b.doc.state, "doing"), [cards[0]]);
  for (const id of ghosts) assert.equal(b.doc.state.cards.get(id), undefined);
});

test("approval refuses a proposal when the server no longer knows who made it", async (t) => {
  const { url, data, server } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice);
  a.doc.state.body.insert(0, "Ship on Friday");
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(a.doc, key)?.revision !== undefined, "the proposal to be saved");
  const revision = revisionOf(a.doc, key);
  a.close();
  // The record of who opened each writer is lost, as after a crash or a deleted file.
  await server.close();
  await rm(join(data, ".writers.json"));
  const again = await start({ port: 0, data });
  t.after(() => again.close());
  for (const cookie of [alice, bob]) {
    const result = await approveAs(again.url, cookie, key, revision);
    assert.deepEqual([result.ok, !result.ok && result.error], [false, "The server cannot tell who made this proposal. Propose it again."]);
  }
});

test("an existing checkpoint can approve a legacy proposal with an explicit null revision", async (t) => {
  const { url, data, server } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice);
  const seed = a.doc.track(() => a.doc.state.body.insert(0, "Friday"));
  assert.equal((await seed.settled)?.status, "accepted");
  const range = {
    start: a.doc.state.body.cursorAt(0, "right"), end: a.doc.state.body.cursorAt(6, "left"), original: "Friday",
  };
  a.close();
  await server.close();

  // Save the shape an earlier starter would have stored, with no revision.
  const store = await openFileServerStore(join(data, "plan"));
  try {
    const old = await openServer(Review, store, { compactEvery: 1 });
    try {
      old.server.write((state) => {
        state.proposals.set("legacy", { kind: "replace", ...range, replacement: "Monday", by: a.doc.clientId, status: "pending" });
      });
    } finally { await old.close(); }
  } finally { await store.close(); }

  const again = await start({ port: 0, data });
  t.after(() => again.close());
  const b = await writer(t, again.url, bob);
  assert.equal(proposal(b.doc, "legacy")?.status, "pending");
  assert.equal(proposal(b.doc, "legacy")?.revision, undefined);
  const before = b.doc.checkpoint().snapshot;
  for (const body of [{ key: "legacy" }, { key: "legacy", revision: 1 }, { key: "legacy", revision: "" }]) {
    const response = await postApproval(again.url, bob, body);
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  await b.sync();
  assert.deepEqual(b.doc.checkpoint().snapshot, before);
  assert.equal(statusOf(await approveAs(again.url, bob, "legacy", null)), "applied");
  await until(() => text(b.doc) === "Monday", "the legacy proposal to apply");
  assert.equal(b.doc.checkpoint().snapshot.serverSeq, before.serverSeq + 1);
});

test("resubmitting identical proposal content still requires a fresh approval", async (t) => {
  const { url } = await app(t);
  const [alice, bob] = [await session(url), await session(url)];
  const a = await writer(t, url, alice), b = await writer(t, url, bob);
  const seeded = a.doc.track(() => a.doc.state.body.insert(0, "Friday"));
  await seeded.settled;
  const key = proposeText(a.doc, "Friday", "Monday");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  const original = proposal(b.doc, key)!;
  const previous = revisionOf(b.doc, key);

  await b.doc.track(() => b.doc.state.body.format(0, 6, "bold", true)).settled;
  assert.equal(statusOf(await approveAs(url, bob, key, previous)), "conflict");
  await b.doc.track(() => b.doc.state.body.format(0, 6, "bold", null)).settled;
  await until(() => proposal(a.doc, key)?.status === "conflict" && a.doc.state.body.toDelta()[0]?.attributes === undefined,
    "Alice to see the conflict and unformatted text");
  const revised = a.doc.track(() => proposeText(a.doc, "Friday", "Monday", key));
  assert.equal((await revised.settled)?.status, "transformed");
  const current = revisionOf(a.doc, key);
  assert.deepEqual(proposal(a.doc, key), { ...original, revision: current });
  assert.notEqual(current, previous);
  await assertStaleApproval(url, bob, key, previous, a.doc);
  assert.equal(statusOf(await approveAs(url, bob, key, current)), "applied");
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
  assert.equal((await settled)?.status, "transformed", "the server stamps the proposal revision");
  // Her client learned the outcome from the server's commits, which include its own batch, and did
  // not need to send it again. Had it resent, the server would have answered with the same commit.
  assert.equal(lost, 1, "the answer to the only request carrying the proposal was lost");
  await until(() => proposal(b.doc, key)?.status === "pending", "Bob to see the proposal");
  assert.deepEqual([...b.doc.state.proposals.keys()], [key], "one proposal");
  const revision = revisionOf(b.doc, key);
  assert.equal(revisionOf(a.doc, key), revision);
  const before = b.doc.checkpoint().snapshot.serverSeq;

  // Lose the first answer, then retry twice at once. The write still happens only once.
  const missing = new Error("Approval response was lost");
  await assert.rejects(approve("plan", key, revision, async (input, init) => {
    const response = await fetch(input, { ...init, headers: { ...init?.headers, cookie: bob } });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    throw missing;
  }, url), (error) => error === missing);
  const results = await Promise.all([approveAs(url, bob, key, revision), approveAs(url, bob, key, revision)]);
  assert.deepEqual(results.map(statusOf), ["applied", "applied"]);
  await until(() => text(a.doc) === "Ship on Monday", "the replacement");
  await b.sync();
  assert.equal(text(b.doc), "Ship on Monday", "applied once");
  assert.equal(b.doc.checkpoint().snapshot.serverSeq, before + 1);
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
  assert.equal(statusOf(await approveAs(url, bob, key, revisionOf(b.doc, key))), "applied");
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
  assert.equal(statusOf(await approveAs(url, carol, move, revisionOf(a.doc, move))), "applied");
  await until(() => b.doc.state.cards.get(todo)?.column === "doing", "the approved move");
  network.offline = false;
  await until(() => a.status === "idle" && b.doc.state.cards.get(todo)?.column === "done", "the late move to win");
  assert.equal(proposal(b.doc, move)?.status, "applied", "the proposal still reads as applied");
  assert.equal(b.doc.state.cards.get(other)?.column, "doing");
});

test("a delayed move loses the last Doing slot and rolls back the whole mixed batch", async (t) => {
  const { url } = await app(t);
  const { sync: a, network } = await httpWriter(t, url, await session(url));
  const bob = await session(url);
  const b = await writer(t, url, bob);
  const [first, winner, loser, d, e] = ["A", "B", "C", "D", "E"].map((title) => addCard(a.doc, title)) as [string, string, string, string, string];
  assert.equal((await moveCard(a.doc, first, "doing").settled)?.status, "accepted");
  await until(() => b.doc.state.cards.get(first)?.column === "doing", "the peer to see the first Doing card");

  network.offline = true;
  const delayed = a.doc.track(() => {
    placeCard(a.doc.state, loser, "doing");
    a.doc.state.body.insert(0, "This belongs to the same transaction.");
  });
  assert.equal(a.doc.state.cards.get(loser)?.column, "doing", "the local move is optimistic");
  assert.notEqual(text(a.doc), "");
  await until(() => a.status === "retrying", "the move to wait for reconnection");
  assert.equal((await moveCard(b.doc, winner, "doing").settled)?.status, "accepted");
  const committed = b.doc.checkpoint().snapshot;
  assert.deepEqual(cardsIn(b.doc.state, "todo"), [loser, d, e]);

  network.offline = false;
  const outcome = await delayed.settled;
  assert.equal(outcome?.status, "rejected");
  await until(() => b.doc.checkpoint().snapshot.serverSeq > committed.serverSeq, "the peer to receive the rejection");
  const reader = await writer(t, url, bob);
  for (const { doc } of [a, b, reader]) {
    const checkpoint = doc.checkpoint();
    assert.deepEqual(checkpoint.snapshot.data, committed.data);
    assert.deepEqual(cardsIn(doc.state, "todo"), [loser, d, e]);
    assert.deepEqual(cardsIn(doc.state, "doing"), [first, winner]);
    assert.equal(text(doc), "");
    assert.deepEqual(checkpoint.pendingBatches, []);
  }
});

test("a writer sees why its move was refused, also when it reloaded before the answer arrived", async (t) => {
  const { url } = await app(t);
  const cookie = await session(url);
  const { sync: a, network } = await httpWriter(t, url, cookie);
  const refusals = watchRefusals(a);
  let updates = 0;
  refusals.subscribe(() => { updates++; });
  const [one, two, three] = ["One", "Two", "Three"].map((title) => addCard(a.doc, title)) as [string, string, string];
  moveCard(a.doc, one, "doing");
  moveCard(a.doc, two, "doing");
  assert.equal(await a.sync(), true);
  assert.equal(refusals.current(), undefined);

  // A plain edit: the page itself refuses the action while it sees two cards in Doing.
  const force = () => { a.doc.transact(() => { placeCard(a.doc.state, three, "doing"); }); };
  force();
  assert.equal(await a.sync(), true);
  assert.equal(refusals.current(), "Your edit was undone: Doing can hold at most 2 cards.");
  refusals.dismiss();
  assert.deepEqual([refusals.current(), updates], [undefined, 2]);

  // The server refuses the next move, but the page closes before it hears so.
  network.lose = (body) => { network.offline = body.includes('"operations"'); return network.offline; };
  force();
  await until(() => a.status === "retrying", "the answer to be lost");
  const checkpoint = a.doc.checkpoint();
  assert.equal(checkpoint.pendingBatches.length, 1);
  a.close();

  const reloaded = await connectSync(Review, {
    checkpoint, pollInterval: 20, push: false,
    transport: createHttpTransport({
      url: `${url}/sync/plan/`,
      fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set("cookie", cookie); return fetch(input, { ...init, headers }); },
    }),
  });
  t.after(() => { reloaded.close(); });
  const after = watchRefusals(reloaded);
  await until(() => after.current() !== undefined, "the reason to arrive after the reload");
  assert.equal(after.current(), "Your edit was undone: Doing can hold at most 2 cards.");
  assert.equal(reloaded.doc.state.cards.get(three)?.column, "todo");
});

test("later moves go on when the server refuses one, also after a reload", async (t) => {
  for (const reload of [false, true]) {
    const { url } = await app(t);
    const cookie = await session(url);
    const { sync: a, network } = await httpWriter(t, url, cookie);
    const { sync: b } = await httpWriter(t, url, await session(url));
    const [one, two, three, four] = ["One", "Two", "Three", "Four"].map((title) => addCard(a.doc, title)) as [string, string, string, string];
    moveCard(a.doc, one, "doing");
    assert.equal(await a.sync(), true);
    assert.equal(await b.sync(), true);

    // Offline, the first writer still sees room in Doing, which someone else fills.
    network.offline = true;
    moveCard(a.doc, two, "doing");
    moveCard(a.doc, two, "done");
    moveCard(a.doc, three, "done"); // On the page, right after the place the first move gave the second card.
    const five = addCard(a.doc, "Five");
    moveCard(b.doc, four, "doing");
    assert.equal(await b.sync(), true);

    let sync = a;
    if (reload) {
      const checkpoint = a.doc.checkpoint();
      a.close();
      ({ sync } = await httpWriter(t, url, cookie, checkpoint));
    }
    const refusals = watchRefusals(sync);
    network.offline = false;
    await until(() => sync.status === "idle" && sync.doc.checkpoint().pendingBatches.length === 0, "the writer to go on");
    assert.equal(refusals.current(), "Your edit was undone: Doing can hold at most 2 cards.");
    assert.equal(await b.sync(), true);
    for (const { doc } of [sync, b]) {
      assert.deepEqual((["todo", "doing", "done"] as const).map((column) => cardsIn(doc.state, column)), [[five], [one, four], [two, three]]);
    }
  }
});

test("only the plain edits that depend on a refused one are undone with it, also after a reload", async (t) => {
  for (const reload of [false, true]) {
    const { url } = await app(t);
    const cookie = await session(url);
    const { sync: a, network } = await httpWriter(t, url, cookie);
    const { sync: b } = await httpWriter(t, url, await session(url));
    const [one, two, three, four] = ["One", "Two", "Three", "Four"].map((title) => addCard(a.doc, title)) as [string, string, string, string];
    moveCard(a.doc, one, "doing");
    assert.equal(await a.sync(), true);
    assert.equal(await b.sync(), true);

    // Offline, the first writer still sees room in Doing, which someone else fills.
    network.offline = true;
    assert.equal(hasRoom(a.doc.state, "doing"), true);
    const move = (doc: Doc, id: string, to: Column) => { doc.transact(() => { placeCard(doc.state, id, to); }); };
    move(a.doc, two, "doing");
    move(a.doc, two, "done"); // Applies without the move before it.
    move(a.doc, three, "done"); // Goes after the place the first move gave the second card.
    a.doc.state.body.insert(0, "Typed offline");
    moveCard(b.doc, four, "doing");
    assert.equal(hasRoom(b.doc.state, "doing"), false);
    assert.equal(await b.sync(), true);

    let sync = a, message = "Your edit was undone: Doing can hold at most 2 cards. 1 later edit that depended on it was undone too.";
    if (reload) {
      // The page closes after it was told of the refusal and before it cancelled the edit that depends on it.
      network.offline = false;
      await until(() => a.status === "blocked", "the writer to be blocked");
      const checkpoint = a.doc.checkpoint();
      a.close();
      ({ sync } = await httpWriter(t, url, cookie, checkpoint));
      message = "An earlier edit was undone. 1 later edit that depended on it was undone too.";
    }
    const refusals = watchRefusals(sync);
    network.offline = false;
    await until(() => sync.status === "idle" && sync.doc.checkpoint().pendingBatches.length === 0, "the writer to go on");
    assert.equal(refusals.current(), message);
    assert.deepEqual((["todo", "doing", "done"] as const).map((column) => cardsIn(sync.doc.state, column)), [[three], [one, four], [two]]);
    assert.equal(await b.sync(), true);
    assert.equal(b.doc.state.body.toString(), "Typed offline");

    // The next refusal has no edits that depend on it, though the last message is still shown.
    move(sync.doc, three, "doing");
    assert.equal(await sync.sync(), true);
    assert.equal(refusals.current(), "Your edit was undone: Doing can hold at most 2 cards.");
    refusals.dismiss();
    assert.equal(refusals.current(), undefined);
  }
});
