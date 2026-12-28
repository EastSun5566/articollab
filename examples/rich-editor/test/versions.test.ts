import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { createClient, createServer } from "@articollab/core";
import { readDocumentId } from "../../shared/writer-store.js";
import { keepSafeLinks, Note, tables } from "../schema.js";
import { startRichEditorServer } from "../server.ts";

async function fixture(t: TestContext) {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const documentId = await readDocumentId(host.url);
  function writer() {
    const doc = createClient(Note, {
      clientId: server.openClient(), snapshot: server.snapshot(),
      onBatch(batch) { doc.receive(server.receive(batch).commit); },
    });
    return doc;
  }
  const post = (path: string, body: object) => fetch(host.url + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId, ...body }),
  });
  return { url: host.url, server, writer, post };
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null);
  return { ...value };
}

async function json(response: Response, status: number): Promise<Record<string, unknown>> {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  return record(await response.json());
}

it("saves, lists, previews and restores a version as one new commit", async (t) => {
  const f = await fixture(t);
  const a = f.writer();
  a.state.body.insert(0, "Plan\nShip on Friday");
  a.state.body.formatBlocks(0, 0, "heading", 1);
  a.state.body.insertEmbed(19, "image", { src: "https://example.com/a.png" });
  const saved = await json(await f.post("/versions", { name: "  First draft " }), 201);
  const version = record(saved.version);
  assert.deepEqual(Object.keys(version).toSorted(), ["name", "number", "savedAt", "serverSeq"], "no snapshot in the reply");
  assert.equal(version.number, 1);
  assert.equal(version.name, "First draft");
  assert.equal(version.serverSeq, f.server.snapshot().serverSeq);
  assert.ok(typeof version.savedAt === "string" && !Number.isNaN(Date.parse(version.savedAt)));
  const expected = JSON.stringify([a.state.body.toDelta(), a.state.body.blocks()]);

  a.state.body.delete(5, 4);
  a.state.body.insert(5, "Launch");
  a.state.body.formatBlocks(0, 0, "heading", null);
  a.state.body.format(5, 6, "bold", true);
  const b = f.writer(); // Opened after the edits, so it sees the restore arrive.
  const list = await json(await fetch(f.url + "/versions"), 200);
  assert.ok(Array.isArray(list.versions) && list.versions.length === 1);
  const preview = await json(await fetch(f.url + "/versions/1"), 200);
  assert.equal(preview.text, "Plan\nShip on Friday[image]");

  const before = f.server.snapshot().serverSeq;
  const restored = await json(await f.post("/versions/1/restore", {}), 200);
  assert.equal(restored.serverSeq, before + 1);
  assert.equal(f.server.snapshot().serverSeq, before + 1, "one commit");
  for (const commit of f.server.commitsSince(before) ?? []) b.receive(commit);
  assert.equal(JSON.stringify([b.state.body.toDelta(), b.state.body.blocks()]), expected);
  const again = await json(await f.post("/versions/1/restore", {}), 200);
  assert.equal(again.serverSeq, null, "nothing differs");
});

it("previews and restores tables", async (t) => {
  const f = await fixture(t);
  const a = f.writer();
  a.transact(() => {
    a.state.body.insert(0, "Prices\n");
    a.state.body.insertEmbed(7, "table", { id: "t" });
    const table = tables.open(a.state, "t");
    for (const column of ["item", "price"]) table.addColumn(column);
    for (const [row, item, price] of [["r1", "Tea", "3"], ["r2", "Rice", "5"]] as const) {
      table.addRow(row);
      table.setText(row, "item", item);
      table.setText(row, "price", price);
    }
  });
  await json(await f.post("/versions", { name: "Prices" }), 201);
  a.transact(() => {
    const table = tables.open(a.state, "t");
    table.setText("r1", "price", "4");
    table.deleteRow("r2");
  });
  assert.equal((await json(await fetch(f.url + "/versions/1"), 200)).text, "Prices\nTea | 3\nRice | 5");
  await json(await f.post("/versions/1/restore", {}), 200);
  const b = f.writer();
  assert.deepEqual(tables.read(b.state, "t").toArray(), [["Tea", "3"], ["Rice", "5"]]);
});

it("refuses bad names, unknown versions and a stale document", async (t) => {
  const f = await fixture(t);
  assert.equal((await json(await f.post("/versions", { name: "" }), 400)).error, "Enter a single-line name of at most 80 characters.");
  assert.equal((await f.post("/versions", { name: "a\nb" })).status, 400);
  assert.equal((await f.post("/versions", { name: "x".repeat(81) })).status, 400);
  assert.equal((await fetch(f.url + "/versions/1")).status, 404);
  assert.equal((await f.post("/versions/1/restore", {})).status, 404);
  await json(await f.post("/versions", { name: "One" }), 201);
  const stale = await fetch(f.url + "/versions/1/restore", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId: "old" }),
  });
  assert.equal((await json(stale, 409)).error, "The host has started a new document.");
  assert.equal((await fetch(f.url + "/versions/1/restore")).status, 405);
  assert.equal((await fetch(f.url + "/versions", { method: "POST", body: "{}" })).status, 400);
});
