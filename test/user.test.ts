// Who the user is: from `authorize` to the server's rules and the actions.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
  createClient, createServer, defineActions, defineDocument, map, PayloadValidationError, type DocumentSnapshot,
  type StandardSchemaV1,
} from "@articollab/core";
import { syncRequest } from "./fixtures/sync-request.ts";
import {
  connectSync, createHttpTransport, createSyncHandler, createSyncHost, openServer, type ServerStore, type SyncAction, type SyncSocket,
} from "@articollab/sync";

interface User { readonly id: string; readonly admin?: boolean }
const isUser = (value: unknown): value is User => typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string";
const schemaOf = <T>(accepts: (value: unknown) => value is T): StandardSchemaV1<T> => ({
  "~standard": { version: 1, vendor: "test", validate: (value) => accepts(value) ? { value } : { issues: [{ message: "not accepted" }] } },
});
const user = schemaOf(isUser);
const cardId = schemaOf((value: unknown): value is { id: string } => isUser(value));

const Board = defineDocument({ cards: map<{ by: string }>() }, { user });
const actions = defineActions(Board, {
  add: { args: cardId, run(state, { id }, context) { state.cards.set(id, { by: context.user.id }); } },
  remove: {
    args: cardId,
    run(state, { id }, context) {
      if (state.cards.get(id)?.by !== context.user.id) context.refuse("notYours");
      state.cards.delete(id);
    },
  },
});
const ada: User = { id: "ada" };
const bob: User = { id: "bob" };

/** The cards as every client reads them. */
const cards = (server: { snapshot(): DocumentSnapshot<typeof Board.definition> }) => Object.fromEntries(
  createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.cards.entries()
);

function writer(server: ReturnType<typeof createServer<typeof Board.definition, User>>, options: { readonly user?: User } = {}) {
  return createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {}, ...options });
}

describe("the user in core", () => {
  it("gives the resolver, the checks and the actions the user of the batch", () => {
    const seen: string[] = [];
    const server = createServer(Board, {
      actions,
      resolve: ({ batch, user: by }) => { seen.push(`resolve ${by.id}`); return batch.operations; },
      checks: { seen: { paths: ["cards"], test({ user: by }) { seen.push(`check ${by.id}`); return undefined; } } },
    });
    const page = writer(server, { user: ada });
    const { batch } = page.act(actions.add, { id: "a" });
    assert.ok(batch);
    server.receive(batch, { user: ada });
    // The action itself had the user. The resolver sees edits that are no action.
    assert.deepEqual(cards(server), { a: { by: "ada" } });
    page.state.cards.set("b", { by: "ada" });
    server.receive(page.checkpoint().pendingBatches[1]!, { user: bob });
    assert.deepEqual(seen, ["check ada", "resolve bob", "check bob"]);
  });

  it("uses the server's user, whatever the page claims", () => {
    const server = createServer(Board, { actions });
    server.write((state) => { state.cards.set("a", { by: "ada" }); });
    // Bob's page says that it is Ada, so its own run lets the card go.
    const page = writer(server, { user: ada });
    const { batch } = page.act(actions.remove, { id: "a" });
    assert.ok(batch);
    assert.equal(page.state.cards.has("a"), false);
    const { commit } = server.receive(batch, { user: bob });
    assert.equal(commit.reason?.code, "notYours");
    page.receive(commit);
    assert.deepEqual(page.state.cards.get("a"), { by: "ada" });
  });

  it("refuses early on the page", async () => {
    const server = createServer(Board, { actions });
    server.write((state) => { state.cards.set("a", { by: "ada" }); });
    const page = writer(server, { user: bob });
    const { batch, settled } = page.act(actions.remove, { id: "a" });
    assert.equal(batch, undefined);
    assert.equal((await settled)?.reason?.code, "notYours");
    assert.equal(page.checkpoint().pendingBatches.length, 0);
  });

  it("does not process a batch without a user the schema accepts", () => {
    const server = createServer(Board, { actions });
    const page = writer(server, { user: ada });
    const { batch } = page.act(actions.add, { id: "a" });
    assert.ok(batch);
    const before = server.checkpoint();
    assert.throws(() => server.receive(batch), PayloadValidationError);
    assert.throws(() => server.receive(batch, { user: { name: "Ada" } }), PayloadValidationError);
    assert.deepEqual(server.checkpoint(), before);
    // Nothing is lost: the same batch goes through once the server knows the user.
    const { commit } = server.receive(batch, { user: ada });
    // A retry gets the first result, whoever sends it.
    assert.deepEqual(server.receive(batch, { user: bob }), { commit, replayed: true });
  });

  it("needs no user to cancel a batch or for the server's own writes", () => {
    const server = createServer(Board, { actions });
    const page = writer(server);
    page.state.cards.set("a", { by: "?" });
    const [batch] = page.checkpoint().pendingBatches;
    assert.ok(batch);
    assert.equal(server.reject(batch).commit.operations.length, 0);
    assert.ok(server.write((state) => { state.cards.set("b", { by: "server" }); }));
  });

  it("needs the page's user for act() only", () => {
    const page = writer(createServer(Board, { actions }));
    page.state.cards.set("a", { by: "ada" });
    assert.throws(() => page.act(actions.add, { id: "b" }), PayloadValidationError);
    // @ts-expect-error -- A wrong user.
    assert.throws(() => createClient(Board, { clientId: "client-1", onBatch() {}, user: { id: 1 } }), PayloadValidationError);
  });

  it("never saves or sends the user", () => {
    const server = createServer(Board, { actions });
    const secret: User = { id: "ada", admin: true };
    const page = writer(server, { user: secret });
    const { batch } = page.act(actions.add, { id: "a" });
    assert.ok(batch);
    const entries: unknown[] = [];
    server.on("entry", (entry) => { entries.push(entry); });
    const pending = page.checkpoint();
    server.receive(batch, { user: secret });
    assert.doesNotMatch(JSON.stringify([batch, pending, entries, server.checkpoint()]), /admin/u);
  });

  it("accepts a batch without a user when the schema does", () => {
    const Open = defineDocument({ cards: map<{ by: string }>() }, {
      user: schemaOf((value: unknown): value is User | undefined => value === undefined || isUser(value)),
    });
    const open = defineActions(Open, {
      add: { args: cardId, run(state, { id }, context) { state.cards.set(id, { by: context.user?.id ?? "guest" }); } },
    });
    const server = createServer(Open, { actions: open });
    const page = createClient(Open, { clientId: server.openClient(), onBatch() {} });
    const { batch } = page.act(open.add, { id: "a" });
    assert.ok(batch);
    server.receive(batch);
    assert.deepEqual(cards(server), { a: { by: "guest" } });
  });

  it("refuses a user the document does not declare, and a schema that is none", () => {
    const Plain = defineDocument({ cards: map<{ by: string }>() });
    const server = createServer(Plain);
    const page = createClient(Plain, { clientId: server.openClient(), onBatch() {} });
    page.state.cards.set("a", { by: "ada" });
    const [batch] = page.checkpoint().pendingBatches;
    assert.ok(batch);
    assert.throws(() => server.receive(batch, { user: ada }), /declares no user/u);
    // @ts-expect-error -- Not a Standard Schema.
    assert.throws(() => defineDocument({ cards: map() }, { user: {} }), /Standard Schema/u);
  });
});

/** Requests name their user in a header, as a session cookie would. */
const userOf = (request: Request): User | undefined => {
  const id = request.headers.get("x-user");
  return id === null ? undefined : { id };
};
const as = (id: string, handle: (request: Request) => Promise<Response>) => createHttpTransport({
  url: "http://sync.test/board/",
  fetch: (input, init) => {
    const request = new Request(input, init);
    request.headers.set("x-user", id);
    return handle(request);
  },
});
const until = async (done: () => boolean) => { while (!done()) await new Promise((resolve) => { setTimeout(resolve, 2); }); };

describe("the user over sync", () => {
  const connect = async (t: TestContext, id: string, handle: (request: Request) => Promise<Response>, page: User = { id }) => {
    const sync = await connectSync(Board, { transport: as(id, handle), user: page, pollInterval: 0, push: false, retry: { initialDelay: 5 } });
    t.after(() => { sync.close(); });
    return sync;
  };

  it("takes the user from authorize over HTTP", async (t) => {
    const server = createServer(Board, { actions });
    const handle = createSyncHandler(Board, server, {
      authorize: async (request) => { await Promise.resolve(); const by = userOf(request); return by === undefined ? false : { user: by }; },
    });
    const first = await connect(t, "ada", handle);
    first.doc.act(actions.add, { id: "a" });
    assert.equal(await first.sync(), true);
    // Bob's page claims to be Ada.
    const second = await connect(t, "bob", handle, ada);
    second.doc.act(actions.remove, { id: "a" });
    assert.equal(await second.sync(), true);
    assert.deepEqual(cards(server), { a: { by: "ada" } });
    assert.deepEqual(second.doc.state.cards.get("a"), { by: "ada" });
  });

  it("keeps each writer's user when their batches are saved as one group", async (t) => {
    const server = createServer(Board, { actions });
    const handle = createSyncHandler(Board, server, {
      authorize: (request) => { const by = userOf(request); return by === undefined ? false : { user: by }; },
    });
    const pages = await Promise.all(["ada", "bob", "cy"].map((id) => connect(t, id, handle)));
    for (const [index, page] of pages.entries()) page.doc.act(actions.add, { id: `card-${index}` });
    await Promise.all(pages.map((page) => page.sync()));
    assert.deepEqual(cards(server), { "card-0": { by: "ada" }, "card-1": { by: "bob" }, "card-2": { by: "cy" } });
  });

  it("takes the user from authorize for each socket message", async () => {
    const server = createServer(Board, { actions });
    const asked: SyncAction[] = [];
    let current: User = ada;
    const handle = createSyncHandler(Board, server, { authorize: (_request, { action }) => { asked.push(action); return { user: current }; } });
    const replies: { id: number; status: number }[] = [];
    const socket: SyncSocket = {
      send(data) { replies.push(JSON.parse(data) as { id: number; status: number }); }, // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's reply.
      close() {},
    };
    const connection = handle.accept(socket, syncRequest("http://sync.test/socket"));
    const page = writer(server, { user: ada });
    page.act(actions.add, { id: "a" });
    page.act(actions.add, { id: "b" });
    const [first, second] = page.checkpoint().pendingBatches;
    connection.message(JSON.stringify({ id: 1, type: "submit", batch: first }));
    await until(() => replies.length === 1);
    current = bob;
    connection.message(JSON.stringify({ id: 2, type: "submit", batch: second }));
    await until(() => replies.length === 2);
    assert.deepEqual(asked, ["submit", "submit"]);
    assert.deepEqual(replies.map(({ status }) => status), [204, 204]);
    assert.deepEqual(cards(server), { a: { by: "ada" }, b: { by: "bob" } });
    connection.close();
  });

  it("keeps the edit on the page while authorize gives no valid user", async (t) => {
    const server = createServer(Board, { actions });
    let known = true;
    const handle = createSyncHandler(Board, server, {
      // As untyped code could: `true` does not compile here.
      authorize: () => (known ? { user: ada } : true) as { user: User }, // oxlint-disable-line typescript/no-unsafe-type-assertion -- The mistake under test.
    });
    const page = await connect(t, "ada", handle);
    known = false;
    page.doc.act(actions.add, { id: "a" });
    await until(() => page.status === "retrying");
    assert.equal(page.doc.checkpoint().pendingBatches.length, 1);
    assert.deepEqual(cards(server), {});
    known = true;
    assert.equal(await page.sync(), true);
    assert.deepEqual(cards(server), { a: { by: "ada" } });
  });

  it("answers no request, reads included, when authorize finds no user", async (t) => {
    const problems: unknown[] = [];
    const store: ServerStore = { load: async () => undefined, append: async () => {}, compact: async () => {}, close: async () => {} };
    const host = createSyncHost(Board, {
      open: () => openServer(Board, store, { actions }),
      // Forgets that nobody may be signed in.
      authorize: (request) => ({ user: userOf(request) as User }), // oxlint-disable-line typescript/no-unsafe-type-assertion -- The mistake under test.
      onError: (error) => { problems.push(error); },
    });
    t.after(() => host.close());
    for (const [path, init] of [["commits?since=0", {}], ["events?since=0", {}], ["clients", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }]] as const) {
      const response = await host(syncRequest(`http://sync.test/board/${path}`, init));
      assert.equal(response.status, 500, path);
    }
    assert.equal(problems.length, 3);
    const replies: unknown[] = [];
    const connection = host.accept({ send(data) { replies.push(JSON.parse(data)); }, close() {} }, syncRequest("http://sync.test/board/socket"));
    connection.message(JSON.stringify({ id: 1, type: "subscribe", since: 0 }));
    await until(() => replies.length === 1);
    assert.deepEqual(replies, [{ id: 1, status: 500, body: { error: "Internal server error" } }]);
    assert.equal(problems.length, 4);
    assert.ok(problems.every((error) => error instanceof PayloadValidationError));
    connection.close();
  });

  it("needs authorize when the document declares a user", () => {
    assert.throws(() => createSyncHandler(Board, createServer(Board)), /return \{ user \} from authorize/u);
    assert.throws(() => createSyncHost(Board, { open: async () => undefined }), /return \{ user \} from authorize/u);
    // @ts-expect-error -- `true` does not say who the user is.
    createSyncHandler(Board, createServer(Board), { authorize: () => true });
    // @ts-expect-error -- Not what the document declares.
    createSyncHandler(Board, createServer(Board), { authorize: () => ({ user: { name: "Ada" } }) });
    // Without a declared user, a boolean is still enough.
    createSyncHandler(defineDocument({ cards: map() }), createServer(defineDocument({ cards: map() })), { authorize: () => Math.random() > 2 });
  });

  it("passes the user through a host, and to a restore", async (t) => {
    const seen: string[] = [];
    const problems: unknown[] = [];
    const store: ServerStore = { load: async () => undefined, append: async () => {}, compact: async () => {}, close: async () => {} };
    const host = createSyncHost(Board, {
      open: () => openServer(Board, store, { actions, resolve: ({ batch, user: by }) => { seen.push(by.id); return batch.operations; } }),
      authorize: (request, { document }) => { assert.equal(document, "board"); const by = userOf(request); return by === undefined ? false : { user: by }; },
      onError: (error) => { problems.push(error); },
    });
    t.after(() => host.close());
    const page = await connect(t, "ada", host);
    const empty = createServer(Board).snapshot();
    page.doc.state.cards.set("a", { by: "ada" });
    assert.equal(await page.sync(), true);
    await assert.rejects(host.restore("board", empty), PayloadValidationError);
    assert.ok(await host.restore("board", empty, { user: bob }));
    assert.deepEqual(seen, ["ada", "bob"]);
    assert.deepEqual(problems, []);
  });
});
