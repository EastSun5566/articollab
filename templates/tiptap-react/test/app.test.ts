import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket as NodeWebSocket } from "ws";
import { connectSync, createWebSocketTransport, SYNC_PROTOCOL } from "@articollab/sync";
import { Note } from "../src/schema.ts";
import { start } from "../server/server.ts";

/** The session cookie a browser gets when it loads the page. */
async function session(url: string, existingCookie?: string): Promise<string> {
  const response = await fetch(url + "/", existingCookie === undefined ? undefined : { headers: { cookie: existingCookie } });
  await response.text();
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  assert.ok(cookie.startsWith("session="), "the page sets a session cookie");
  return cookie;
}

/** Waits until `condition` holds, while the writers sync over the network. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A writer on a document of `url`'s server, as the browser connects with its cookie, but without a store. */
async function writer(url: string, documentId: string, cookie?: string) {
  const sent = cookie ?? await session(url);
  class WithCookie extends NodeWebSocket { constructor(target: string) { super(target, { headers: { cookie: sent } }); } }
  return connectSync(Note, {
    transport: createWebSocketTransport({ url: `${url.replace("http", "ws")}/sync/${documentId}/socket`, WebSocket: WithCookie }),
  });
}

function restoreEnv(t: TestContext, ...names: string[]): void {
  for (const name of names) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

async function refusesStartup(data: string, expected: RegExp): Promise<void> {
  await assert.rejects(async () => {
    const started = await start({ port: 0, data });
    await started.close();
  }, expected);
}

test("refuses weak session signing keys at startup", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  restoreEnv(t, "SESSION_SECRET", "SESSION_COOKIE_SECURE");
  delete process.env.SESSION_COOKIE_SECURE;
  for (const weak of ["", "short", "界".repeat(10)]) {
    process.env.SESSION_SECRET = weak;
    await refusesStartup(data, /SESSION_SECRET must be at least 32 bytes/);
  }
  delete process.env.SESSION_SECRET;
  await writeFile(join(data, ".session-secret"), "");
  await refusesStartup(data, /Session key file must contain at least 32 decoded bytes/);
});

test("concurrent startup publishes one complete key and both servers recognize its cookies", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  restoreEnv(t, "SESSION_SECRET", "SESSION_COOKIE_SECURE");
  delete process.env.SESSION_SECRET;
  process.env.SESSION_COOKIE_SECURE = "true";

  const file = join(data, ".session-secret");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const originalWrite = fs.writeFile;
  let firstWrite = true;
  const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
    if (!firstWrite) return originalWrite(...args);
    firstWrite = false;
    const [path, bytes] = args;
    assert.ok(typeof path === "string" && typeof bytes === "string");
    const handle = await fs.open(path, "wx", 0o600);
    try {
      entered.resolve();
      await release.promise;
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  });
  syncBuiltinESMExports();

  const open = async () => {
    const server = await start({ port: 0, data });
    t.after(() => server.close());
    return server;
  };
  const first = open();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("The first write did not wait"))]);
    await assert.rejects(stat(file), { code: "ENOENT" });
    const second = await open();
    const winner = await readFile(file, "utf8");
    assert.equal(Buffer.from(winner, "base64url").byteLength, 32);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0);

    release.resolve();
    const late = await first;
    assert.equal(await readFile(file, "utf8"), winner);
    assert.deepEqual(await readdir(data), [".session-secret"]);
    const fromFirst = await session(late.url), fromSecond = await session(second.url);
    assert.equal(await session(second.url, fromFirst), fromFirst);
    assert.equal(await session(late.url, fromSecond), fromSecond);
  } finally {
    release.resolve();
    await first.catch(() => {});
    write.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const phase of ["write", "publish"] as const) {
  test(`removes the temporary session key after a ${phase} failure and can start again`, async (t) => {
    const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
    t.after(() => rm(data, { recursive: true, force: true }));
    restoreEnv(t, "SESSION_SECRET", "SESSION_COOKIE_SECURE");
    delete process.env.SESSION_SECRET;
    delete process.env.SESSION_COOKIE_SECURE;
    const failure = Object.assign(new Error(`Session key ${phase} failed`), { code: phase === "write" ? "EIO" : "ENOTSUP" });
    const originalWrite = fs.writeFile;
    const fault = phase === "write"
      ? t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
        await originalWrite(args[0], "partial", args[2]);
        throw failure;
      })
      : t.mock.method(fs, "link", async () => { throw failure; });
    syncBuiltinESMExports();
    try {
      await assert.rejects(start({ port: 0, data }), (error) => error === failure);
      assert.deepEqual(await readdir(data), []);
    } finally {
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    const server = await start({ port: 0, data });
    t.after(() => server.close());
    assert.deepEqual(await readdir(data), [".session-secret"]);
    await session(server.url);
  });
}

test("adds Secure with HTTPS deployment configured and preserves existing session IDs", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  restoreEnv(t, "SESSION_SECRET", "SESSION_COOKIE_SECURE");
  delete process.env.SESSION_COOKIE_SECURE;
  process.env.SESSION_SECRET = "界".repeat(11);
  let server = await start({ port: 0, data });
  t.after(() => server.close());

  // The client cannot enable Secure by setting a forwarded header.
  const local = await fetch(server.url, { headers: { "X-Forwarded-Proto": "https" } });
  await local.text();
  const [localCookie] = local.headers.getSetCookie();
  assert.ok(typeof localCookie === "string" && localCookie.startsWith("session="));
  assert.doesNotMatch(localCookie, /; Secure(?:;|$)/);
  const [sessionCookie] = localCookie.split(";");
  assert.ok(sessionCookie);
  await server.close();

  process.env.SESSION_COOKIE_SECURE = "yes";
  await refusesStartup(data, /SESSION_COOKIE_SECURE must be true or false/);
  process.env.SESSION_COOKIE_SECURE = "true";
  server = await start({ port: 0, data });

  const secure = await fetch(server.url, { headers: { cookie: sessionCookie } });
  await secure.text();
  assert.deepEqual(secure.headers.getSetCookie(), [localCookie + "; Secure"]);
  const fresh = await fetch(server.url);
  await fresh.text();
  assert.match(fresh.headers.getSetCookie().join(""), /^session=.*; Secure$/);
});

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

test("refuses writers without a session, and requests that use another session's writer", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "articollab-starter-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  let server = await start({ port: 0, data });
  t.after(() => server.close());

  // No cookie: the socket is closed as forbidden.
  const anonymous = new NodeWebSocket(`${server.url.replace("http", "ws")}/sync/notes/socket?articollab-protocol=${SYNC_PROTOCOL}`);
  const code = await new Promise<number>((resolve) => { anonymous.once("close", resolve); });
  assert.equal(code, 1008);

  // A page load with a valid cookie gets no new one.
  const mine = await session(server.url);
  const again = await fetch(server.url + "/", { headers: { cookie: mine } });
  await again.text();
  assert.deepEqual(again.headers.getSetCookie(), []);

  const a = await writer(server.url, "notes", mine);
  a.doc.state.body.insert(0, "mine");
  await a.sync();
  const clientId = a.doc.clientId;
  a.close();

  // Another browser naming A's writer session is refused.
  const presence = (cookie: string) => fetch(`${server.url}/sync/notes/presence?articollab-protocol=${SYNC_PROTOCOL}`, {
    method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify({ clientId, state: { selection: null } }),
  });
  const forged = await presence(await session(server.url));
  assert.equal(forged.status, 403);
  await forged.text();

  // Names starting with "." are the server's own files.
  const hidden = await fetch(`${server.url}/sync/.writers.json/clients?articollab-protocol=${SYNC_PROTOCOL}`, { method: "POST", headers: { "Content-Type": "application/json", cookie: mine }, body: "{}" });
  assert.equal(hidden.status, 403);
  await hidden.text();

  // After a restart, the same browser keeps its session and its writer.
  await server.close();
  server = await start({ port: 0, data });
  const restored = await writer(server.url, "notes", mine);
  assert.equal(restored.doc.state.body.toString(), "mine");
  const owner = await presence(mine);
  assert.equal(owner.status, 204, "the session that opened the writer still owns it");
  await owner.text();
  restored.close();
});
