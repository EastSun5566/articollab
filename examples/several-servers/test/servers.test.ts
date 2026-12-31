import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, request, type IncomingMessage } from "node:http";
import { describe, it, type TestContext } from "node:test";
import { connectSync, createHttpTransport } from "@articollab/sync";
import { Notes } from "../schema.js";
import { startSeveralServers } from "../server.ts";

async function until(condition: () => boolean | Promise<boolean>, what: string) {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function setup(t: TestContext) {
  const servers = await startSeveralServers({ leaseTtl: 2000 });
  t.after(() => servers.close());
  const writer = async () => {
    const sync = await connectSync(Notes, { transport: createHttpTransport({ url: new URL("/sync/notes/", servers.url) }), pollInterval: 100 });
    t.after(() => { sync.close(); });
    return sync;
  };
  return { servers, a: await writer(), b: await writer() };
}

void describe("several servers", () => {
  void it("closes the upload connection when an upstream answers early", { timeout: 10_000 }, async (t) => {
    const servers = await startSeveralServers();
    t.after(() => servers.close());
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    const reply = Promise.withResolvers<IncomingMessage>();
    const upload = request(new URL("/sync/notes/batches?articollab-protocol=4", servers.url), {
      agent, method: "POST", headers: { "Content-Type": "text/plain", "Content-Length": "4" },
    }, reply.resolve);
    upload.on("error", reply.reject);
    t.after(() => { upload.destroy(); });
    // The upstream can refuse the content type before the rest of the upload arrives.
    upload.write("a");
    const refused = await reply.promise;
    refused.resume();
    await once(refused, "end");
    assert.equal(refused.statusCode, 415);
    assert.equal(refused.headers.connection, "close");

    const next = await new Promise<IncomingMessage>((resolve, reject) => {
      request(new URL("/status", servers.url), { agent }, resolve).once("error", reject).end();
    });
    next.resume();
    await once(next, "end");
    assert.equal(next.statusCode, 200);
    assert.equal(next.headers.connection, "keep-alive");
  });

  void it("serves one document from two hosts behind a front that knows nothing about documents", async (t) => {
    const { servers, a, b } = await setup(t);
    for (const note of ["one", "two", "three"]) { a.doc.state.notes.push(note); b.doc.state.notes.push(note.toUpperCase()); }
    await until(() => a.doc.state.notes.length === 6 && b.doc.state.notes.length === 6, "both writers to see six notes");
    assert.deepEqual(a.doc.state.notes.toArray(), b.doc.state.notes.toArray());
    const holder = await servers.holder();
    assert.ok(holder === "A" || holder === "B");
    // Only the holder opened it; the front sent requests to both, so the other forwarded.
    assert.deepEqual(servers.hosts.map((host) => host.host.documents.length).toSorted((x, y) => x - y), [0, 1]);
    assert.ok(servers.hosts.every((host) => host.requests > 0));
  });

  void it("lets the other host take the document over when its holder stops, and both writers carry on", async (t) => {
    const { servers, a, b } = await setup(t);
    a.doc.state.notes.push("before");
    await until(() => b.doc.state.notes.length === 1, "B to see the first note");
    const holder = (await servers.holder())!;
    const stopping = await fetch(new URL(`/hosts/${holder}/stop`, servers.url), { method: "POST" });
    assert.equal(stopping.status, 204);
    b.doc.state.notes.push("after");
    await until(() => a.doc.state.notes.length === 2, "A to see the note made after the stop");
    assert.deepEqual(a.doc.state.notes.toArray(), b.doc.state.notes.toArray());
    await until(async () => (await servers.holder()) !== null && (await servers.holder()) !== holder, "the other host to hold it");
    const status: unknown = await (await fetch(new URL("/status", servers.url))).json();
    assert.ok(typeof status === "object" && status !== null && "holder" in status);
    assert.notEqual(status.holder, holder);
  });
});
