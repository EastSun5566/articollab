import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium, type Locator } from "playwright";
import { createServer, decodeClientCheckpoint } from "@articollab/core";
import { readDocumentId } from "../../../shared/writer-store.js";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

async function inspectCheckpoint(writer: Locator) {
  await writer.getByRole("button", { name: "Inspect checkpoint" }).click();
  const checkpoint = await writer.locator("pre").filter({ hasText: '"pendingBatches"' }).textContent();
  assert.ok(checkpoint);
  return decodeClientCheckpoint(Note, JSON.parse(checkpoint));
}

it("restores a saved offline edit after reload and sends it once when the writer goes online", { timeout: 30_000 }, async (t) => {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(host.url);
  await page.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor();
  const a = page.locator("section").filter({ has: page.getByRole("heading", { name: /^Writer A/ }) });
  const b = page.locator("section").filter({ has: page.getByRole("heading", { name: /^Writer B/ }) });
  const draft = "Offline draft 😀";

  await a.getByRole("checkbox", { name: "Offline" }).check();
  await a.locator('[aria-label="Writer A text"]').click();
  await a.getByRole("button", { name: "B", exact: true }).click();
  await page.keyboard.insertText(draft);
  await a.locator("strong").filter({ hasText: draft }).waitFor();

  // Wait for the IndexedDB transaction to commit before discarding the page.
  const saved = await page.waitForFunction(async (key) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("articollab-rich-editor");
      request.addEventListener("success", () => resolve(request.result), { once: true });
      request.addEventListener("error", () => reject(request.error), { once: true });
    });
    try {
      const json = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction("checkpoints", "readonly").objectStore("checkpoints").get(key);
        request.addEventListener("success", () => resolve(request.result), { once: true });
        request.addEventListener("error", () => reject(request.error), { once: true });
      });
      if (typeof json !== "string") return false;
      const checkpoint: unknown = JSON.parse(json);
      return typeof checkpoint === "object" && checkpoint !== null && "pendingBatches" in checkpoint &&
        Array.isArray(checkpoint.pendingBatches) && checkpoint.pendingBatches.length === 1 && json;
    } finally { db.close(); }
  }, `${await readDocumentId(host.url)}:A`);
  const original = decodeClientCheckpoint(Note, JSON.parse(String(await saved.jsonValue())));
  await saved.dispose();
  assert.equal(original.pendingBatches[0]?.seq, 1);
  assert.deepEqual(server.commitsSince(0), []);

  await page.reload();
  await page.getByRole("heading", { name: "Writer A Offline", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor();
  assert.equal(await a.getByRole("checkbox", { name: "Offline" }).isChecked(), true);
  await a.getByText("Restored 1 unsent edit.", { exact: true }).waitFor();
  await a.locator("strong").filter({ hasText: draft }).waitFor();
  const restored = await inspectCheckpoint(a);
  assert.equal(restored.clientId, original.clientId);
  assert.deepEqual(restored.pendingBatches, original.pendingBatches);
  assert.equal(await b.locator('[aria-label="Writer B text"]').textContent(), "");
  assert.deepEqual(server.commitsSince(0), []);

  await a.getByRole("checkbox", { name: "Offline" }).uncheck();
  await b.locator("strong").filter({ hasText: draft }).waitFor();
  await a.getByText("All edits are saved on the server.", { exact: true }).waitFor();
  assert.deepEqual((await inspectCheckpoint(a)).pendingBatches, []);
  assert.deepEqual(server.commitsSince(0)?.map((commit) => commit.source), [{ clientId: original.clientId, seq: 1 }]);
});

it("keeps a writer locked to its tab while the other writer can open", { timeout: 30_000 }, async (t) => {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const holder = await context.newPage();
  // Hold only A's lock from another tab, on the same origin with no app running.
  await holder.goto(host.url + "/document");
  const documentId = await readDocumentId(host.url);
  await holder.evaluate((name) => new Promise<void>((resolve, reject) => {
    void navigator.locks.request(name, async () => {
      resolve();
      await new Promise<void>(() => {});
    }).catch(reject);
  }), `articollab:articollab-rich-editor:${documentId}:A`);

  const page = await context.newPage();
  const offlineKey = `articollab-rich-editor:offline:${documentId}:B`;
  await page.addInitScript((key) => { sessionStorage.setItem(key, "1"); }, offlineKey);
  await page.goto(host.url);
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByRole("checkbox", { name: "Offline" }).isChecked(), false);
  assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), offlineKey), null);
  const a = page.locator("section").filter({ has: page.getByRole("heading", { name: "Writer A", exact: true }) });
  assert.equal(await a.getByText("Open in another tab.", { exact: true }).isVisible(), true);
  assert.equal(await page.locator('[aria-label="Writer A text"]').count(), 0);
  assert.equal(server.listClients().length, 1);
});

it("reports a checkpoint read failure and releases the writer without replacing its checkpoint", { timeout: 30_000 }, async (t) => {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const first = await context.newPage();
  await first.goto(host.url);
  await first.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor({ timeout: 5000 });
  await first.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor({ timeout: 5000 });
  const clientIds = await first.locator(".identity").allTextContents();
  assert.equal(clientIds.length, 2);
  await first.close();

  const failed = await context.newPage();
  await failed.addInitScript(() => {
    IDBObjectStore.prototype.get = () => { throw new Error("Checkpoint read failed"); };
  });
  await failed.goto(host.url);
  await failed.getByRole("status").filter({ hasText: "Stopped: Checkpoint read failed." }).waitFor({ timeout: 5000 });
  assert.equal(server.listClients().length, 2);

  const recovered = await context.newPage();
  await recovered.goto(host.url);
  await recovered.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor({ timeout: 5000 });
  await recovered.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor({ timeout: 5000 });
  assert.deepEqual(await recovered.locator(".identity").allTextContents(), clientIds);
  assert.equal(server.listClients().length, 2);
});
