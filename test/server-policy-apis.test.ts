// What a server policy needs without workarounds: the writer's ID on its client, a read view of the
// state before each batch in `resolve`, and trusted edits made by the server itself.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SAVED_DATA_FORMAT,
  createClient, createServer, defineDocument, list, map, PayloadValidationError, text,
  type ClientBatch, type DocumentOperation, type ServerLogEntry, type ServerResolver, type StandardSchemaV1,
} from "@articollab/core";

const Doc = defineDocument({ body: text(), items: list<string>(), owners: map<string>() });
type Shape = typeof Doc.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

function writer(server: ReturnType<typeof createServer<Shape>>) {
  const outbox: Batch[] = [];
  const doc = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  return { doc, outbox };
}

/** The items the server holds. */
const read = (server: ReturnType<typeof createServer<Shape>>) =>
  createClient(Doc, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.items.toArray();

describe("doc.clientId", () => {
  it("is the writer ID the client was created with, readable inside a transaction", () => {
    const server = createServer(Doc);
    const { doc } = writer(server);
    assert.equal(doc.clientId, "client-1");
    doc.transact(() => {
      doc.state.owners.set("x", doc.clientId);
    });
    assert.equal(doc.state.owners.get("x"), "client-1");
  });
});

describe("the resolver's state", () => {
  it("reads the document before the batch, as a client would", () => {
    const seen: unknown[] = [];
    const server = createServer(Doc, { resolve({ batch, state }) {
      seen.push({ body: state.body.toString(), items: state.items.toArray(), owner: state.owners.get("x") ?? null });
      return batch.operations;
    } });
    const a = writer(server);
    a.doc.transact(() => { a.doc.state.body.insert(0, "The color red"); a.doc.state.items.push("one"); a.doc.state.owners.set("x", "a"); });
    server.receive(a.outbox.shift()!);
    const range = a.doc.state.body.rangeAt(4, 5);
    a.doc.state.body.delete(4, 6);
    server.receive(a.outbox.shift()!);
    assert.deepEqual(seen, [
      { body: "", items: [], owner: null },
      { body: "The color red", items: ["one"], owner: "a" },
    ]);

    // Cursors and ranges resolve as on a client: here, the range a writer took before deleting it.
    let found: unknown;
    const reading = createServer(Doc, { checkpoint: server.checkpoint(), resolve({ batch, state }) {
      found = { now: state.body.rangeIndex(range) };
      return batch.operations;
    } });
    const b = writer(reading);
    b.doc.state.items.push("two");
    reading.receive(b.outbox.shift()!);
    assert.deepEqual(found, { now: { index: 4, count: 0 } });
  });

  it("refuses edits to every collection", () => {
    const errors: unknown[] = [];
    const server = createServer(Doc, { resolve({ batch, state }) {
      for (const edit of [() => { state.items.push("sneaky"); }, () => { state.body.insert(0, "x"); }, () => { state.owners.set("x", "y"); }]) {
        try { edit(); } catch (caught) { errors.push(caught); }
      }
      return batch.operations;
    } });
    const a = writer(server);
    a.doc.state.items.push("one");
    server.receive(a.outbox.shift()!);
    assert.equal(errors.length, 3);
    for (const error of errors) {
      assert.ok(error instanceof TypeError);
      assert.match(error.message, /read-only/);
    }
    assert.deepEqual(createClient(Doc, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.items.toArray(), ["one"]);
  });

  it("still shows the state before its batch when read later", () => {
    let kept: { items: { toArray(): string[] } } | undefined;
    const server = createServer(Doc, { resolve({ batch, state }) {
      kept ??= state;
      return batch.operations;
    } });
    const a = writer(server);
    a.doc.state.items.push("one");
    a.doc.state.items.push("two");
    server.receive(a.outbox.shift()!);
    server.receive(a.outbox.shift()!);
    assert.deepEqual(kept!.items.toArray(), []);
  });
});

describe("server.write()", () => {
  it("commits the edit, which every writer receives, and returns the callback's value", () => {
    const server = createServer(Doc);
    const a = writer(server);
    const { value, commit } = server.write((state) => {
      state.items.push("from the server");
      state.owners.set("x", "server");
      return state.items.length;
    });
    assert.equal(value, 1);
    assert.ok(commit !== undefined);
    assert.equal(commit.serverSeq, 1);
    assert.equal(commit.operations.length, 2);
    a.doc.receive(commit);
    assert.deepEqual(a.doc.state.items.toArray(), ["from the server"]);
    assert.equal(a.doc.state.owners.get("x"), "server");
  });

  it("is trusted: the resolver does not see it", () => {
    const resolve: ServerResolver<Shape> = () => [];
    const server = createServer(Doc, { resolve });
    const { commit } = server.write((state) => { state.items.push("kept"); });
    assert.equal(commit?.operations.length, 1);
    assert.deepEqual(createClient(Doc, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.items.toArray(), ["kept"]);
  });

  it("edits the current state, with whatever other writers sent before", () => {
    const server = createServer(Doc);
    const a = writer(server);
    a.doc.state.body.insert(0, "Friday");
    server.receive(a.outbox.shift()!);
    const { value } = server.write((state) => {
      const before = state.body.toString();
      state.body.delete(0, 6);
      state.body.insert(0, "Monday");
      return before;
    });
    assert.equal(value, "Friday");
    assert.equal(createClient(Doc, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.body.toString(), "Monday");
  });

  it("commits nothing and leaves no session open when the callback changes nothing or throws", () => {
    const server = createServer(Doc, { maxClients: 0 });
    assert.deepEqual(server.write(() => "nothing"), { value: "nothing", commit: undefined });
    assert.throws(() => server.write((state) => { state.items.push("lost"); throw new Error("stop"); }), /stop/);
    assert.deepEqual(server.listClients(), []);
    assert.equal(server.snapshot().serverSeq, 0);
    assert.deepEqual(read(server), []);
  });

  it("checks payloads against the schema, committing nothing when one is invalid", () => {
    const name: StandardSchemaV1<string> = { "~standard": { version: 1, vendor: "test",
      validate: (input) => typeof input === "string" ? { value: input } : { issues: [{ message: "A string" }] } } };
    const Checked = defineDocument({ owners: map(name) });
    const server = createServer(Checked);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An invalid payload, as plain JavaScript could send.
    assert.throws(() => server.write((state) => { state.owners.set("x", 1 as unknown as string); }), PayloadValidationError);
    assert.deepEqual(server.listClients(), []);
    assert.equal(server.snapshot().serverSeq, 0);
    assert.deepEqual(createClient(Checked, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.owners.toObject(), {});
  });

  it("refuses an async callback without committing its edits or leaving an unhandled rejection", async () => {
    const server = createServer(Doc);
    assert.throws(
      // @ts-expect-error -- The edit must be synchronous.
      () => server.write(async (state) => {
        state.items.push("before the await");
        await Promise.resolve();
        state.items.push("after the await");
        throw new Error("async callback failed");
      }),
      { name: "TypeError", message: /needs a synchronous edit/ },
    );
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.deepEqual(server.listClients(), []);
    assert.equal(server.snapshot().serverSeq, 0);
    assert.deepEqual(read(server), []);
  });

  it("does not need a writer session", () => {
    const server = createServer(Doc, { maxClients: 0 });
    const { commit } = server.write((state) => {
      assert.deepEqual(server.listClients(), []);
      state.items.push("one");
    });
    assert.equal(commit?.serverSeq, 1);
    assert.deepEqual(server.listClients(), []);
  });

  it("is recorded in the log, so a server restored from it holds the edit", () => {
    const entries: ServerLogEntry<Shape>[] = [];
    const server = createServer(Doc);
    server.on("entry", (entry) => { entries.push(entry); });
    const { commit } = server.write((state) => { state.items.push("logged"); });
    server.write(() => {});
    assert.throws(() => server.write(() => { throw new Error("edit failed"); }), /edit failed/);
    assert.deepEqual(entries, [
      { format: SAVED_DATA_FORMAT, type: "write", clientId: "client-1", commit },
      { format: SAVED_DATA_FORMAT, type: "write", clientId: "client-2", commit: null },
      { format: SAVED_DATA_FORMAT, type: "write", clientId: "client-3", commit: null },
    ]);
    const restored = createServer(Doc, { log: entries });
    assert.deepEqual(restored.checkpoint(), server.checkpoint());
  });

  it("leaves a log that restores under the same maxClients, even with every session in use", () => {
    for (const maxClients of [0, 2]) {
      const entries: ServerLogEntry<Shape>[] = [];
      const server = createServer(Doc, { maxClients });
      server.on("entry", (entry) => { entries.push(entry); });
      for (let index = 0; index < maxClients; index++) server.openClient();
      server.write((state) => { state.items.push("written"); });
      server.write(() => {});
      const restored = createServer(Doc, { log: entries, maxClients });
      assert.deepEqual(restored.snapshot(), server.snapshot());
      assert.deepEqual(restored.listClients(), server.listClients());
    }
  });

  it("retains the commit without a session when a log listener throws", () => {
    const server = createServer(Doc, { maxClients: 1 });
    const stop = server.on("entry", (entry) => {
      assert.equal(entry.type, "write");
      throw new Error("disk full");
    });
    assert.throws(() => server.write((state) => { state.items.push("one"); }), /disk full/);
    assert.deepEqual(read(server), ["one"]);
    assert.deepEqual(server.listClients(), []);
    stop();
    assert.equal(server.openClient(), "client-2");
  });

  it("cannot run inside a resolver or inside another write", () => {
    const errors: unknown[] = [];
    const server = createServer(Doc, { resolve({ batch }) {
      try { server.write(() => {}); } catch (error) { errors.push(error); }
      return batch.operations;
    } });
    const a = writer(server);
    a.doc.state.items.push("one");
    server.receive(a.outbox.shift()!);
    server.write(() => { try { server.write(() => {}); } catch (error) { errors.push(error); } });
    assert.equal(errors.length, 2);
    for (const error of errors) assert.match(String(error), /reentrant/);
  });
});
