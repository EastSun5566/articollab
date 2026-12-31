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
const After = defineDocument({
  body, ...tables.collections, title: value("Untitled"), items: list<string>(), votes: counter(3), likes: counterMap(),
  cards: map<{ readonly name: string }>(),
});
const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const fails = (path: string) => (error: unknown) => error instanceof WireDecodeError && error.path === path;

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

describe("a collection added to a saved document", () => {
  it("starts as in a new document, on the server and for a writer with an unsent draft", () => {
    const old = saved();
    const server = createServer(After, { checkpoint: decodeServerCheckpoint(After, old.server) });
    const outbox: Parameters<typeof server.receive>[0][] = [];
    const checkpoint = decodeClientCheckpoint(After, old.client);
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

    // Saved again, it has every collection.
    const again = createServer(After, { checkpoint: decodeServerCheckpoint(After, json(server.checkpoint())) });
    assert.deepEqual(again.snapshot(), server.snapshot());
    assert.throws(() => decodeServerCheckpoint(Before, json(server.checkpoint())), WireDecodeError, "the first schema cannot open it any more");
  });

  it("stays as it is when an older version is restored", () => {
    const old = saved();
    const server = createServer(After, { checkpoint: decodeServerCheckpoint(After, old.server) });
    const doc = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    doc.transact(() => { doc.state.title.value = "Named"; doc.state.items.insert(0, "one"); doc.state.body.insert(0, "New "); });
    restoreSnapshot(doc, old.version);
    assert.deepEqual([doc.state.body.toString(), doc.state.title.value, [...doc.state.items]], ["Hello world", "Named", ["one"]]);
    // The version itself reads as a document without them.
    const preview = createClient(After, { clientId: "preview", snapshot: decodeSnapshot(After, old.version), onBatch() {} });
    assert.deepEqual([preview.state.body.toString(), preview.state.title.value], ["Hello world", "Untitled"]);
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

  it("is not guessed when the data is incomplete or of another document", () => {
    const old = saved();
    const server = createServer(After, { checkpoint: decodeServerCheckpoint(After, old.server) });
    const doc = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { doc.receive(server.receive(batch).commit); } });
    doc.state.cards.set("a", { name: "A" });
    /** Without one collection in the snapshot. */
    const without = (checkpoint: { readonly snapshot: { readonly data: object } }, path: string): unknown => ({
      ...checkpoint, snapshot: { ...checkpoint.snapshot, data: Object.fromEntries(Object.entries(checkpoint.snapshot.data).filter(([key]) => key !== path)) },
    });
    assert.throws(() => decodeServerCheckpoint(After, without(server.checkpoint(), "cards")), fails("/history/2/commit/operations/0/path"));
    const offline = createClient(After, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    offline.state.items.insert(0, "one");
    assert.throws(() => decodeClientCheckpoint(After, without(offline.checkpoint(), "items")), fails("/pendingBatches/0/operations/0/path"));
    const { items: _items, ...lastBunchSeqs } = offline.checkpoint().lastBunchSeqs;
    assert.throws(() => decodeClientCheckpoint(After, { ...offline.checkpoint(), lastBunchSeqs }), fails("/lastBunchSeqs/items"));
    assert.throws(() => decodeSnapshot(After, { serverSeq: 2, data: {} }), fails("/data/body"));
    assert.throws(() => decodeSnapshot(After, { serverSeq: 2, data: { body: { idList: [], value: "" }, notes: {} } }), fails("/data/notes"));
  });

  it("stops a page that still runs the older code once the new collection changes, with its edits kept", async () => {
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
    }), /has no "tables": deploy the server's schema first/);
  });
});
