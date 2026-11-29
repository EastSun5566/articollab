import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { Note } from "../src/schema.ts";
import { start } from "../server/server.ts";

/** Waits until `condition` holds, while the writers sync over the network. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A writer on a document of `url`'s server, as the browser connects but without a store. */
function writer(url: string, documentId: string) {
  return connectSync(Note, { transport: createWebSocketTransport({ url: `${url.replace("http", "ws")}/sync/${documentId}/socket` }) });
}

test("two writers converge, the server drops unsafe links, and a restart keeps the note", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  let server = await start({ port: 0, data });
  t.after(() => server.close());

  const a = await writer(server.url, "notes"), b = await writer(server.url, "notes");
  a.doc.state.body.insert(0, "Hello world");
  b.doc.state.body.insert(0, "Hi. ");
  await until(() => a.doc.state.body.toString() === b.doc.state.body.toString() && a.doc.state.body.length === 15, "both to converge");

  // The server keeps an http link and drops a javascript: one.
  a.doc.state.body.format(4, 5, "link", "https://example.com");
  b.doc.state.body.format(10, 5, "link", "javascript:alert(1)");
  await until(() => JSON.stringify(a.doc.state.body.toDelta()) === JSON.stringify(b.doc.state.body.toDelta()) &&
    b.doc.state.body.attributesAt(10).link === undefined, "the unsafe link to go");
  assert.deepEqual(a.doc.state.body.attributesAt(4), { link: "https://example.com" });
  a.close(); b.close();

  // Another document is separate.
  const other = await writer(server.url, "other");
  assert.equal(other.doc.state.body.toString(), "");
  other.close();

  // The note is saved on disk: a new server starts from it.
  await server.close();
  server = await start({ port: 0, data });
  const c = await writer(server.url, "notes");
  assert.equal(c.doc.state.body.toString(), "Hi. Hello world");
  c.close();
});

test("the server answers a malformed path and refuses other WebSocket upgrades", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const server = await start({ port: 0, data });
  t.after(() => server.close());
  assert.equal((await fetch(`${server.url}/%E0`)).status, 400);
  const socket = new WebSocket(`${server.url.replace("http", "ws")}/elsewhere`);
  await new Promise<void>((resolve) => { socket.addEventListener("error", () => { resolve(); }); });
});
