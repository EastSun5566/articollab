import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { createClient, createServer } from "@articollab/core";
import { readDocumentId } from "../../shared/writer-store.js";
import { keepSafeLinks, Note } from "../schema.js";
import { startRichEditorServer } from "../server.ts";

const initial = "The meeting is on Friday.";
const first = 18, last = 24;

async function fixture(t: TestContext) {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const documentId = await readDocumentId(host.url);
  function writer() {
    const doc = createClient(Note, {
      clientId: server.openClient(), snapshot: server.snapshot(),
      onBatch(batch) { doc.receive(server.receive(batch).commit); },
    });
    return doc;
  }
  const a = writer();
  a.state.body.insert(0, initial);
  const target = {
    start: a.state.body.cursorAt(first, "right"), end: a.state.body.cursorAt(last, "left"),
    original: "Friday", replacement: "Monday",
  };
  function post(path: string, body: object) {
    return fetch(host.url + path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, ...body }),
    });
  }
  return {
    url: host.url, server, writer, target, post,
    propose: () => post("/proposal", target), approve: (id: string) => post("/proposal/approve", { id }),
  };
}

async function proposalOf(response: Response, status: number, state: string) {
  assert.equal(response.status, status);
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "proposal" in body);
  const proposal = body.proposal;
  assert.ok(proposal && typeof proposal === "object" && "id" in proposal && typeof proposal.id === "string");
  assert.ok("status" in proposal);
  assert.equal(proposal.status, state);
  return { ...proposal, id: proposal.id };
}

it("applies an unchanged selection once while preserving insertions before it and at both edges", async (t) => {
  const f = await fixture(t);
  const before = f.server.snapshot();
  const pending = await proposalOf(await f.propose(), 201, "pending");
  assert.deepEqual(f.server.snapshot(), before);
  const read = await fetch(f.url + "/proposal");
  assert.equal(read.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await proposalOf(read, 200, "pending"), pending);
  const peer = f.writer();
  peer.transact(() => {
    peer.state.body.insert(0, "📅 ");
    peer.state.body.insert(first + 2, "next ");
    peer.state.body.insert(last + 7, " morning");
  });
  const watermark = f.server.snapshot().serverSeq;
  const sessions = f.server.listClients();
  const [approved, duplicate] = await Promise.all([
    f.approve(pending.id).then((response) => proposalOf(response, 200, "applied")),
    f.approve(pending.id).then((response) => proposalOf(response, 200, "applied")),
  ]);
  assert.deepEqual(duplicate, approved);
  const accepted = f.server.snapshot();
  assert.equal(accepted.serverSeq, watermark + 1);
  assert.equal(accepted.data.body.value, "📅 The meeting is on next Monday morning.");
  assert.deepEqual(f.server.listClients(), sessions, "the temporary approval writer is closed");
  assert.deepEqual(await proposalOf(await f.approve(pending.id), 200, "applied"), approved);
  assert.deepEqual(f.server.snapshot(), accepted);
});

type NoteText = ReturnType<typeof createClient<typeof Note.definition>>["state"]["body"];
const conflicts: ReadonlyArray<readonly [string, (body: NoteText) => void, string | null]> = [
  ["edited", (body) => { body.delete(first + 2, 1); body.insert(first + 2, "y"); }, "Fryday"],
  ["deleted", (body) => { body.delete(first, last - first); }, null],
  ["formatted", (body) => { body.format(first, last - first, "bold", true); }, "Friday"],
];
for (const [name, change, current] of conflicts) {
  it("keeps the proposal when its target was " + name, async (t) => {
    const f = await fixture(t);
    const pending = await proposalOf(await f.propose(), 201, "pending");
    const peer = f.writer();
    peer.transact(() => { change(peer.state.body); });
    const before = f.server.snapshot();
    const sessions = f.server.listClients();
    const conflict = await proposalOf(await f.approve(pending.id), 409, "conflict");
    assert.deepEqual(conflict, { ...pending, status: "conflict", current, reason:
      name === "edited" ? "The selected text changed." : name === "formatted"
        ? "The selected text now has formatting." : "The original range is no longer available." });
    assert.deepEqual(f.server.snapshot(), before);
    assert.deepEqual(f.server.listClients(), sessions);
  });
}

it("revises a conflict under a new ID and refuses to approve the old proposal", async (t) => {
  const f = await fixture(t);
  const pending = await proposalOf(await f.propose(), 201, "pending");
  const peer = f.writer();
  peer.transact(() => { peer.state.body.delete(first + 2, 1); peer.state.body.insert(first + 2, "y"); });
  await proposalOf(await f.approve(pending.id), 409, "conflict");
  const before = f.server.snapshot();
  const revised = await proposalOf(await f.post("/proposal", {
    ...f.target, original: "Fryday", replacement: "Sunday", replaces: pending.id,
  }), 201, "pending");
  assert.notEqual(revised.id, pending.id);
  assert.equal((await f.approve(pending.id)).status, 409);
  assert.deepEqual(f.server.snapshot(), before);
  await proposalOf(await f.approve(revised.id), 200, "applied");
  assert.equal(f.server.snapshot().data.body.value, "The meeting is on Sunday.");
  assert.equal(f.server.snapshot().serverSeq, before.serverSeq + 1);
});

it("rejects malformed proposals, stale document IDs and a second pending proposal", async (t) => {
  const f = await fixture(t);
  const before = f.server.snapshot();
  for (const overwrites of [
    { start: { anchor: null, bind: "right" } }, { end: { ...f.target.end, bind: "right" } },
    { original: "" }, { replacement: "new\nline" }, { replacement: "😀".repeat(513) },
  ]) assert.equal((await f.post("/proposal", { ...f.target, ...overwrites })).status, 400);
  assert.equal((await f.post("/proposal", { ...f.target, replacement: "x".repeat(20_000) })).status, 413);
  assert.equal((await f.post("/proposal", { ...f.target, documentId: "old" })).status, 409);
  assert.deepEqual(await (await fetch(f.url + "/proposal")).json(), { proposal: null });
  const saved = await proposalOf(await f.propose(), 201, "pending");
  assert.deepEqual(await proposalOf(await f.propose(), 409, "pending"),
    saved, "a second submission keeps the current pending proposal");
  assert.equal((await f.post("/proposal/approve", { id: saved.id, documentId: "old" })).status, 409);
  assert.deepEqual(f.server.snapshot(), before);
});
