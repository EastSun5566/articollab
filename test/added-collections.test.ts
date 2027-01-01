import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  counter, counterMap, createClient, createServer, createUndoManager, decodeClientBatch, decodeClientCheckpoint, decodeServerCheckpoint, decodeSnapshot, defineDocument,
  list, map, restoreSnapshot, text, value, WireDecodeError, type ClientBatch,
} from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { connectSync, createSyncHandler, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";

const tables = defineTables();
const body = text({ embeds: { table: {} } });
/** The app's first schema, and a later one with more collections. */
const Before = defineDocument({ body });
const definition = {
  body, ...tables.collections, title: value("Untitled"), items: list<string>(), votes: counter(3), likes: counterMap(),
  cards: map<{ readonly name: string }>(),
};
const After = defineDocument(definition, { added: ["tables", "tableCells", "title", "items", "votes", "likes", "cards"] });
const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const fails = (path: string) => (error: unknown) => {
  assert.ok(error instanceof WireDecodeError);
  assert.equal(error.path, path);
  return true;
};
/** Saved data without one collection in its snapshot. */
const without = (checkpoint: { readonly snapshot: { readonly data: object } }, path: string): object => ({
  ...checkpoint, snapshot: { ...checkpoint.snapshot, data: Object.fromEntries(Object.entries(checkpoint.snapshot.data).filter(([key]) => key !== path)) },
});

/** A document saved under the first schema: two commits, and a writer with an unsent draft. */
function saved() {
  const server = createServer(Before);
  const sent: ClientBatch<never>[] = [];
  const writer = createClient(Before, { clientId: server.openClient(), onBatch(batch) { sent.push(batch as never); } }); // oxlint-disable-line typescript/no-unsafe-type-assertion -- Kept only to send again.
  writer.state.body.insert(0, "Hello");
  writer.state.body.insert(5, " world");
  for (const batch of sent.splice(0)) writer.receive(server.receive(batch).commit);
  const version = json(server.snapshot());
  writer.state.body.insert(0, "Draft: ");
  return { server: json(server.checkpoint()), client: json(writer.checkpoint()), version };
}

describe("a collection named in added", () => {
  it("starts as in a new document, on the server and for a writer with an unsent draft", () => {
    const old = saved();
    const server = createServer(After, { checkpoint: decodeServerCheckpoint(After, old.server) });
    const outbox: Parameters<typeof server.receive>[0][] = [];
    const checkpoint = decodeClientCheckpoint(After, old.client);
    assert.deepEqual(decodeClientCheckpoint(After, json(checkpoint)), checkpoint, "saved again, it has every collection");
    assert.equal(decodeClientCheckpoint(After, checkpoint), checkpoint, "and is not checked twice");
    const writer = createClient(After, { clientId: checkpoint.clientId, checkpoint, onBatch(batch) { outbox.push(batch); } });
    const late = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    for (const doc of [writer, late]) {
      assert.equal(doc.state.title.value, "Untitled");
      assert.equal(doc.state.votes.value, 3);
      assert.deepEqual([doc.state.items.length, doc.state.cards.size, doc.state.likes.size, doc.state.tableCells.length], [0, 0, 0, 0]);
    }
    assert.equal(writer.state.body.toString(), "Draft: Hello world");
    outbox.push(...checkpoint.pendingBatches);
    const history = createUndoManager(writer);
    writer.transact(() => {
      const table = tables.open(writer.state, "t");
      table.addColumn("c");
      table.addRow("r");
      table.setText("r", "c", "cell");
      writer.state.items.insert(0, "one");
      writer.state.votes.add(1);
    });
    late.transact(() => { late.state.title.value = "Named"; late.state.votes.add(1); });
    for (const batch of outbox.splice(0)) { const { commit } = server.receive(batch); writer.receive(commit); late.receive(commit); }
    for (const doc of [writer, late]) {
      assert.equal(doc.state.body.toString(), "Draft: Hello world");
      assert.deepEqual([doc.state.title.value, doc.state.votes.value, [...doc.state.items]], ["Named", 5, ["one"]]);
      assert.deepEqual(tables.read(doc.state, "t").toArray(), [["cell"]]);
    }
    history.undo();
    assert.deepEqual([writer.state.votes.value, tables.read(writer.state, "t").rows.length], [4, 0]);

    const again = createServer(After, { checkpoint: decodeServerCheckpoint(After, json(server.checkpoint())) });
    assert.deepEqual(again.checkpoint(), server.checkpoint());
    assert.throws(() => decodeServerCheckpoint(Before, json(server.checkpoint())), WireDecodeError, "the first schema cannot open it any more");
  });

  it("stays as it is when a version from before is restored, on a client and on the server", async (t) => {
    const old = saved();
    const server = createServer(After, { checkpoint: decodeServerCheckpoint(After, old.server) });
    const change = (state: typeof doc.state) => { state.title.value = "Named"; state.items.insert(0, "one"); state.body.insert(0, "New "); };
    const doc = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    doc.transact(() => { change(doc.state); });
    restoreSnapshot(doc, old.version);
    const read = ({ state }: typeof doc) => [state.body.toString(), state.title.value, [...state.items]];
    assert.deepEqual(read(doc), ["Hello world", "Named", ["one"]]);

    server.write(change);
    const handler = createSyncHandler(After, server);
    t.after(() => handler.close());
    await handler.restore(old.version);
    assert.deepEqual(read(createClient(After, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} })), ["Hello world", "Named", ["one"]]);

    // Decoding it does not make up a title that a restore would then write.
    assert.throws(() => decodeSnapshot(After, old.version), fails("/data/tables"));
    const { title: _title, ...untitled } = server.snapshot().data;
    assert.throws(() => decodeSnapshot(After, { serverSeq: 1, data: untitled }), fails("/data/title"));
  });

  it("may be every collection of the document", () => {
    const All = defineDocument({ title: value("Untitled") }, { added: ["title"] });
    const doc = createClient(All, { clientId: "a", onBatch() {} });
    doc.state.title.value = "Named";
    restoreSnapshot(doc, { serverSeq: 0, data: {} });
    assert.equal(doc.state.title.value, "Named");
  });

  it("opens from a server store, and is saved with its changes", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "articollab-added-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const first = await openFileServerStore(directory);
    await first.compact(saved().server);
    await first.close();
    // The second time, the log changes a collection that the checkpoint before it lacks.
    for (const [index, name] of ["one", "two", "three"].entries()) {
      const persisted = await openServer(After, await openFileServerStore(directory), { compactEvery: 100 });
      const handler = createSyncHandler(After, persisted.server, { persist: persisted });
      assert.equal(Object.keys(persisted.server.snapshot().data.cards).length, index);
      persisted.server.write(({ cards }) => { cards.set(name, { name }); });
      await handler.notify();
      await persisted.close();
    }
  });

  it("is refused when an edit in the same data changes it", () => {
    const old = saved();
    // A redirecting policy: what was sent names a Map that the commit does not.
    const server = createServer(After, {
      checkpoint: decodeServerCheckpoint(After, old.server),
      resolve: ({ batch }) => batch.operations.filter((operation) => operation.path !== "likes"),
    });
    const doc = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { doc.receive(server.receive(batch).commit); } });
    doc.state.cards.set("a", { name: "A" });
    assert.throws(() => decodeServerCheckpoint(After, without(server.checkpoint(), "cards")), fails("/clients/1/replay/batch/operations/0/path"));
    server.closeClient(doc.clientId);
    assert.throws(() => decodeServerCheckpoint(After, without(server.checkpoint(), "cards")), fails("/history/2/commit/operations/0/path"));

    const other = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    other.state.likes.add("a", 1);
    assert.throws(() => decodeServerCheckpoint(After, without(server.checkpoint(), "likes")), fails("/clients/1/replay/batch/operations/0/path"));

    const offline = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    offline.state.items.insert(0, "one");
    assert.throws(() => decodeClientCheckpoint(After, without(offline.checkpoint(), "items")), fails("/pendingBatches/0/operations/0/path"));
    const { items: _items, ...lastBunchSeqs } = offline.checkpoint().lastBunchSeqs;
    assert.throws(() => decodeClientCheckpoint(After, { ...offline.checkpoint(), lastBunchSeqs }), fails("/lastBunchSeqs/items"));
  });

  it("must be named, and exist", () => {
    const old = saved();
    const Some = defineDocument(definition, { added: ["tables", "tableCells", "title", "items", "votes", "likes"] });
    for (const [decode, input] of [[decodeServerCheckpoint, old.server], [decodeClientCheckpoint, old.client]] as const) {
      assert.throws(() => decode(Some, input), fails("/snapshot/data/cards"));
      assert.throws(() => decode(defineDocument(definition), input), WireDecodeError);
    }
    const doc = createClient(Some, { clientId: "a", onBatch() {} });
    doc.state.title.value = "Named";
    const before = doc.checkpoint();
    assert.throws(() => { restoreSnapshot(doc, old.version); }, fails("/data/cards"));
    assert.deepEqual(doc.checkpoint(), before);
    // Data of another document is not taken for an old one.
    assert.throws(() => { restoreSnapshot(doc, { serverSeq: 2, data: {} }); }, fails("/data/body"));
    assert.throws(() => defineDocument({ body }, { added: ["title"] }), { name: "TypeError", message: /"title"/ });
  });

  it("stops a page that still runs the older code once it changes, with its edits kept", async () => {
    const server = createServer(After);
    let online = true;
    const page = await connectSync(Before, {
      pollInterval: 0, push: false,
      transport: {
        // Before the deploy, the server's document had only the body.
        async register() { return { clientId: server.openClient(), snapshot: { serverSeq: 0, data: { body: json(server.snapshot().data.body) } } }; },
        async submit(batch) { if (!online) throw new Error("offline"); server.receive(decodeClientBatch(After, json(batch))); },
        async reject() {}, async commitsSince(watermark) { return json(server.commitsSince(watermark)); },
      },
    });
    server.write((state) => { state.body.insert(0, "Hello"); });
    await page.sync();
    assert.equal(page.doc.state.body.toString(), "Hello", "it goes on while only what it knows changes");
    server.write((state) => { state.title.value = "Named"; });
    online = false;
    page.doc.state.body.insert(5, "!");
    await page.sync().catch(() => {});
    online = true;
    await page.sync().catch(() => {});
    assert.equal(page.status, "failed");
    assert.equal(page.doc.checkpoint().pendingBatches.length, 1);
    page.close();
  });

  it("stops a page whose server still runs the older schema", async () => {
    const server = createServer(Before);
    await assert.rejects(connectSync(After, {
      pollInterval: 0,
      transport: {
        async register() { return { clientId: server.openClient(), snapshot: json(server.snapshot()) }; },
        async submit() {}, async reject() {}, async commitsSince() { return []; },
      },
    }), fails("/data/tables"));
  });
});
