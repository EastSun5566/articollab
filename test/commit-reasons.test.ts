// Why a batch was changed or refused: `reject(detail)` in a check and `explain(code, detail)` in a
// resolver put a reason on the commit, which reaches the writer live, after a reload and after a
// server restart, and is left out for clients that cannot decode it.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
  createClient, createServer, decodeClientCheckpoint, decodeServerCheckpoint, decodeServerCommit, decodeServerLogEntry,
  defineDocument, map, WireDecodeError,
  type ClientBatch, type CreateServerOptions, type DocumentOperation, type ServerCommit, type ServerDocument,
  type ServerLogEntry, type ServerResolver, type TransformEvent,
} from "@articollab/core";
import { connectSync, createHttpTransport, createSyncHandler } from "@articollab/sync";

const Files = defineDocument({ names: map<string>() });
type Shape = typeof Files.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;
type Options = CreateServerOptions<Shape>;

/** Refuses the name "forbidden", and says so. */
const checks: Options["checks"] = {
  allowedName: { paths: ["names"], test({ after, reject }) {
    for (const [key, name] of after.names) if (name === "forbidden") reject({ key, tried: [name] });
  } },
};
/** Commits a taken name as "name (2)", and says so. */
const resolve: ServerResolver<Shape> = ({ batch, state, explain }) => batch.operations.map((operation) => {
  if (operation.type !== "map/set" || ![...state.names].some(([key, name]) => key !== operation.key && name === operation.value)) return operation;
  explain("nameTaken", { name: operation.value });
  return { ...operation, value: `${operation.value} (2)` };
});
const refused = { code: "allowedName", detail: { key: "a", tried: ["forbidden"] } };

function writer(server: ServerDocument<Shape>) {
  const outbox: Batch[] = [];
  const events: TransformEvent<DocumentOperation<Shape>>[] = [];
  const doc = createClient(Files, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  doc.on("transform", (event) => { events.push(event); });
  const set = async (key: string, name: string) => {
    const { settled } = doc.track(() => { doc.state.names.set(key, name); });
    const { commit } = server.receive(outbox.shift()!);
    doc.receive(commit);
    return { outcome: (await settled)!, commit };
  };
  return { doc, outbox, events, set };
}

describe("commit reasons", () => {
  it("tells the writer which check refused its batch, with the check's detail", async () => {
    const { set, events } = writer(createServer(Files, { checks }));
    const { outcome, commit } = await set("a", "forbidden");
    assert.equal(outcome.status, "rejected");
    assert.deepEqual(outcome.reason, refused);
    assert.deepEqual(commit.reason, refused);
    assert.deepEqual(events.map(({ reason }) => reason), [refused]);
    assert.ok(Object.isFrozen(commit.reason) && Object.isFrozen(commit.reason?.detail));
  });

  it("gives only the check's name when it passes no detail", async () => {
    const { set } = writer(createServer(Files, { checks: { never: { paths: ["names"], test({ reject }) { reject(); } } } }));
    assert.deepEqual((await set("a", "x")).commit.reason, { code: "never" });
  });

  it("tells the writer why the resolver changed its batch", async () => {
    const { set, events } = writer(createServer(Files, { resolve }));
    await set("a", "notes");
    const { outcome, commit } = await set("b", "notes");
    assert.equal(outcome.status, "transformed");
    assert.deepEqual(commit.reason, { code: "nameTaken", detail: { name: "notes" } });
    assert.deepEqual(events.map(({ reason, added }) => [reason?.code, added.length]), [["nameTaken", 1]]);
  });

  it("has no reason on a commit equal to its batch, or where none was given", async () => {
    const equal = writer(createServer(Files, { resolve({ batch, explain }) { explain("unused"); return batch.operations.map((operation) => ({ ...operation })); } }));
    const accepted = await equal.set("a", "x");
    assert.equal(accepted.outcome.status, "accepted");
    assert.equal(Object.hasOwn(accepted.commit, "reason"), false);
    const silent = writer(createServer(Files, { resolve: () => [] }));
    const { outcome, commit } = await silent.set("a", "x");
    assert.equal(outcome.status, "rejected");
    assert.equal(Object.hasOwn(outcome, "reason") || Object.hasOwn(commit, "reason") || Object.hasOwn(silent.events[0]!, "reason"), false);
  });

  it("keeps the last explanation, and a check's reason over the resolver's", async () => {
    const twice: ServerResolver<Shape> = ({ explain }) => { explain("first"); explain("second"); return []; };
    assert.deepEqual((await writer(createServer(Files, { resolve: twice })).set("a", "x")).commit.reason, { code: "second" });
    const both: ServerResolver<Shape> = ({ explain }) => { explain("renamed"); return [{ type: "map/set", path: "names", key: "a", value: "forbidden" }]; };
    assert.deepEqual((await writer(createServer(Files, { resolve: both, checks })).set("a", "x")).commit.reason, refused);
  });

  it("drops the resolver's explanation when its result cannot apply", async () => {
    const { set } = writer(createServer(Files, { resolve({ explain }) {
      explain("merged");
      return [{ type: "map/update", path: "names", key: "gone", fields: {} } as unknown as DocumentOperation<Shape>]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- An update of a value that is not an object.
    } }));
    const { commit } = await set("a", "x");
    assert.deepEqual([commit.operations.length, commit.reason], [0, undefined]);
  });

  it("owns the detail, and fails without a change where it is not JSON or the code is empty", () => {
    const detail = { names: ["x"] };
    const server = createServer(Files, { checks: { owned: { paths: ["names"], test({ reject }) { reject(detail); } } } });
    const { doc, outbox } = writer(server);
    doc.state.names.set("a", "x");
    const { commit } = server.receive(outbox[0]!);
    detail.names.push("later");
    assert.deepEqual(commit.reason, { code: "owned", detail: { names: ["x"] } });
    const invalid: [Options, RegExp][] = [
      [{ checks: { bad: { paths: ["names"], test({ reject }) { reject({ at: Number.NaN }); } } } }, /reason bad must be JSON.*\/at/],
      // @ts-expect-error -- A function is not JSON.
      [{ resolve({ explain }) { explain("bad", () => 1); return []; } }, /reason bad must be JSON/],
      [{ resolve({ explain }) { explain(""); return []; } }, /non-empty code/],
    ];
    for (const [options, message] of invalid) {
      const failing = createServer(Files, options);
      const sender = writer(failing);
      sender.doc.state.names.set("a", "x");
      const before = failing.checkpoint();
      assert.throws(() => failing.receive(sender.outbox[0]!), { name: "TypeError", message });
      assert.deepEqual(failing.checkpoint(), before);
    }
    assert.throws(() => createServer(Files, { checks: { "": { paths: ["names"], test() {} } } }), /needs a name/);
  });
});

describe("saved reasons", () => {
  const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

  it("saves format 2 only for data that holds a reason, and restores it", async () => {
    const server = createServer(Files, { checks });
    const entries: ServerLogEntry<Shape>[] = [];
    server.on("entry", (entry) => { entries.push(entry); });
    const base = server.checkpoint();
    const { doc, set } = writer(server);
    await set("a", "fine");
    assert.equal(Object.hasOwn(server.checkpoint(), "format"), false);
    await set("a", "forbidden");
    assert.equal(server.checkpoint().format, 2);
    assert.deepEqual(entries.map((entry) => "format" in entry ? entry.format : 1), [1, 1, 2]);
    assert.equal(Object.hasOwn(doc.checkpoint(), "format") || Object.hasOwn(server.snapshot(), "format"), false);

    const checkpoint = decodeServerCheckpoint(Files, json(server.checkpoint()));
    assert.deepEqual(checkpoint, server.checkpoint());
    const log = entries.map((entry) => decodeServerLogEntry(Files, json(entry)));
    assert.deepEqual(log, entries);
    for (const restored of [createServer(Files, { checkpoint }), createServer(Files, { checkpoint: base, log })]) {
      assert.deepEqual(restored.checkpoint(), server.checkpoint());
      assert.deepEqual(restored.commitsSince(1)![0]!.reason, refused);
    }
    // An open writer can still retry a refusal after it leaves history.
    const replayOnly = createServer(Files, { checkpoint, maxHistory: 0 }).checkpoint();
    assert.equal(replayOnly.format, 2);
    assert.deepEqual(decodeServerCheckpoint(Files, json(replayOnly)), replayOnly);
    // A later edit replaces that retry record.
    const short = createServer(Files, { checkpoint, maxHistory: 1 });
    short.receive({ clientId: doc.clientId, seq: 3, operations: [{ type: "map/set", path: "names", key: "a", value: "fine again" }] });
    assert.equal(Object.hasOwn(short.checkpoint(), "format"), false);
  });

  it("decodes a commit's reason and refuses an invalid one", () => {
    const commit = { serverSeq: 1, source: { clientId: "client-1", seq: 1 }, operations: [] };
    assert.deepEqual(decodeServerCommit(Files, { ...commit, reason: refused }), { ...commit, reason: refused });
    for (const [reason, path] of [
      [{}, "/reason/code"], [{ code: "" }, "/reason/code"], [{ code: 1 }, "/reason/code"], ["late", "/reason"], [null, "/reason"],
      [{ code: "x", detail: Number.NaN }, "/reason/detail"], [{ code: "x", message: "m" }, "/reason/message"],
    ] as const) {
      assert.throws(() => decodeServerCommit(Files, { ...commit, reason }), (error) => error instanceof WireDecodeError && error.path === path, JSON.stringify(reason));
    }
  });

  it("reaches a writer that reloaded before the answer arrived", async () => {
    const server = createServer(Files, { checks });
    const { doc, outbox } = writer(server);
    doc.state.names.set("a", "forbidden");
    const checkpoint = decodeClientCheckpoint(Files, json(doc.checkpoint()));
    server.receive(outbox[0]!);
    const reloaded = createClient(Files, { clientId: doc.clientId, checkpoint, onBatch() {} });
    const events: TransformEvent<DocumentOperation<Shape>>[] = [];
    reloaded.on("transform", (event) => { events.push(event); });
    const settled = reloaded.settled(checkpoint.pendingBatches[0]!);
    for (const commit of server.commitsSince(0)!) reloaded.receive(decodeServerCommit(Files, json(commit)));
    const outcome = await settled;
    assert.ok(outcome.status === "rejected");
    assert.deepEqual([outcome.reason, events[0]?.reason, events[0]?.batch.operations[0]], [refused, refused, doc.checkpoint().pendingBatches[0]!.operations[0]]);
  });
});

describe("reasons over the sync adapter", () => {
  /** Commits a handler sends for `query`, from catch-up and from its event stream. */
  async function read(t: TestContext, handle: ReturnType<typeof createSyncHandler>, query: string): Promise<ServerCommit[][]> {
    const url = (route: string) => new Request(`http://sync.test/api/${route}?since=0${query}`);
    const caughtUp = await (await handle(url("commits"))).json() as ServerCommit[]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The handler's own commits.
    const reader = (await handle(url("events"))).body!.getReader();
    t.after(() => reader.cancel());
    const frame = new TextDecoder().decode((await reader.read()).value);
    const pushed = JSON.parse(/^data: ?(.*)$/m.exec(frame)![1]!) as ServerCommit[]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- As above.
    // A socket sends the same frames, in its own envelope.
    const socket = await new Promise<ServerCommit[]>((received) => {
      const connection = handle.accept({
        send(message) { const reply = JSON.parse(message) as { type?: string; commits?: ServerCommit[] }; if (reply.type === "commits") received(reply.commits!); }, // oxlint-disable-line typescript/no-unsafe-type-assertion -- As above.
        close() {},
      }, new Request(`http://sync.test/socket?${query.slice(1)}`));
      t.after(() => { connection.close(); });
      connection.message(JSON.stringify({ id: 1, type: "subscribe", since: 0 }));
    });
    return [caughtUp, pushed, socket];
  }

  it("sends reasons to protocol 2, and commits without them to protocol 1, which 0.18 speaks", async (t) => {
    const server = createServer(Files, { checks });
    const { set } = writer(server);
    await set("a", "fine");
    await set("a", "forbidden");
    const handle = createSyncHandler(Files, server);
    t.after(() => handle.close());
    for (const commits of await read(t, handle, "&articollab-protocol=2")) {
      assert.deepEqual(commits.map(({ reason }) => reason), [undefined, refused]);
    }
    for (const query of ["", "&articollab-protocol=1"]) {
      for (const commits of await read(t, handle, query)) {
        assert.equal(commits.length, 2);
        for (const commit of commits) assert.deepEqual(Object.keys(commit), ["serverSeq", "source", "operations"]);
      }
    }
  });

  it("reaches a connected writer and keeps it connected", async (t) => {
    const server = createServer(Files, { checks });
    const handle = createSyncHandler(Files, server);
    const sync = await connectSync(Files, { pollInterval: 0, push: false,
      transport: createHttpTransport({ url: "http://sync.test/api/", fetch: (input, init) => handle(new Request(input, init)) }) });
    t.after(async () => { sync.close(); await handle.close(); });
    const { settled } = sync.doc.track(() => { sync.doc.state.names.set("a", "forbidden"); });
    assert.equal(await sync.sync(), true);
    const outcome = await settled;
    assert.ok(outcome?.status === "rejected");
    assert.deepEqual(outcome.reason, refused);
    assert.equal(sync.status, "idle");
  });
});
