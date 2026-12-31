import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { createServer, defineDocument, value, type ServerCheckpoint } from "@articollab/core";
import { syncRequest } from "./fixtures/sync-request.ts";
import {
  createSyncHandler, createSyncHost, type SyncAction, type SyncHandlerOptions, type SyncSocket,
} from "@articollab/sync";

const Board = defineDocument({ count: value(0) });
type Shape = typeof Board.definition;
const base = "http://sync.test/sync/";

const json = { "Content-Type": "application/json" };
/** The `clientId` of a registration reply's body. */
function clientIdOf(body: unknown): string {
  assert.ok(typeof body === "object" && body !== null && "clientId" in body && typeof body.clientId === "string");
  return body.clientId;
}
const batch = (clientId: string, seq = 1) =>
  ({ clientId, seq, baseSeq: 0, operations: [{ type: "value/set", path: "count", value: seq }] });

/** A handler whose saves are recorded; `user` header names the caller. */
function setup(options: SyncHandlerOptions<Shape> = {}) {
  const server = createServer(Board);
  const saves: ServerCheckpoint[] = [];
  const handle = createSyncHandler(Board, server, { saveCheckpoint: (checkpoint) => { saves.push(checkpoint); }, ...options });
  const post = (route: string, body: unknown, user = "ana") =>
    handle(syncRequest(base + route, { method: "POST", headers: { ...json, user }, body: JSON.stringify(body) }));
  return { server, handle, post, saves };
}

/** Accepts one in-process socket for `user` and returns a function that sends a message and waits for its reply. */
function socket(accept: (socket: SyncSocket, request: Request) => { message(data: string): void }, path: string, user: string) {
  const waiting = new Map<number, (reply: { status: number; body?: unknown }) => void>();
  const connection = accept({
    send(message) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The handler sends replies as objects.
      const reply = JSON.parse(message) as { id?: number; status: number; body?: unknown };
      if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
    },
    close() {},
  }, syncRequest(base + path, { headers: { user } }));
  let next = 0;
  return (message: Record<string, unknown>) => new Promise<{ status: number; body?: unknown }>((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    connection.message(JSON.stringify({ id, ...message }));
  });
}

/** `registered` and `authorize` that bind each writer to the `user` header that opened it. */
function owners() {
  const owner = new Map<string, string>();
  return {
    owner,
    registered: (request: Request, { clientId }: { readonly clientId: string }) => {
      owner.set(clientId, request.headers.get("user") ?? "");
    },
    authorize: (request: Request, { action, clientId }: { readonly action: SyncAction; readonly clientId?: string }) =>
      action === "register" || action === "catchUp" || (clientId !== undefined && owner.get(clientId) === request.headers.get("user")),
  };
}

describe("registered", () => {
  it("records each HTTP writer after its session is saved and before it is answered", async () => {
    const seen: { clientId: string; user: string | null; saved: number }[] = [];
    const { post, saves, server } = setup({
      registered: async (request, { clientId }) => {
        assert.deepEqual(server.listClients().map((client) => client.clientId), [clientId]);
        seen.push({ clientId, user: request.headers.get("user"), saved: saves.length });
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    });
    const response = await post("clients", {});
    assert.equal(response.status, 201);
    const clientId = clientIdOf(await response.json());
    assert.deepEqual(seen, [{ clientId, user: "ana", saved: 1 }]);
  });

  it("records a WebSocket writer with the upgrade request", async () => {
    const seen: string[] = [];
    const { handle } = setup({ registered: (request, { clientId }) => { seen.push(`${request.headers.get("user")}:${clientId}`); } });
    const ask = socket((s, r) => handle.accept(s, r), "socket", "ben");
    const reply = await ask({ type: "register" });
    assert.equal(reply.status, 201);
    assert.deepEqual(seen, [`ben:${clientIdOf(reply.body)}`]);
  });

  it("closes the session and answers 500 when recording fails", async () => {
    for (const fail of [() => { throw new Error("thrown"); }, () => Promise.reject(new Error("rejected"))]) {
      let opened = "";
      const { post, server, saves } = setup({ registered: (_request, { clientId }) => { opened = clientId; return fail(); } });
      const response = await post("clients", {});
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Client session could not be recorded" });
      assert.deepEqual(server.listClients(), []);
      // The closed session is saved, and cannot write.
      assert.equal(saves.at(-1)?.clients.length, 0);
      assert.equal((await post("batches", batch(opened))).status, 409);
    }
  });

  it("lets authorize refuse a writer ID that another caller opened", async () => {
    const { registered, authorize } = owners();
    const { post } = setup({ registered, authorize, presence: {} });
    const clientId = clientIdOf(await (await post("clients", {}, "ana")).json());
    assert.equal((await post("batches", batch(clientId), "ben")).status, 403);
    assert.equal((await post("presence", { clientId, state: { at: 1 } }, "ben")).status, 403);
    assert.equal((await post("batches", batch(clientId), "ana")).status, 204);
    assert.equal((await post("presence", { clientId, state: { at: 1 } }, "ana")).status, 204);
  });

  it("gives the host's hook the document, over HTTP and WebSocket", async (t: TestContext) => {
    const { owner, authorize } = owners();
    const seen: string[] = [];
    const host = createSyncHost(Board, {
      open: async () => ({ server: createServer(Board), flush: async () => {}, close: async () => {} }),
      registered: (request, { document, clientId }) => {
        seen.push(`${document}:${clientId}`);
        owner.set(`${document}:${clientId}`, request.headers.get("user") ?? "");
      },
      authorize: (request, { document, action, clientId }) =>
        authorize(request, { action, ...(clientId === undefined ? {} : { clientId: `${document}:${clientId}` }) }),
    });
    t.after(() => host.close());
    const response = await host(syncRequest(base + "notes/clients", { method: "POST", headers: { ...json, user: "ana" }, body: "{}" }));
    const clientId = clientIdOf(await response.json());
    const ask = socket((s, r) => host.accept(s, r), "plans/socket", "ana");
    const other = clientIdOf((await ask({ type: "register" })).body);
    assert.deepEqual(seen, [`notes:${clientId}`, `plans:${other}`]);
    const submit = (user: string) => host(syncRequest(base + "notes/batches", {
      method: "POST", headers: { ...json, user }, body: JSON.stringify(batch(clientId)),
    }));
    assert.equal((await submit("ben")).status, 403);
    assert.equal((await submit("ana")).status, 204);
  });
});
