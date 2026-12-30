import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createServer, defineDocument, list } from "@articollab/core";
import { syncRequest } from "./fixtures/sync-request.ts";
import { createSyncHandler, type SyncSocket } from "@articollab/sync";

const Board = defineDocument({ items: list<string>() });
const base = "http://sync.test/api/";

const insert = (clientId: string, item: string) => ({
  clientId, seq: 1, baseSeq: 0, operations: [{
    type: "list/insert" as const, path: "items" as const, before: null,
    id: { bunchId: JSON.stringify([clientId, "items", 1]), counter: 0 }, value: item,
  }],
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * A handler whose saves wait while `hold` is set, and count themselves. A failing save throws
 * once `fail` is set.
 */
function setup(writers: number) {
  const server = createServer(Board);
  const state = { flushes: 0, hold: true, fail: false, release: () => {} };
  let held = Promise.resolve();
  const handle = createSyncHandler(Board, server, {
    persist: {
      async flush() {
        state.flushes++;
        if (state.hold) await held;
        if (state.fail) throw new Error("disk full");
      },
    },
  });
  held = new Promise((resolve) => { state.release = () => { state.hold = false; resolve(); }; });
  const clients = Array.from({ length: writers }, () => server.openClient());
  const post = (body: unknown) => handle(syncRequest(base + "batches", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { server, handle, state, clients, post };
}

describe("writes that arrive together", () => {
  it("are saved with one flush, while reads wait for the save", async () => {
    const { server, handle, state, clients, post } = setup(10);
    const first = post(insert(clients[0]!, "0"));
    await tick();
    assert.equal(state.flushes, 1, "the first write is saving");
    // A read queued now must not see the commit being saved.
    const read = handle(syncRequest(base + "commits?since=0"));
    const rest = clients.slice(1).map((clientId, index) => post(insert(clientId, String(index + 1))));
    await tick();
    assert.equal(state.flushes, 1, "the others wait for the save in progress");
    state.release();
    const statuses = await Promise.all([first, ...rest].map(async (response) => (await response).status));
    assert.deepEqual(statuses, Array.from({ length: 10 }, () => 204));
    assert.equal(state.flushes, 2, "the nine that waited share one save");
    assert.equal(server.snapshot().serverSeq, 10);
    const { commits } = await (await read).json() as { commits: unknown[] }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's reply.
    assert.equal(commits.length, 1, "the read saw only the saved commit");
  });

  it("answer each write on its own: one that cannot be applied does not stop the others", async () => {
    const { server, state, clients, post } = setup(3);
    const first = post(insert(clients[0]!, "a"));
    await tick();
    const group = [post(insert(clients[1]!, "b")), post(insert("nobody", "x")), post(insert(clients[2]!, "c"))];
    await tick();
    state.release();
    assert.equal((await first).status, 204);
    assert.deepEqual(await Promise.all(group.map(async (response) => (await response).status)), [204, 409, 204]);
    assert.equal(state.flushes, 2);
    assert.equal(server.snapshot().serverSeq, 3);
  });

  it("all fail when their shared save fails, and later writes are refused", async () => {
    const { state, clients, post } = setup(4);
    const first = post(insert(clients[0]!, "a"));
    await tick();
    const group = clients.slice(1).map((clientId) => post(insert(clientId, clientId)));
    await tick();
    state.fail = true;
    state.release();
    assert.equal((await first).status, 500);
    assert.deepEqual(await Promise.all(group.map(async (response) => (await response).status)), [503, 503, 503],
      "storage has failed by the time the group runs");
    assert.equal((await post(insert(clients[1]!, "late"))).status, 503);
  });

  for (const fail of [false, true]) {
    it(`answers both copies of a batch when their shared save ${fail ? "fails" : "succeeds"}`, async () => {
      const { server, clients, post, state } = setup(1);
      const batch = insert(clients[0]!, "once");
      state.fail = fail;
      state.release();
      const replies = await Promise.all([post(batch), post(batch)]);
      assert.deepEqual(replies.map((reply) => reply.status), fail ? [500, 500] : [204, 204]);
      assert.equal(server.snapshot().serverSeq, 1);
      assert.equal((await post(batch)).status, fail ? 503 : 204);
      assert.equal(state.flushes, 1);
    });
  }

  it("fails retries of unsaved socket and HTTP writes but keeps an earlier saved retry successful", async () => {
    const server = createServer(Board);
    const ids = [server.openClient(), server.openClient(), server.openClient()];
    let gate!: () => void;
    const blocked = new Promise<void>((resolve) => { gate = resolve; });
    let calls = 0;
    // The first save waits on the gate and succeeds; the second fails.
    const handle = createSyncHandler(Board, server, {
      persist: { flush: () => (calls++ === 0 ? blocked : Promise.reject(new Error("disk full"))) },
    });
    const send = (body: unknown) => handle(syncRequest(base + "batches", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    const saved = insert(ids[0]!, "a"), socketBatch = insert(ids[1]!, "b"), httpBatch = insert(ids[2]!, "c");
    const sent: string[] = [];
    let closed: number | undefined;
    const connection = handle.accept({
      send(message) { sent.push(message); },
      close(code) { closed = code; },
    }, syncRequest(base + "socket"));
    const first = send(saved);
    await tick();
    connection.message(JSON.stringify({ id: 1, type: "submit", batch: socketBatch }));
    connection.message(JSON.stringify({ id: 2, type: "submit", batch: socketBatch }));
    const group = [send(httpBatch), send(saved), send(socketBatch), send(httpBatch), send(insert(ids[2]!, "different"))];
    await tick();
    gate();
    assert.equal((await first).status, 204);
    assert.deepEqual(await Promise.all(group.map(async (response) => (await response).status)), [500, 204, 500, 500, 409]);
    assert.equal(closed, 1011);
    assert.deepEqual(sent, [], "the socket closes without acknowledging unsaved writes");
    assert.equal(server.snapshot().serverSeq, 3);
    assert.equal(calls, 2, "one save for the group");
  });

  it("over sockets too", async () => {
    const { state, clients, handle } = setup(5);
    const replies: Record<string, unknown>[] = [];
    const socket: SyncSocket = {
      send(message) { replies.push(JSON.parse(message) as Record<string, unknown>); }, // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler sends objects.
      close() {},
    };
    const connection = handle.accept(socket, syncRequest("http://sync.test/socket"));
    clients.forEach((clientId, id) => { connection.message(JSON.stringify({ id, type: "submit", batch: insert(clientId, clientId) })); });
    await tick();
    assert.equal(state.flushes, 1);
    state.release();
    const deadline = Date.now() + 3000;
    while (replies.filter((reply) => "status" in reply).length < 5) {
      assert.ok(Date.now() < deadline, "the replies");
      await tick();
    }
    assert.ok(replies.filter((reply) => "status" in reply).every((reply) => reply.status === 204));
    assert.equal(state.flushes, 1, "writes that arrive in one go share one save");
    connection.close();
  });
});
