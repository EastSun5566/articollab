import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import { CheckpointLockedError, type LockManagerLike } from "@articollab/sync";
import { openFileServerStore, openFileStore, type FileStoreFileSystem } from "@articollab/sync/node";
import { acquireFileLock } from "../packages/sync/dist/file-lock.js";

async function directory(t: TestContext): Promise<string> {
  const path = await fs.mkdtemp(join(tmpdir(), "articollab-lock-"));
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  return path;
}

/** Another Node.js process that stays alive with the store open until killed. */
async function holdInAnotherProcess(t: TestContext, path: string, seed = false) {
  const code = `
    import { openFileServerStore } from "@articollab/sync/node";
    const store = await openFileServerStore(${JSON.stringify(path)});
    if (${String(seed)}) {
      await store.compact({ serverSeq: 0 });
      await store.append([{ serverSeq: 1 }]);
    }
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await once(child, "exit");
  });
  const [event, detail] = await Promise.race([
    once(child.stdout, "data").then(([chunk]: unknown[]) => ["data", chunk]),
    once(child, "exit").then(([status, signal]: unknown[]) => ["exit", { status, signal }]),
  ]);
  assert.equal(event, "data", JSON.stringify(detail));
  assert.ok(Buffer.isBuffer(detail));
  assert.equal(detail.toString().trim(), "ready");
  return child;
}

async function deadHolder(t: TestContext, path: string, seed = false) {
  const child = await holdInAnotherProcess(t, path, seed);
  child.kill("SIGKILL");
  await once(child, "exit");
  return join(path, "lock");
}

const crashTakeover = { skip: !["linux", "darwin"].includes(process.platform) && "No kernel process scope on this OS" };

/** Bypass the in-process Web Lock, as another process on the same filesystem would. */
const independentLocks: LockManagerLike = {
  request: (name, _options, callback) => callback({ name }),
};

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("file store locks across processes", () => {
  it("refuses an old lock owned by a live process", async (t) => {
    const path = join(await directory(t), "board");
    const child = await holdInAnotherProcess(t, path);
    const lock = join(path, "lock");
    const prior = await fs.readFile(lock, "utf8");
    await fs.utimes(lock, 1, 1);
    const refused = await openFileServerStore(path).then(() => assert.fail("opened twice"), (error: unknown) => error);
    assert.ok(refused instanceof CheckpointLockedError);
    assert.match(refused.message, new RegExp(`process ${String(child.pid)} on `));
    assert.equal(await fs.readFile(lock, "utf8"), prior);
  });

  it("takes over a lock after a process in the same scope exits", crashTakeover, async (t) => {
    const path = join(await directory(t), "board");
    await deadHolder(t, path, true);
    const store = await openFileServerStore(path);
    try {
      await store.append([{ serverSeq: 2 }]);
      assert.deepEqual(await store.load(), { checkpoint: { serverSeq: 0 }, entries: [{ serverSeq: 1 }, { serverSeq: 2 }] });
    } finally { await store.close(); }
    assert.deepEqual((await fs.readdir(path)).sort(), ["checkpoint-1.json", "log-1.jsonl"]);
  });

  it("records ownership and releases it once on close", async (t) => {
    const path = join(await directory(t), "lock");
    const lock = await acquireFileLock(path);
    const holder: unknown = JSON.parse(await fs.readFile(path, "utf8"));
    assert.ok(typeof holder === "object" && holder !== null && "host" in holder && "pid" in holder && "token" in holder);
    assert.equal(holder.host, hostname());
    assert.equal(holder.pid, process.pid);
    assert.equal(typeof holder.token, "string");
    await lock.check();
    const closing = lock.release();
    assert.equal(lock.release(), closing);
    await closing;
    await assert.rejects(fs.stat(path), { code: "ENOENT" });
  });

  it("keeps old locks whose owners cannot be identified or proved dead", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    const first = await acquireFileLock(path);
    const own: unknown = JSON.parse(await fs.readFile(path, "utf8"));
    assert.ok(typeof own === "object" && own !== null);
    await first.release();
    const cases: [string, string][] = [
      ["same PID with a different token", JSON.stringify({ ...own, token: "different" })],
      ["legacy metadata", JSON.stringify({ host: hostname(), pid: 0x7fffffff, token: "old" })],
      ["different process scope", JSON.stringify({ ...own, pid: 0x7fffffff, processScope: "different" })],
      ["invalid PID", JSON.stringify({ ...own, pid: 0x180000001 })],
      ["unreadable", "{\"host"],
      ["empty", ""],
    ];
    for (const [reason, content] of cases) {
      await fs.writeFile(path, content);
      await fs.utimes(path, 1, 1);
      await assert.rejects(acquireFileLock(path), CheckpointLockedError, reason);
      assert.equal(await fs.readFile(path, "utf8"), content, reason);
    }
  });

  it("lets only one store take over an abandoned lock", crashTakeover, async (t) => {
    const path = await deadHolder(t, await directory(t));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => acquireFileLock(path)));
    const won = results.filter((result) => result.status === "fulfilled");
    for (const result of won) await result.value.release();
    for (const result of results) if (result.status === "rejected") assert.ok(result.reason instanceof CheckpointLockedError);
    assert.equal(won.length, 1);
  });

  it("keeps the prior or new token readable throughout a takeover", crashTakeover, async (t) => {
    const dir = await directory(t), path = await deadHolder(t, dir);
    const prior = await fs.readFile(path, "utf8");
    const ready = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const paused = { ...fs, async rename(...args: Parameters<typeof fs.rename>) {
      ready.resolve();
      await publish.promise;
      await fs.rename(...args);
      published.resolve();
      await finish.promise;
    } };
    const acquired = acquireFileLock(path, paused);
    try {
      await Promise.race([ready.promise, acquired]);
      assert.equal(await fs.readFile(path, "utf8"), prior);
      assert.ok((await fs.readdir(dir)).some((file) => file.endsWith(".lock-update")));
      await assert.rejects(acquireFileLock(path), CheckpointLockedError);
      publish.resolve();
      await Promise.race([published.promise, acquired]);
      const current = await fs.readFile(path, "utf8");
      assert.notEqual(current, prior);
      await assert.rejects(acquireFileLock(path), CheckpointLockedError);
      finish.resolve();
      await (await acquired).check();
      assert.equal(await fs.readFile(path, "utf8"), current);
      assert.deepEqual(await fs.readdir(dir), ["lock"]);
    } finally {
      publish.resolve();
      finish.resolve();
      await (await acquired).release();
    }
  });

  it("leaves an interrupted guard in place and bounds the wait on close", async (t) => {
    const dir = await directory(t), path = join(dir, "lock"), guard = `${path}.guard`;
    const lock = await acquireFileLock(path);
    const holder = await fs.readFile(path, "utf8");
    await fs.mkdir(guard);
    await fs.utimes(guard, 1, 1);
    await assert.rejects(acquireFileLock(path), CheckpointLockedError);
    let now = 0;
    t.mock.method(performance, "now", () => { now += 10_000; return now; });
    await assert.rejects(lock.release(), CheckpointLockedError);
    assert.equal(await fs.readFile(path, "utf8"), holder);
    assert.ok((await fs.stat(guard)).isDirectory());
    await fs.rmdir(guard);
    await assert.rejects(acquireFileLock(path), CheckpointLockedError, "the owner is still alive");
  });

  it("preserves the prior lock and original error if replacement fails", crashTakeover, async (t) => {
    const dir = await directory(t), path = await deadHolder(t, dir);
    const prior = await fs.readFile(path, "utf8");
    const failed = new Error("rename failed");
    const broken = { ...fs, rename() { return Promise.reject(failed); } };
    await assert.rejects(acquireFileLock(path, broken), (error) => error === failed);
    assert.equal(await fs.readFile(path, "utf8"), prior);
    assert.deepEqual(await fs.readdir(dir), ["lock"]);
    const recovered = await acquireFileLock(path);
    await recovered.release();
  });

  it("leaves a replaced lock alone even if the old owner closes before checking", async (t) => {
    const path = join(await directory(t), "lock");
    const first = await acquireFileLock(path);
    const replacement = JSON.stringify({ host: "elsewhere", pid: 1, token: "theirs" });
    await fs.writeFile(path, replacement);
    await first.release();
    assert.equal(await fs.readFile(path, "utf8"), replacement);
  });

  for (const operation of ["append", "compact"] as const) {
    it(`keeps the lock while ${operation} is in flight, even with an old timestamp`, async (t) => {
      const path = await directory(t);
      const first = await openFileServerStore(path);
      t.after(() => first.close());
      await first.compact({ serverSeq: 0 });
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      const open = fs.open;
      const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        const file = await open(...args);
        if (typeof args[0] !== "string") return file;
        const wait = async () => { entered.resolve(); await resume.promise; };
        if (operation === "append" && args[0] === join(path, "log-1.jsonl")) {
          const append = file.appendFile.bind(file);
          t.mock.method(file, "appendFile", async (...params: Parameters<typeof append>) => { await wait(); await append(...params); });
        }
        if (operation === "compact" && args[0].startsWith(join(path, ".checkpoint-2.json."))) {
          const sync = file.sync.bind(file);
          t.mock.method(file, "sync", async () => { await wait(); await sync(); });
        }
        return file;
      });
      syncBuiltinESMExports();
      const write = operation === "append" ? first.append([{ serverSeq: 1 }]) : first.compact({ serverSeq: 1 });
      try {
        await Promise.race([entered.promise, write.then(() => assert.fail("write did not pause"))]);
        const lock = join(path, "lock");
        const before = await fs.readFile(lock, "utf8");
        await fs.utimes(lock, 1, 1);
        await assert.rejects(openFileServerStore(path, { locks: independentLocks }), CheckpointLockedError);
        assert.equal(await fs.readFile(lock, "utf8"), before);
      } finally {
        resume.resolve();
        mock.mock.restore();
        syncBuiltinESMExports();
        try { await write; }
        finally { await first.close(); }
      }
      const next = await openFileServerStore(path, { locks: independentLocks });
      try {
        await next.append([{ serverSeq: 2 }]);
        assert.deepEqual(await next.load(), operation === "append"
          ? { checkpoint: { serverSeq: 0 }, entries: [{ serverSeq: 1 }, { serverSeq: 2 }] }
          : { checkpoint: { serverSeq: 1 }, entries: [{ serverSeq: 2 }] });
      } finally { await next.close(); }
    });
  }

  it("refuses the next operation at once after another process takes the lock over", async (t) => {
    const dir = await directory(t);
    const server = await openFileServerStore(join(dir, "board"));
    await server.compact({ checkpoint: 1 });
    const file = join(dir, "writer.json");
    const client = await openFileStore(file);
    await client.save({ seq: 1 });
    const replacement = JSON.stringify({ host: "elsewhere", pid: 1, token: "theirs" });
    await fs.writeFile(join(dir, "board", "lock"), replacement);
    await fs.writeFile(file + ".lock", replacement);
    await assert.rejects(server.append([{ entry: 1 }]), CheckpointLockedError);
    await assert.rejects(client.save({ seq: 2 }), CheckpointLockedError);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { seq: 1 }, "nothing written after the takeover");
    await server.close();
    client.close();
    assert.match(await fs.readFile(`${file}.lock`, "utf8"), /theirs/, "the new holder's lock stays");
  });

  it("opens a checkpoint file in a directory that does not exist yet", async (t) => {
    const path = join(await directory(t), "new", "writer.json");
    const store = await openFileStore(path);
    assert.equal(await store.load(), undefined);
    await store.save({ seq: 1 });
    assert.deepEqual(await store.load(), { seq: 1 });
    store.close();
  });

  it("locks a checkpoint file next to it, and takes no lock file with a file system of its own", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "writer.json");
    const store = await openFileStore(path);
    assert.deepEqual(await fs.readdir(dir), ["writer.json.lock"]);
    store.close();
    // Closing finishes in the background.
    const deadline = Date.now() + 3000;
    while ((await fs.readdir(dir)).length > 0) { assert.ok(Date.now() < deadline, "the lock file is removed"); await tick(); }
    const own: FileStoreFileSystem = {
      readFile: (file, encoding) => fs.readFile(file, encoding),
      open: (file, flags) => fs.open(file, flags),
      rm: (file, options) => fs.rm(file, options),
      rename: (from, to) => fs.rename(from, to),
    };
    const custom = await openFileStore(path, { fs: own });
    assert.deepEqual(await fs.readdir(dir), []);
    custom.close();
  });
});
