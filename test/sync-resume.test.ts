import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createServer, defineDocument, list, text, type ServerDocument } from "@articollab/core";
import { syncRequest } from "./fixtures/sync-request.ts";
import {
  connectSync, createHttpTransport, createSyncHandler,
  type SyncAction, type SyncHandlerOptions, type SyncTransport,
} from "@articollab/sync";

const Board = defineDocument({ items: list<string>(), body: text() });
type Shape = typeof Board.definition;
const base = "http://sync.test/api/";

/** An HTTP transport that fails every request while `offline` is set, as a writer away from the network. */
function switchable(inner: SyncTransport) {
  const state = { offline: false };
  const check = () => { if (state.offline) throw new Error("Offline"); };
  const transport: SyncTransport = {
    async register() { check(); return inner.register(); },
    async submit(batch) { check(); await inner.submit(batch); },
    async reject(batch) { check(); await inner.reject(batch); },
    async commitsSince(watermark) { check(); return inner.commitsSince(watermark); },
    async resume(clientId) { check(); return inner.resume!(clientId); },
  };
  return { state, transport };
}

/** A handler whose server keeps two commits, and HTTP clients that reach it directly. */
function setup(options: SyncHandlerOptions<Shape> = {}, server: ServerDocument<Shape> = createServer(Board, { maxHistory: 2 })) {
  const handle = createSyncHandler(Board, server, options);
  const transport = (): SyncTransport => createHttpTransport({ url: base, fetch: (input, init) => handle(new Request(input, init)) });
  /** A writer whose `network.offline` takes it away; polling is opt-in for tests. */
  const connect = async (extra: { resume?: boolean; transport?: SyncTransport; pollInterval?: number } = {}) => {
    const network = switchable(extra.transport ?? transport());
    const client = await connectSync(Board, {
      transport: network.transport, pollInterval: extra.pollInterval ?? 0, push: false, retry: { initialDelay: 3_600_000 },
      ...(extra.resume === undefined ? {} : { resume: extra.resume }),
    });
    return Object.assign(client, { network: network.state });
  };
  const post = (route: string, body: unknown) =>
    handle(syncRequest(base + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { server, handle, transport, connect, post };
}

/** B adds `count` items, one batch each, so history moves past A. */
async function moveOn(b: Awaited<ReturnType<ReturnType<typeof setup>["connect"]>>, count: number) {
  for (let index = 0; index < count; index++) { b.doc.state.items.push("b" + String(index)); assert.equal(await b.sync(), true); }
}

describe("resuming after a history gap", () => {
  it("rebases onto the server's document, sends what it had not, and converges, in the same session", async () => {
    const h = setup();
    const a = await h.connect(), b = await h.connect();
    a.doc.state.body.insert(0, "Hello");
    await a.sync(); await b.sync();
    const clientId = a.doc.checkpoint().clientId;
    // A is away: its edits stay pending while B moves history on.
    a.network.offline = true;
    a.doc.state.body.insert(5, " world");
    a.doc.state.items.push("from A");
    await moveOn(b, 5);
    a.network.offline = false;
    const origins: string[] = [];
    a.doc.on("change", (event) => { origins.push(event.origin); });
    assert.equal(await a.sync(), true);
    assert.equal(a.status, "idle");
    assert.deepEqual(origins, ["rebase"]);
    assert.equal(a.doc.checkpoint().clientId, clientId, "the same session");
    await b.sync();
    assert.deepEqual(a.doc.state.items.toArray(), b.doc.state.items.toArray());
    assert.equal(b.doc.state.body.toString(), "Hello world");
    assert.deepEqual(b.doc.state.items.toArray().toSorted(), ["b0", "b1", "b2", "b3", "b4", "from A"]);
    a.close(); b.close();
  });

  it("does not send again a batch the server processed while the writer heard nothing back, and settles it as unknown", { timeout: 5000 }, async () => {
    const h = setup();
    // A transport that loses the connection right after A's submission reaches the server.
    const inner = h.transport();
    let lose = false;
    const losing: SyncTransport = { ...inner, async submit(batch) { await inner.submit(batch); lose = true; throw new Error("Connection lost"); } };
    const a = await h.connect({ transport: losing }), b = await h.connect();
    const once = a.doc.track(() => a.doc.state.items.push("once"));
    assert.equal(await a.sync(), false);
    assert.ok(lose);
    assert.equal(a.status, "retrying");
    assert.equal(a.doc.checkpoint().pendingBatches.length, 1, "A does not know the server has it");
    a.network.offline = true;
    await moveOn(b, 4);
    a.network.offline = false;
    assert.equal(await a.sync(), true);
    await b.sync();
    assert.deepEqual(b.doc.state.items.toArray().toSorted(), ["b0", "b1", "b2", "b3", "once"], "once, not twice");
    assert.equal((await once.settled)?.status, "unknown", "its commit is gone, so the outcome cannot be told");
    assert.deepEqual(a.doc.state.items.toArray(), b.doc.state.items.toArray());
    a.close(); b.close();
  });

  it("keeps polling after resume blocks an edit that depended on an unseen acknowledgement", { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup({}, createServer(Board, {
      maxHistory: 2,
      resolve: ({ batch }) => batch.operations.filter((op) => op.type !== "list/insert" || op.value !== "no"),
    }));
    const inner = h.transport();
    const submitted: number[] = [];
    const a = await h.connect({
      pollInterval: 25,
      transport: { ...inner, async submit(batch) {
        submitted.push(batch.seq);
        await inner.submit(batch);
        throw new Error("Acknowledgement lost");
      } },
    });
    t.after(() => { a.close(); });
    const b = await h.connect();
    t.after(() => { b.close(); });

    a.doc.state.items.push("no");
    assert.equal(await a.sync(), false);
    a.network.offline = true;
    a.doc.state.items.set(0, "depends on the insert");
    const before = a.doc.checkpoint();
    assert.deepEqual(before.pendingBatches.map(({ seq }) => seq), [1, 2]);
    assert.equal(h.server.listClients().find(({ clientId }) => clientId === before.clientId)?.lastSeq, 1);
    await moveOn(b, 4);
    assert.equal(h.server.commitsSince(before.snapshot.serverSeq), null);

    const conflicts: (number | undefined)[] = [];
    a.doc.on("change", (event) => {
      if (event.origin === "rebase") conflicts.push(a.doc.replayConflict?.batch.seq);
    });
    a.network.offline = false;
    assert.equal(await a.sync(), false);
    assert.deepEqual(conflicts, [2], "the conflict exists at rebase, before trying another submission");
    assert.equal(a.status, "blocked");
    assert.deepEqual(a.doc.checkpoint().pendingBatches, before.pendingBatches.slice(1));

    b.doc.state.body.insert(0, "after resume");
    assert.equal(await b.sync(), true);
    const polled = Promise.withResolvers<void>();
    a.on("status", (status) => { if (status === "blocked") polled.resolve(); });
    t.mock.timers.tick(25);
    assert.equal(a.status, "syncing", "the scheduled poll started without an explicit sync");
    await polled.promise;
    assert.equal(a.doc.state.body.toString(), "after resume");
    assert.equal(a.doc.checkpoint().snapshot.serverSeq, h.server.snapshot().serverSeq);
    assert.deepEqual(a.doc.checkpoint().pendingBatches, before.pendingBatches.slice(1));
    assert.deepEqual(submitted, [1]);
    assert.throws(() => a.doc.state.items.push("still blocked"), /blocked/);
  });

  it("stops in gap, keeping its edits, with resume: false, once its session is closed, or when authorize refuses", async () => {
    const actions: [SyncAction, string | undefined][] = [];
    let allowResume = true;
    const h = setup({ authorize: (_request, { action, clientId }) => { actions.push([action, clientId]); return action !== "resume" || allowResume; } });
    const b = await h.connect();
    const away = async (options: { resume?: boolean } = {}) => {
      const a = await h.connect(options);
      a.network.offline = true;
      a.doc.state.items.push("pending");
      await moveOn(b, 3);
      a.network.offline = false;
      return a;
    };
    const off = await away({ resume: false });
    assert.equal(await off.sync(), false);
    assert.equal(off.status, "gap");
    assert.equal(off.doc.checkpoint().pendingBatches.length, 1);

    const closed = await away();
    h.server.closeClient(closed.doc.checkpoint().clientId);
    assert.equal(await closed.sync(), false);
    assert.equal(closed.status, "gap");
    assert.equal(closed.doc.checkpoint().pendingBatches.length, 1);

    allowResume = false;
    const refused = await away();
    assert.equal(await refused.sync(), false);
    assert.equal(refused.status, "gap");
    const id = refused.doc.checkpoint().clientId;
    assert.ok(actions.some(([action, clientId]) => action === "resume" && clientId === id), "authorize sees the session");
    for (const each of [off, closed, refused, b]) each.close();
  });

  it("answers resume with the snapshot and the session's progress, and refuses bad requests", async () => {
    const h = setup();
    const a = await h.connect();
    a.doc.state.items.push("x");
    await a.sync();
    const clientId = a.doc.checkpoint().clientId;
    const answer = await h.post("resume", { clientId });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("Cache-Control"), "no-store");
    const body = await answer.json() as { snapshot: { serverSeq: number }; lastSeq: number }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's reply.
    assert.equal(body.lastSeq, 1);
    assert.equal(body.snapshot.serverSeq, h.server.snapshot().serverSeq);
    assert.equal((await h.post("resume", { clientId: "client-99" })).status, 409);
    assert.equal((await h.post("resume", {})).status, 400);
    assert.equal((await h.post("resume", { clientId, extra: 1 })).status, 400);
    assert.equal((await h.handle(syncRequest(base + "resume"))).status, 405);
    a.close();
  });

  it("refuses a server behind this writer, as catch-up does", async () => {
    const h = setup();
    const a = await h.connect();
    a.doc.state.items.push("x");
    await a.sync();
    // A server restored to an older state, with A's session but not its commit.
    const older = createServer(Board, { maxHistory: 0 });
    older.openClient();
    const behind = setup({}, older);
    const transport = behind.transport();
    const moved = await connectSync(Board, { transport, checkpoint: a.doc.checkpoint(), pollInterval: 0, push: false });
    await assert.rejects(moved.sync(), /ahead of the server/);
    assert.equal(moved.status, "failed");
    a.close(); moved.close();
  });
});
