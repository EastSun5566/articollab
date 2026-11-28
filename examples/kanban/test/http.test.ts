import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { IDBFactory } from "fake-indexeddb";
import { CheckpointLockedError, connectSync, createHttpTransport, openIndexedDbStore } from "@articollab/sync";
import { createOfflineSwitch } from "../../shared/sync-ui.js";
import { addCard, Board, cardsIn, COLUMNS, deleteCard, findCard, moveCard, onDroppedEdits, renameCard } from "../board.js";
import { createBoardServer, SEED_CARDS, startKanbanServer } from "../server.ts";

/** Waits for `condition` with real timers: writers synchronize on their own. */
async function until(condition: () => boolean, what: string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function documentIdOf(url: string): Promise<string> {
  const response = await fetch(url + "/document");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body: unknown = await response.json();
  assert.ok(typeof body === "object" && body !== null && "documentId" in body && typeof body.documentId === "string");
  return body.documentId;
}

async function proposalRequest(url: string, expected: number, body?: object, path = "/proposal") {
  return readProposalResponse(await fetch(url + path, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), expected);
}

async function readProposalResponse(response: Response, expected: number) {
  assert.equal(response.status, expected);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const reply: unknown = await response.json();
  assert.ok(typeof reply === "object" && reply !== null && "proposal" in reply);
  const proposal = reply.proposal;
  if (proposal === null) return null;
  assert.ok(typeof proposal === "object" && "id" in proposal && typeof proposal.id === "string" && "status" in proposal);
  return { ...proposal, id: proposal.id };
}

async function fixture(t: TestContext) {
  const server = createBoardServer();
  const host = await startKanbanServer(server);
  const stops: (() => void)[] = [];
  t.after(async () => { for (const stop of stops) stop(); await host.close(); });
  async function connect() {
    const network = createOfflineSwitch();
    const sync = await connectSync(Board, { pollInterval: 0, retry: { initialDelay: 20, maxDelay: 100 },
      transport: createHttpTransport({ url: host.url + "/sync/", fetch: network.fetch }) });
    // What the page tells this writer: edits the server dropped because a peer deleted the card first.
    const notices: string[] = [];
    const stopNotices = onDroppedEdits(sync.doc, (message) => notices.push(message));
    const rename = (cardId: string, title: string) => renameCard(sync.doc, cardId, title);
    stops.push(() => { stopNotices(); sync.close(); });
    await sync.sync();
    await until(() => sync.push === "open", "the push channel");
    return { sync, network, notices, rename,
      board: () => [sync.doc.state.order.toArray(), sync.doc.state.columns.toObject(), sync.doc.state.titles.toObject()],
      settled: () => sync.doc.checkpoint().pendingBatches.length === 0 && sync.doc.checkpoint().snapshot.serverSeq === server.snapshot().serverSeq,
    };
  }
  const serverBoard = () => { const { data } = server.snapshot(); return [data.order.values, data.columns, data.titles]; };
  return { host, server, connect, serverBoard };
}

describe("Kanban board over HTTP", { timeout: 30_000 }, () => {
  it("proposes without editing and commits the latest move once across concurrent approvals", async (t) => {
    const f = await fixture(t), a = await f.connect(), b = await f.connect();
    const documentId = await documentIdOf(f.host.url);
    const approve = (id: string) => proposalRequest(f.host.url, 200, { documentId, id }, "/proposal/approve");
    const before = f.server.checkpoint();
    const proposal = await proposalRequest(f.host.url, 201, {
      documentId, cardId: "seed-sketch", fromColumn: "todo", toColumn: "doing",
    });
    assert.ok(proposal);
    assert.deepEqual(proposal, {
      id: proposal.id, status: "pending", cardId: "seed-sketch", title: "Sketch the release notes",
      fromColumn: "todo", toColumn: "doing",
    });
    assert.deepEqual(await proposalRequest(f.host.url, 200), proposal);
    assert.deepEqual(f.server.checkpoint(), before);

    // Neither a rename nor a reorder within the source column invalidates a cross-column move.
    a.sync.doc.transact(() => {
      renameCard(a.sync.doc, "seed-sketch", "Renamed draft");
      moveCard(a.sync.doc, "seed-sketch", "todo", 2);
    });
    await until(() => a.settled() && b.settled(), "rename and reorder");
    const snapshot = f.server.snapshot();
    const [first, concurrent] = await Promise.all([approve(proposal.id), approve(proposal.id)]);
    assert.deepEqual(first, { ...proposal, status: "applied" });
    assert.deepEqual(concurrent, first);
    assert.deepEqual(await approve(proposal.id), first);
    const commit = f.server.commitsSince(snapshot.serverSeq);
    assert.equal(commit?.length, 1);
    assert.deepEqual(commit?.[0]?.operations.map(({ type }) => type), ["list/move", "map/set"]);
    assert.deepEqual(f.server.checkpoint().clients.map(({ clientId }) => clientId), before.clients.map(({ clientId }) => clientId));
    await until(() => a.settled() && b.settled(), "approved move on both SSE readers");
    for (const writer of [a, b]) {
      assert.deepEqual(cardsIn(writer.sync.doc, "doing"), ["seed-drag", "seed-sketch"]);
      assert.equal(findCard(writer.sync.doc, "seed-sketch")?.card.title, "Renamed draft");
      assert.deepEqual(writer.board(), f.serverBoard());
    }
  });

  it("keeps a full-column conflict and requires approval of the revision", async (t) => {
    const f = await fixture(t), a = await f.connect(), b = await f.connect();
    const documentId = await documentIdOf(f.host.url);
    const move = { documentId, cardId: "seed-sketch", fromColumn: "todo", toColumn: "doing" };
    const submit = (id: string, status: number) =>
      proposalRequest(f.host.url, status, { documentId, id }, "/proposal/approve");
    const proposal = await proposalRequest(f.host.url, 201, move);
    assert.ok(proposal);
    addCard(b.sync.doc, "doing", "Fills the second slot", "filler");
    await until(() => a.settled() && b.settled(), "ordinary addition to Doing");
    assert.deepEqual(cardsIn(a.sync.doc, "doing"), ["seed-drag", "filler"]);
    const full = f.server.checkpoint();

    const conflict = await submit(proposal.id, 409);
    assert.deepEqual(conflict, { ...proposal, status: "conflict", currentColumn: "todo", reason: "Doing already has two or more cards." });
    assert.deepEqual(await submit(proposal.id, 409), conflict);
    assert.deepEqual(f.server.checkpoint(), full);

    addCard(b.sync.doc, "doing", "Ordinary additions can exceed the review limit", "extra");
    await until(() => a.settled() && b.settled(), "ordinary addition beyond the review limit");
    assert.deepEqual(cardsIn(a.sync.doc, "doing"), ["seed-drag", "filler", "extra"]);
    const beforeRevision = f.server.checkpoint();
    assert.deepEqual(await proposalRequest(f.host.url, 409, move), conflict);
    assert.deepEqual(await proposalRequest(f.host.url, 409, { ...move, replaces: proposal.id, fromColumn: "done" }), conflict);
    const revised = await proposalRequest(f.host.url, 201, { ...move, replaces: proposal.id, toColumn: "done" });
    assert.ok(revised);
    assert.notEqual(revised.id, proposal.id);
    assert.equal(revised.status, "pending");
    assert.deepEqual(await submit(proposal.id, 409), revised);
    assert.deepEqual(f.server.checkpoint(), beforeRevision);
    assert.deepEqual(await submit(revised.id, 200), { ...revised, status: "applied" });
    assert.equal(f.server.snapshot().serverSeq, beforeRevision.snapshot.serverSeq + 1);
    await until(() => a.settled() && b.settled(), "revised move on both SSE readers");
    for (const writer of [a, b]) {
      assert.deepEqual(cardsIn(writer.sync.doc, "done"), ["seed-ship", "seed-sketch"]);
      assert.deepEqual(writer.board(), f.serverBoard());
    }
  });

  for (const change of ["move", "delete"] as const) {
    it(`reports a card another writer chose to ${change} after the proposal`, async (t) => {
      const f = await fixture(t), b = await f.connect();
      const documentId = await documentIdOf(f.host.url);
      const proposal = await proposalRequest(f.host.url, 201, {
        documentId, cardId: "seed-sketch", fromColumn: "todo", toColumn: "doing",
      });
      assert.ok(proposal);
      if (change === "move") moveCard(b.sync.doc, "seed-sketch", "done", 1);
      else deleteCard(b.sync.doc, "seed-sketch");
      await until(() => b.settled(), "B's edit settled");
      const before = f.server.checkpoint();
      assert.deepEqual(
        await proposalRequest(f.host.url, 409, { documentId, id: proposal.id }, "/proposal/approve"),
        { ...proposal, status: "conflict", currentColumn: change === "move" ? "done" : null,
          reason: change === "move" ? "The card has moved to another column." : "The card is no longer on the board." },
      );
      assert.deepEqual(f.server.checkpoint(), before);
    });
  }

  it("rejects malformed and stale proposal requests and starts empty on each host", async (t) => {
    const f = await fixture(t);
    const documentId = await documentIdOf(f.host.url);
    const move = { documentId, cardId: "seed-sketch", fromColumn: "todo", toColumn: "doing" };
    const before = f.server.checkpoint();
    for (const input of [{ ...move, fromColumn: "doing" }, { ...move, toColumn: "other" },
      { ...move, cardId: "" }, { ...move, title: "untrusted title" }, { ...move, replaces: 42 }]) {
      assert.equal(await proposalRequest(f.host.url, 400, input), null);
    }
    for (const input of [{ ...move, documentId: "old" }, { ...move, fromColumn: "done" }, { ...move, cardId: "missing" }]) {
      assert.equal(await proposalRequest(f.host.url, 409, input), null);
    }
    assert.equal(await proposalRequest(f.host.url, 400, { documentId, id: 1 }, "/proposal/approve"), null);
    for (const [body, status] of [["{", 400], [JSON.stringify({ ...move, cardId: "x".repeat(17_000) }), 413]] as const) {
      const response = await fetch(f.host.url + "/proposal", {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      });
      assert.equal(await readProposalResponse(response, status), null);
    }
    const proposal = await proposalRequest(f.host.url, 201, move);
    assert.ok(proposal);
    const second = await startKanbanServer();
    t.after(() => second.close());
    assert.equal(await proposalRequest(second.url, 200), null);
    assert.equal(await proposalRequest(second.url, 409, { documentId, id: proposal.id }, "/proposal/approve"), null);
    assert.deepEqual(await proposalRequest(f.host.url, 200), proposal);
    assert.deepEqual(f.server.checkpoint(), before);
  });

  it("starts from the seeded cards and converges both writers without explicit syncs", async (t) => {
    const f = await fixture(t), a = await f.connect(), b = await f.connect();
    assert.deepEqual(COLUMNS.flatMap((column) => cardsIn(a.sync.doc, column)), SEED_CARDS.map(({ id }) => id));
    assert.deepEqual(a.sync.doc.state.titles.toObject(), Object.fromEntries(SEED_CARDS.map(({ id, title }) => [id, title])));
    assert.deepEqual(COLUMNS.map((column) => cardsIn(a.sync.doc, column).length), [2, 1, 1]);
    moveCard(a.sync.doc, "seed-drag", "done", 0);
    addCard(b.sync.doc, "doing", "From B", "from-b");
    await until(() => a.settled() && b.settled() && f.server.snapshot().serverSeq === 6, "convergence");
    assert.deepEqual(a.board(), f.serverBoard());
    assert.deepEqual(b.board(), f.serverBoard());
    assert.equal(findCard(b.sync.doc, "seed-drag")?.column, "done");
  });

  it("applies an offline rename to a card another writer moved meanwhile", async (t) => {
    const f = await fixture(t), a = await f.connect(), b = await f.connect();
    a.network.set(true);
    a.rename("seed-tests", "Renamed offline");
    await until(() => a.sync.status === "retrying", "A to notice it is offline");
    moveCard(b.sync.doc, "seed-tests", "done", 1);
    await until(() => b.settled(), "B's move");
    a.network.set(false);
    void a.sync.sync().catch(() => {});
    await until(() => a.settled() && b.settled(), "convergence");
    for (const writer of [a, b]) {
      const found = findCard(writer.sync.doc, "seed-tests");
      assert.deepEqual([found?.column, found?.index, found?.card], ["done", 1, { id: "seed-tests", title: "Renamed offline" }]);
      assert.deepEqual(writer.board(), f.serverBoard());
    }
    assert.deepEqual(a.notices, []);
  });

  it("reports an offline rename of a card another writer deleted meanwhile, leaving no orphan data", async (t) => {
    const f = await fixture(t), a = await f.connect(), b = await f.connect();
    a.network.set(true);
    a.rename("seed-sketch", "Lost rename");
    deleteCard(b.sync.doc, "seed-sketch");
    await until(() => b.settled(), "B's delete");
    a.network.set(false);
    void a.sync.sync().catch(() => {});
    await until(() => a.settled() && b.settled() && a.notices.length === 1, "the lost rename");
    assert.deepEqual(a.notices, ["Not saved: “Lost rename”. Another writer deleted this card."]);
    for (const writer of [a, b]) {
      assert.equal(findCard(writer.sync.doc, "seed-sketch"), undefined);
      assert.equal(writer.sync.doc.state.titles.has("seed-sketch"), false);
      assert.deepEqual(writer.board(), f.serverBoard());
    }
  });

  it("keeps a writer's unsent edits across a reload or a closed tab and sends them once it is back online", async (t) => {
    const f = await fixture(t), b = await f.connect();
    const documentId = await documentIdOf(f.host.url);
    assert.equal(await documentIdOf(f.host.url), documentId, "stable while the server runs");
    const other = await startKanbanServer();
    const otherId = await documentIdOf(other.url);
    await other.close();
    assert.notEqual(otherId, documentId, "each server start is a new document");

    // The same browser profile across the reload: one IndexedDB, one lock manager.
    const indexedDB = new IDBFactory();
    const open = () => openIndexedDbStore({ database: "articollab-kanban", key: `${documentId}:A`, slots: 2, indexedDB });
    const network = createOfflineSwitch();
    const transport = () => createHttpTransport({ url: f.host.url + "/sync/", fetch: network.fetch });
    const before = await connectSync(Board, { pollInterval: 0, retry: { initialDelay: 20, maxDelay: 100 }, store: await open(), transport: transport() });
    await before.sync();
    // A second tab takes the other slot and runs its own writer, with its own network.
    const tabNetwork = createOfflineSwitch();
    const tabStore = await open();
    assert.equal(tabStore.slot, 1);
    const tab = await connectSync(Board, { pollInterval: 0, retry: { initialDelay: 20, maxDelay: 100 }, store: tabStore,
      transport: createHttpTransport({ url: f.host.url + "/sync/", fetch: tabNetwork.fetch }) });
    t.after(() => tab.close());
    assert.notEqual(tab.doc.checkpoint().clientId, before.doc.checkpoint().clientId, "each tab is its own writer");
    await assert.rejects(open(), CheckpointLockedError, "every slot is held");
    addCard(tab.doc, "todo", "From the second tab", "tab-card");
    assert.equal(await tab.sync(), true);
    await before.sync();
    assert.equal(findCard(before.doc, "tab-card")?.card.title, "From the second tab", "tabs see each other's edits through the server");
    network.set(true);
    addCard(before.doc, "todo", "Typed offline", "offline-card");
    renameCard(before.doc, "seed-ship", "Renamed offline");
    await until(() => before.status === "retrying", "the offline writer to retry");
    before.close(); // The page unloads.

    network.set(false);
    // The second tab is still open, so the reloaded page takes the freed slot with the unsent edits.
    const after = await connectSync(Board, { pollInterval: 0, retry: { initialDelay: 20, maxDelay: 100 }, store: await open(), transport: transport() });
    t.after(() => after.close());
    assert.equal(after.doc.checkpoint().clientId, before.doc.checkpoint().clientId, "the same writer resumes");
    assert.equal(after.doc.checkpoint().pendingBatches.length, 2, "both offline edits were restored");
    assert.equal(findCard(after.doc, "offline-card")?.card.title, "Typed offline");
    assert.equal(await after.sync(), true);
    await until(() => b.settled() && findCard(b.sync.doc, "offline-card") !== undefined, "B to receive the restored edits");
    assert.equal(findCard(b.sync.doc, "seed-ship")?.card.title, "Renamed offline");
    assert.deepEqual(b.board(), f.serverBoard());
    await tab.sync();
    assert.equal(findCard(tab.doc, "offline-card")?.card.title, "Typed offline", "the second tab receives them too");
  });

  it("serves fixed ESM assets and the sync routes, and closes idempotently", async (t) => {
    const f = await fixture(t);
    const response = await fetch(f.host.url);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(html, readFileSync(new URL("../index.html", import.meta.url), "utf8"));
    const match = html.match(/<script type="importmap">\s*([\s\S]*?)\s*<\/script>/);
    assert.ok(match);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Parses this example's fixed import map, which is independently checked by fetching every target.
    const map = JSON.parse(match[1]!) as { imports: Record<string, string> };
    for (const route of [...Object.values(map.imports), "/dist/core/index.js", "/dist/sync/index.js", "/kanban/page.js",
      "/kanban/board.js", "/kanban/proposal-panel.js", "/shared/sync-ui.js", "/shared/writer-store.js"]) {
      const asset = await fetch(f.host.url + route);
      assert.equal(asset.status, 200, route);
      assert.equal(asset.headers.get("Content-Type"), "text/javascript; charset=utf-8");
      assert.ok((await asset.text()).length > 0);
    }
    for (const route of ["/server.ts", "/kanban/view.js", "/kanban/policy.ts", "/kanban/server.ts", "/kanban/proposal.ts", "/package.json", "/src/index.ts", "/sync/unknown"]) {
      const asset = await fetch(f.host.url + route); assert.equal(asset.status, 404, route); await asset.text();
    }
    const commits = await fetch(f.host.url + "/sync/commits?since=0");
    assert.equal(commits.status, 200);
    const seeded: unknown = await commits.json();
    assert.ok(Array.isArray(seeded) && seeded.length === SEED_CARDS.length);
    await f.host.close(); await f.host.close();
  });

  it("imports without DOM, fetch, registration or listening side effects", async () => {
    const modules = ["server.ts", "page.js", "board.js", "policy.ts", "../shared/sync-ui.js", "../shared/writer-store.js"];
    const script = `
      const { Server } = await import("node:http");
      Server.prototype.listen = () => { throw new Error("Unexpected listen"); };
      globalThis.fetch = () => { throw new Error("Unexpected fetch"); };
      Object.defineProperty(globalThis, "document", { get() { throw new Error("Unexpected DOM access"); } });
      for (const url of ${JSON.stringify(modules.map((name) => new URL("../" + name, import.meta.url).href))}) await import(url);
    `;
    const result = await promisify(execFile)(process.execPath, ["--unhandled-rejections=strict", "--input-type=module", "-e", script], { timeout: 10_000 });
    assert.equal(result.stdout, ""); assert.equal(result.stderr, "");
  });
});
