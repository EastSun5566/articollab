import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { defineActions, defineDocument, list, type PayloadSchema } from "@articollab/core";
import {
  CheckpointLockedError, connectSync, createHttpTransport, createSyncHost, openServer,
  type ServerStore, type SyncHostOptions, type SyncSocket,
} from "@articollab/sync";
import { openPostgresServerStore } from "@articollab/sync/postgres";
import { syncRequest } from "./fixtures/sync-request.ts";
import { PGlite } from "@electric-sql/pglite";

const Board = defineDocument({ items: list<string>() });
type Shape = typeof Board.definition;
const base = "http://sync.test/sync/";

/** In-memory stores by document, which refuse a second open of the same document, as real stores do. */
function storage() {
  const saved = new Map<string, { checkpoint: unknown; entries: unknown[] }>();
  const locked = new Set<string>();
  const opened: string[] = [];
  let appendFailure: Error | undefined;
  function store(id: string): ServerStore {
    if (locked.has(id)) throw new Error(`Opened twice: ${id}`);
    locked.add(id);
    opened.push(id);
    let closed = false;
    return {
      load: async () => {
        const data = saved.get(id);
        return data === undefined ? undefined : { checkpoint: structuredClone(data.checkpoint), entries: structuredClone(data.entries) };
      },
      append: async (entries) => {
        if (appendFailure !== undefined) {
          const failure = appendFailure;
          appendFailure = undefined;
          throw failure;
        }
        saved.get(id)!.entries.push(...structuredClone(entries));
      },
      compact: async (checkpoint) => { saved.set(id, { checkpoint: structuredClone(checkpoint), entries: [] }); },
      close: async () => { if (!closed) { closed = true; locked.delete(id); } },
    };
  }
  return {
    saved, locked, opened, store,
    failNextAppend(error: Error) { appendFailure = error; },
  };
}

/** A host over in-memory stores; `known` lists the documents `open` knows, or every ID when absent. */
function setup(t: TestContext, options: Partial<SyncHostOptions<Shape>> & { known?: readonly string[]; delay?: number } = {}) {
  const stores = storage();
  const { known, delay = 0, ...rest } = options;
  const host = createSyncHost(Board, {
    open: async (id) => {
      if (known !== undefined && !known.includes(id)) return undefined;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return openServer(Board, stores.store(id));
    },
    ...rest,
  });
  t.after(() => host.close());
  const post = (path: string, body: unknown) =>
    host(syncRequest(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const get = (path: string, signal?: AbortSignal) => host(syncRequest(base + path, signal === undefined ? {} : { signal }));
  /** Opens a writer session in a document and inserts one item. */
  async function write(id: string, item: string) {
    const registered = await post(`${id}/clients`, {});
    assert.equal(registered.status, 201, `register in ${id}`);
    const { clientId } = await registered.json() as { clientId: string }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's registration reply.
    const batch = { clientId, seq: 1, baseSeq: 0, operations: [{ type: "list/insert", path: "items", before: null,
      id: { bunchId: JSON.stringify([clientId, "items", 1]), counter: 0 }, value: item }] };
    assert.equal((await post(`${id}/batches`, batch)).status, 204);
  }
  async function items(id: string): Promise<readonly unknown[]> {
    return host.use(id, (server) => server.snapshot().data.items.values);
  }
  return { host, stores, post, get, write, items };
}
const until = async (condition: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("createSyncHost", () => {
  it("routes each request to the document its path names, and keeps documents apart", async (t) => {
    const { host, get, write, items } = setup(t);
    await write("board-1", "plan");
    await write("board-2", "ship");
    assert.deepEqual(await items("board-1"), ["plan"]);
    assert.deepEqual(await items("board-2"), ["ship"]);
    assert.deepEqual([...host.documents].sort(), ["board-1", "board-2"]);
    const commits = await get("board-1/commits?since=0");
    assert.equal(commits.status, 200);
    assert.equal((await commits.json() as { commits: unknown[] }).commits.length, 1, "board-1's one batch"); // oxlint-disable-line typescript/no-unsafe-type-assertion -- Commits as JSON.
    assert.equal((await host(syncRequest("http://sync.test/commits?since=0"))).status, 404, "no segment before the route");
    for (const path of ["bad%20id/commits?since=0", "%E0%A4%A/commits?since=0", `${"x".repeat(201)}/commits?since=0`]) {
      const response = await get(path);
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { error: "Unknown document" });
    }
    assert.equal((await get("board-1/nothing")).status, 404, "an unknown route still reaches the handler");
  });

  it("asks authorizeDocument before opening, passes the document to authorize, and answers 404 for unknown documents", async (t) => {
    const asked: string[] = [];
    const { stores, get, post } = setup(t, {
      known: ["public", "private"],
      authorizeDocument: (request, id) => { asked.push(id); return id !== "private"; },
      authorize: (request, { document, action }) => { asked.push(`${document}:${action}`); return action !== "register"; },
    });
    assert.equal((await get("private/commits?since=0")).status, 403);
    assert.deepEqual(stores.opened, [], "a refused request opens nothing");
    assert.equal((await get("missing/commits?since=0")).status, 404);
    assert.equal((await get("public/commits?since=0")).status, 200);
    assert.equal((await post("public/clients", {})).status, 403);
    assert.deepEqual(asked, ["private", "missing", "public", "public:catchUp", "public", "public:register"]);
    assert.deepEqual(stores.opened, ["public"]);
  });

  it("opens a document once for requests that arrive together", async (t) => {
    let opens = 0;
    const stores = storage();
    const host = createSyncHost(Board, {
      open: async (id) => { opens++; await new Promise((resolve) => setTimeout(resolve, 20)); return openServer(Board, stores.store(id)); },
    });
    t.after(() => host.close());
    const responses = await Promise.all(Array.from({ length: 20 }, () => host(syncRequest(base + "doc/commits?since=0"))));
    assert.deepEqual(responses.map(({ status }) => status), Array.from({ length: 20 }, () => 200));
    assert.equal(opens, 1);
  });

  it("unloads an idle document after idleTimeout, never while a stream or socket is open, and reopens it from its store", async (t) => {
    const { host, stores, get, write, items } = setup(t, { idleTimeout: 30 });
    await write("doc", "kept");
    await until(() => stores.locked.size === 0, "the idle document to unload and close its store");
    assert.deepEqual(host.documents, []);
    // An event stream keeps it open.
    const controller = new AbortController();
    const stream = await get("doc/events?since=0", controller.signal);
    assert.equal(stream.status, 200);
    const socket = host.accept({ send() {}, close() {} }, syncRequest(base + "doc/socket"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(host.documents, ["doc"]);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(host.documents, ["doc"], "the socket still holds it");
    socket.close();
    await until(() => stores.locked.size === 0, "the document to unload after its socket closes");
    assert.deepEqual(await items("doc"), ["kept"], "nothing was lost");
    assert.deepEqual(stores.opened, ["doc", "doc", "doc"]);
  });

  it("unloads the least recently used idle document past maxDocuments, and answers 503 when all are busy", async (t) => {
    const { host, stores, get } = setup(t, { maxDocuments: 2 });
    assert.equal((await get("a/commits?since=0")).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await get("b/commits?since=0")).status, 200);
    assert.equal((await get("c/commits?since=0")).status, 200);
    assert.equal(stores.locked.has("a"), false, "c waited for a to finish closing: closing documents count too");
    assert.deepEqual([...host.documents].sort(), ["b", "c"]);
    const streams = [new AbortController(), new AbortController()];
    assert.equal((await get("b/events?since=0", streams[0]!.signal)).status, 200);
    assert.equal((await get("c/events?since=0", streams[1]!.signal)).status, 200);
    const full = await get("d/commits?since=0");
    assert.equal(full.status, 503);
    assert.equal(full.headers.get("Retry-After"), "1");
    assert.deepEqual(await full.json(), { error: "Too many open documents" });
    for (const each of streams) each.abort();
  });

  it("unloads a document whose storage failed, and serves it again from its store", async (t) => {
    const failure = new Error("disk full");
    const errors: { error: unknown; id: string }[] = [];
    const { host, stores } = setup(t, { onError: (error, id) => { errors.push({ error, id }); } });
    const fetch: typeof globalThis.fetch = async (input, init) => host(new Request(input, init));
    const writer = await connectSync(Board, { transport: createHttpTransport({ url: base + "doc/", fetch }), pollInterval: 0, push: false });
    t.after(() => { writer.close(); });
    writer.doc.state.items.push("first");
    assert.equal(await writer.sync(), true);
    stores.failNextAppend(failure);
    writer.doc.state.items.push("second");
    await writer.sync().catch(() => false);
    await until(() => !stores.locked.has("doc"), "the failed document to unload");
    const reported = errors.find(({ error }) => error instanceof Error && error.message === "Checkpoint storage failed: doc");
    assert.ok(reported);
    assert.equal(reported.id, "doc");
    assert.ok(reported.error instanceof Error);
    assert.equal(reported.error.cause, failure);
    // The writer resubmits its unsaved batch to the reopened document.
    await until(() => writer.status !== "syncing", "the failed sync to settle");
    assert.equal(await writer.sync(), true);
    assert.deepEqual(await host.use("doc", (server) => server.snapshot().data.items.values), ["first", "second"]);
  });

  it("opens a document again after its store failed to load once", async (t) => {
    const stores = storage();
    let fail = true;
    const host = createSyncHost(Board, {
      open(id) {
        const store = stores.store(id);
        return openServer(Board, fail ? { ...store, load: () => Promise.reject(new Error("database unavailable")) } : store);
      },
    });
    t.after(() => host.close());
    await assert.rejects(host.use("doc", () => {}));
    fail = false;
    assert.equal(await host.use("doc", (server) => server.snapshot().serverSeq), 0);
  });

  it("saves an action the server runs and sends it to pages, and nothing for one that is refused", async (t) => {
    const { host, stores } = setup(t);
    const item: PayloadSchema<string> = {
      "~standard": { version: 1, vendor: "test", validate: (value) => typeof value === "string" ? { value } : { issues: [{ message: "not a string" }] } },
    };
    const { add } = defineActions(Board, {
      add: {
        args: item,
        run({ items }, name, { refuse }) {
          if (items.toArray().includes(name)) refuse("exists");
          items.push(name);
        },
      },
    });
    const page = await connectSync(Board, { transport: createHttpTransport({ url: `${base}doc`, fetch: (input, init) => host(new Request(input, init)) }) });
    t.after(() => { page.close(); });
    const run = () => host.use("doc", (server) => server.act(add, "nightly report").reason?.code);
    assert.equal(await run(), undefined);
    assert.equal(await run(), "exists");
    await until(() => page.doc.state.items.length > 0, "the action's commit to arrive");
    assert.deepEqual(page.doc.state.items.toArray(), ["nightly report"]);
    const written = stores.saved.get("doc")!.entries.filter((entry) => typeof entry === "object" && entry !== null && "commit" in entry && entry.commit !== null);
    assert.equal(written.length, 1);
  });

  it("reports registration hook failures without exposing them or retaining unowned sessions", async (t) => {
    const failure = new Error("writer lookup failed");
    const reports: { error: unknown; id: string }[] = [];
    const { host, post } = setup(t, {
      registered() { throw failure; },
      onError(error, id) { reports.push({ error, id }); throw new Error("logger failed"); },
    });
    const reply = await post("doc/clients", {});
    assert.equal(reply.status, 500);
    const body = { error: "Client session could not be recorded" };
    assert.deepEqual(await reply.json(), body);

    const sent = Promise.withResolvers<string>();
    const connection = host.accept({ send(message) { sent.resolve(message); }, close() {} }, syncRequest(base + "doc/socket"));
    t.after(() => connection.close());
    connection.message(JSON.stringify({ id: 1, type: "register" }));
    assert.equal(await sent.promise, JSON.stringify({ id: 1, status: 500, body }));

    assert.deepEqual(reports.map(({ id }) => id), ["doc", "doc"]);
    for (const { error } of reports) assert.equal(error, failure);
    assert.deepEqual(await host.use("doc", (server) => server.checkpoint().clients), []);
  });

  it("reports batch resolver failures without changing HTTP or socket replies", async (t) => {
    const failure = new Error("resolver backend unavailable");
    const reports: { error: unknown; id: string }[] = [];
    let refusedWriter: string | undefined;
    const stores = storage();
    const { host, post, items } = setup(t, {
      open: (id) => openServer(Board, stores.store(id), {
        resolve({ batch }) {
          if (batch.clientId === refusedWriter) throw failure;
          return batch.operations;
        },
      }),
      onError(error, id) { reports.push({ error, id }); throw new Error("logger failed"); },
    });
    const [first, second] = await host.use("doc", (server) => [server.openClient(), server.openClient()] as const);
    refusedWriter = first;
    const insert = (clientId: string, value: string) => ({
      clientId, seq: 1, baseSeq: 0, operations: [{ type: "list/insert", path: "items", before: null,
        id: { bunchId: JSON.stringify([clientId, "items", 1]), counter: 0 }, value }],
    });
    const refused = insert(first, "retry");
    const [bad, good] = await Promise.all([post("doc/batches", refused), post("doc/batches", insert(second, "saved"))]);
    const body = { error: "Batch could not be applied" };
    assert.equal(bad.status, 409);
    assert.deepEqual(await bad.json(), body);
    assert.equal(good.status, 204);
    assert.deepEqual(await items("doc"), ["saved"]);

    const reply = Promise.withResolvers<string>();
    const socket = host.accept({ send(message) { reply.resolve(message); }, close() {} }, syncRequest(base + "doc/socket"));
    t.after(() => socket.close());
    socket.message(JSON.stringify({ id: 1, type: "submit", batch: refused }));
    assert.deepEqual(JSON.parse(await reply.promise), { id: 1, status: 409, body });
    assert.deepEqual(reports.map(({ id }) => id), ["doc", "doc"]);
    for (const { error } of reports) assert.equal(error, failure);

    refusedWriter = undefined;
    assert.equal((await post("doc/batches", refused)).status, 204);
    assert.deepEqual(await items("doc"), ["retry", "saved"]);
  });

  it("reports a refused writer allocation while keeping the generic registration response", async (t) => {
    const stores = storage();
    const onError = t.mock.fn<(error: unknown, id: string) => void>();
    const { post } = setup(t, { open: (id) => openServer(Board, stores.store(id), { maxClients: 0 }), onError });
    const reply = await post("doc/clients", {});
    assert.equal(reply.status, 409);
    assert.deepEqual(await reply.json(), { error: "Client session could not be opened" });
    assert.equal(onError.mock.callCount(), 1);
    const [error, id] = onError.mock.calls[0]!.arguments;
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Server client capacity exhausted");
    assert.equal(id, "doc");
  });

  it("reports an unexpected write-group failure after saving and keeps serving", async (t) => {
    const failure = new Error("could not read saved commits for broadcast");
    const onError = t.mock.fn<(error: unknown, id: string) => void>();
    const { host, get, write, items } = setup(t, { onError });
    const stream = new AbortController();
    t.after(() => stream.abort());
    assert.equal((await get("doc/events?since=0", stream.signal)).status, 200);
    const server = await host.use("doc", (document) => document);
    const broadcast = t.mock.method(server, "commitsSince", () => { throw failure; }, { times: 1 });
    await write("doc", "already saved");
    assert.equal(broadcast.mock.callCount(), 1);
    assert.equal(onError.mock.callCount(), 1);
    assert.deepEqual(onError.mock.calls[0]?.arguments, [failure, "doc"]);
    const catchUp = await get("doc/commits?since=0");
    assert.equal(catchUp.status, 200);
    assert.deepEqual(await items("doc"), ["already saved"]);
  });

  it("reports unexpected HTTP handler errors with the document ID and keeps the generic response", async (t) => {
    const failure = new Error("authorization backend unavailable");
    const onError = t.mock.fn<(error: unknown, id: string) => void>();
    const { get } = setup(t, { authorize() { throw failure; }, onError });
    const reply = await get("doc/commits?since=0");
    assert.equal(reply.status, 500);
    assert.deepEqual(await reply.json(), { error: "Internal server error" });
    assert.equal(onError.mock.callCount(), 1);
    assert.equal(onError.mock.calls[0]?.arguments[0], failure);
    assert.equal(onError.mock.calls[0]?.arguments[1], "doc");
  });

  it("holds socket messages until the document opens, and refuses sockets it cannot serve", async (t) => {
    const { host } = setup(t, { delay: 30, known: ["doc"] });
    const sent: { id?: number; status?: number }[] = [];
    const socket: SyncSocket = { send(message) { sent.push(JSON.parse(message) as { id?: number; status?: number }); }, close() {} }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler sends objects.
    const connection = host.accept(socket, syncRequest(base + "doc/socket"));
    connection.message(JSON.stringify({ id: 1, type: "register" }));
    connection.message(JSON.stringify({ id: 2, type: "commits", since: 0 }));
    await until(() => sent.length === 2, "both replies");
    assert.deepEqual(sent.map(({ id, status }) => [id, status]), [[1, 201], [2, 200]]);
    connection.close();
    for (const [path, code] of [["missing/socket", 1008], ["socket", 1008]] as const) {
      let closed: number | undefined;
      host.accept({ send() {}, close(reason) { closed = reason; } }, syncRequest(base + path));
      await until(() => closed !== undefined, path);
      assert.equal(closed, code, path);
    }
  });

  it("applies the socket limit to each loaded document", async (t) => {
    const { host } = setup(t, { maxSockets: 1 });
    const catchUp = JSON.stringify({ id: 1, type: "commits", since: 0 });
    function ask(id: string): Promise<string | number | undefined> {
      const result = Promise.withResolvers<string | number | undefined>();
      const connection = host.accept({ send(message) { result.resolve(message); }, close(code) { result.resolve(code); } },
        syncRequest(base + `${id}/socket`));
      connection.message(catchUp);
      return result.promise;
    }

    const reply = JSON.stringify({ id: 1, status: 200, body: { commits: [], readOnly: false } });
    assert.equal(await ask("a"), reply);
    assert.equal(await ask("a"), 1013);
    assert.equal(await ask("b"), reply);
  });

  it("bounds waiting sockets across documents until their admissions finish", async (t) => {
    const authorized = Promise.withResolvers<boolean>();
    const asked: string[] = [];
    const { host, stores } = setup(t, {
      maxSockets: 1,
      authorizeDocument(_request, id) { asked.push(id); return authorized.promise; },
    });
    const reply = Promise.withResolvers<string>();
    const codes: (number | undefined)[] = [];
    const socket = { send: reply.resolve, close(code?: number) { codes.push(code); } };
    const first = host.accept(socket, syncRequest(base + "a/socket"));
    host.accept(socket, syncRequest(base + "b/socket"));
    assert.deepEqual(codes, [1013]);
    assert.deepEqual(asked, ["a"]);
    first.close();
    host.accept(socket, syncRequest(base + "b/socket"));
    assert.deepEqual(codes, [1013, 1013], "a disconnect does not create a second pending authorization");
    authorized.resolve(true);
    await authorized.promise;
    const admitted = host.accept(socket, syncRequest(base + "b/socket"));
    admitted.message(JSON.stringify({ id: 1, type: "commits", since: 0 }));
    assert.equal(await reply.promise, JSON.stringify({ id: 1, status: 200, body: { commits: [], readOnly: false } }));
    assert.deepEqual(stores.opened, ["b"], "an already disconnected socket does not open its document");
  });

  it("enforces message bytes and a shared 4 MiB budget before the handler takes a socket", async (t) => {
    const authorized = Promise.withResolvers<boolean>();
    const mib = 1024 * 1024;
    const { host } = setup(t, { maxBodySize: mib, authorizeDocument: () => authorized.promise });
    const codes: (number | undefined)[] = [];
    const socket = { send() {}, close(code?: number) { codes.push(code); } };
    const accept = (id: string) => host.accept(socket, syncRequest(base + id + "/socket"));
    const open = accept("a");
    const emoji = "😀".repeat(mib / 4);
    open.message(emoji);
    assert.deepEqual(codes, []);
    accept("b").message(emoji + "!");
    assert.deepEqual(codes, [1009], "UTF-8 byte length, not JS string length");
    accept("b").message(new Uint8Array(mib + 1));
    assert.deepEqual(codes, [1009, 1009]);

    const other = accept("c");
    for (let index = 0; index < 3; index++) other.message(new Uint8Array(mib));
    assert.deepEqual(codes, [1009, 1009]);
    other.message(new Uint8Array([0]));
    assert.deepEqual(codes, [1009, 1009, 1013]);

    const replacement = accept("d");
    for (let index = 0; index < 3; index++) replacement.message(new Uint8Array(mib));
    assert.deepEqual(codes, [1009, 1009, 1013], "refusal released the buffered bytes");
    open.close();
    await host.close();
    assert.deepEqual(codes, [1009, 1009, 1013, 1001], "shutdown closes still-waiting sockets");
    authorized.resolve(true);
  });

  it("runs use() in the document's queue, then saves and pushes; and close() unloads everything", async (t) => {
    const { host, stores, get } = setup(t, { known: ["doc"] });
    const stream = await get("doc/events?since=0");
    const reader = stream.body!.getReader();
    // A server-side edit, as a webhook might make: a session and its batch.
    await host.use("doc", (server) => {
      const clientId = server.openClient();
      server.receive({ clientId, seq: 1, baseSeq: 0, operations: [{ type: "list/insert", path: "items", before: null,
        id: { bunchId: JSON.stringify([clientId, "items", 1]), counter: 0 }, value: "from the server" }] });
    });
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("from the server")) text += decoder.decode((await reader.read()).value);
    assert.ok(stores.saved.get("doc")!.entries.length > 0, "saved before it was pushed");
    await assert.rejects(host.use("missing", () => 1), /Unknown document: missing/);
    await reader.cancel();
    await host.close();
    assert.deepEqual(host.documents, []);
    assert.equal(stores.locked.size, 0);
    assert.equal((await get("doc/commits?since=0")).status, 503);
    await assert.rejects(host.use("doc", () => 1), /closing/);
    assert.equal(host.close(), host.close());
  });

  it("saves and pushes earlier commits when use() rejects", async (t) => {
    const { host, stores, get } = setup(t);
    const stream = await get("doc/events?since=0", AbortSignal.timeout(5000));
    const reader = stream.body!.getReader();
    const failure = new Error("after the write");
    await assert.rejects(host.use("doc", async (server) => {
      server.write((state) => { state.items.push("from the failed work"); });
      await Promise.resolve();
      throw failure;
    }), (error) => error === failure);

    assert.equal(stores.saved.get("doc")!.entries.length, 1);
    const response = await get("doc/commits?since=0");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /from the failed work/);
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("from the failed work")) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value);
    }
    await reader.cancel();
  });

  it("unloads the document if use() rejects and saving its earlier commits fails", async (t) => {
    const { host, stores, get } = setup(t);
    stores.failNextAppend(new Error("disk full"));
    await assert.rejects(host.use("doc", (server) => {
      server.write((state) => { state.items.push("unsaved"); });
      throw new Error("after the write");
    }), /Checkpoint could not be saved/);

    await until(() => !stores.locked.has("doc"), "the failed document to unload");
    const response = await get("doc/commits?since=0");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { commits: [], readOnly: false });
  });

  it("refuses requests still waiting for authorization when the host closes", async (t) => {
    const authorization = Promise.withResolvers<boolean>();
    const socketClosed = Promise.withResolvers<number | undefined>();
    const opened: string[] = [];
    const { host, get } = setup(t, {
      authorizeDocument: () => authorization.promise,
      async open(id) { opened.push(id); return undefined; },
    });
    const response = get("http/commits?since=0");
    host.accept({ send() {}, close(code) { socketClosed.resolve(code); } }, syncRequest(base + "ws/socket"));
    const holder = host.holderOf(syncRequest(base + "forward/socket"));

    await host.close();
    authorization.resolve(true);
    const reply = await response;
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: "The host is closing" });
    assert.equal(await socketClosed.promise, 1001);
    assert.equal(await holder, undefined);
    assert.deepEqual(opened, []);
  });

  it("does not open or reopen a document after waiting for capacity during shutdown", async (t) => {
    const releasing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stores = storage();
    const store = stores.store("a");
    const closeStore = store.close.bind(store);
    const close = t.mock.method(store, "close", async () => {
      releasing.resolve();
      await release.promise;
      await closeStore();
    });
    const opened: string[] = [];
    const { host, get } = setup(t, { maxDocuments: 1, async open(id) {
      opened.push(id);
      return opened.length === 1 ? openServer(Board, store) : undefined;
    } });
    const snapshot = await host.use("a", (server) => server.snapshot());
    const next = get("b/commits?since=0");
    await releasing.promise;
    const wouldRun = t.mock.fn(() => {});
    const same = host.use("a", wouldRun);
    const restore = host.restore("a", snapshot);
    const refused = Promise.allSettled([same, restore]);

    const shutdown = host.close();
    release.resolve();
    await shutdown;
    await refused;
    await assert.rejects(same, /The host is closing/);
    await assert.rejects(restore, /The host is closing/);
    const reply = await next;
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: "The host is closing" });
    assert.equal(wouldRun.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(opened, ["a"]);
    assert.equal(stores.locked.size, 0);
    assert.deepEqual(host.documents, []);
  });

  it("waits for a document still opening and releases its store once", async (t) => {
    const opening = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
    const releasing = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
    const stores = storage();
    const store = stores.store("doc");
    const closeStore = store.close.bind(store);
    const close = t.mock.method(store, "close", async () => {
      releasing.resolve();
      await released.promise;
      await closeStore();
    });
    let opens = 0;
    let closingFromOpen: Promise<void> | undefined;
    const { host, get } = setup(t, { async open() {
      if (++opens > 1) return undefined;
      closingFromOpen = host.close();
      opening.resolve();
      await opened.promise;
      return openServer(Board, store);
    } });
    const response = get("doc/commits?since=0");
    await opening.promise;
    const shutdown = host.close();
    let stopped = false;
    void shutdown.then(() => { stopped = true; });
    opened.resolve();
    await releasing.promise;
    const stoppedBeforeRelease = stopped;
    released.resolve();
    await shutdown;
    assert.equal(stoppedBeforeRelease, false);
    assert.equal(closingFromOpen, shutdown);
    assert.equal(host.close(), shutdown);
    assert.equal((await response).status, 503);
    assert.equal(opens, 1);
    assert.equal(close.mock.callCount(), 1);
    assert.equal(stores.locked.size, 0);
    assert.deepEqual(host.documents, []);
  });

  it("shares the shutdown result with socket close callbacks and waits for running work", async (t) => {
    const authorized = Promise.withResolvers<void>();
    const working = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const { host, get, stores } = setup(t, { authorizeDocument(request) {
      if (request.url.endsWith("/socket")) authorized.resolve();
      return true;
    } });
    assert.equal((await get("doc/commits?since=0")).status, 200);
    const closed = Promise.withResolvers<number | undefined>();
    let reentrantClose: Promise<void> | undefined;
    host.accept({ send() {}, close(code) {
      reentrantClose = host.close();
      closed.resolve(code);
    } }, syncRequest(base + "doc/socket"));
    await authorized.promise;
    const work = host.use("doc", async () => {
      working.resolve();
      await finish.promise;
      return "finished";
    });
    await working.promise;

    const shutdown = host.close();
    const code = await closed.promise;
    const lockedDuringWork = stores.locked.has("doc");
    finish.resolve();
    assert.equal(await work, "finished");
    await shutdown;
    assert.equal(code, 1001);
    assert.equal(lockedDuringWork, true);
    assert.equal(reentrantClose, shutdown);
    assert.equal(stores.locked.size, 0);
  });

  it("restores a document to a snapshot as a new commit, saved and then pushed", async (t) => {
    const { host, stores, get, write, items } = setup(t, { known: ["doc", "other"] });
    await write("doc", "first");
    const version = await host.use("doc", (server) => server.snapshot());
    await write("doc", "second");
    await write("other", "elsewhere");
    const stream = await get("doc/events?since=2");
    const reader = stream.body!.getReader();
    const restored = await host.restore("doc", version);
    assert.equal(restored?.commit.serverSeq, 3);
    assert.deepEqual(restored.commit.operations.map((operation) => operation.type), ["list/delete"]);
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes('"serverSeq":3')) text += decoder.decode((await reader.read()).value);
    await reader.cancel();
    assert.ok(stores.saved.get("doc")!.entries.length > 0, "saved before it was pushed");
    assert.deepEqual(await items("doc"), ["first"]);
    assert.deepEqual(await items("other"), ["elsewhere"], "other documents are untouched");
    assert.equal(await host.restore("doc", version), undefined, "nothing differs now");
    await assert.rejects(host.restore("missing", version), /Unknown document: missing/);
  });

  it("serves documents from one Postgres pool, and stops writing a document another host took over", async (t) => {
    const database = new PGlite();
    t.after(() => database.close());
    const errors: unknown[] = [];
    const hostFor = (pool: { query: PGlite["query"] }) => createSyncHost(Board, {
      open: async (id) => openServer(Board, await openPostgresServerStore({ pool, document: id })),
      onError: (error) => { errors.push(error); },
    });
    const first = hostFor({ query: database.query.bind(database) });
    const second = hostFor({ query: database.query.bind(database) });
    t.after(() => Promise.all([first.close(), second.close()]));
    const register = (host: typeof first, id: string) =>
      host(syncRequest(`${base}${id}/clients`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
    const statuses = await Promise.all(["a", "b", "c", "a", "b", "c"].map(async (id) => (await register(first, id)).status));
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 201]);
    assert.deepEqual([...first.documents].sort(), ["a", "b", "c"]);
    assert.equal((await register(second, "a")).status, 503, "the first host holds a");
    assert.ok(errors.some((error) => error instanceof CheckpointLockedError));
    // The first host stalls past its lease; the second takes the document over.
    await database.query("UPDATE articollab_leases SET expires_at = now() - interval '1 second' WHERE document = 'a'");
    assert.equal((await register(second, "a")).status, 201);
    assert.equal((await register(first, "a")).status, 500, "a write the lease no longer covers fails");
    await until(() => !first.documents.includes("a"), "the first host to unload a");
    assert.equal((await register(first, "a")).status, 503, "and it cannot open a again while the second host holds it");
    assert.equal((await register(first, "b")).status, 201, "other documents carry on");
  });

  it("checks its options when created", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A missing option on purpose.
    assert.throws(() => createSyncHost(Board, {} as SyncHostOptions<Shape>), /open must be a function/);
    const open = async () => undefined;
    assert.throws(() => createSyncHost(Board, { open, idleTimeout: -1 }), RangeError);
    assert.throws(() => createSyncHost(Board, { open, maxDocuments: 0 }), RangeError);
    assert.throws(() => createSyncHost(Board, { open, maxBodySize: 1.5 }), RangeError, "the handler's own options too");
  });
});
