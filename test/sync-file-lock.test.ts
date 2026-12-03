import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { describe, it, type TestContext } from "node:test";

import { CheckpointLockedError } from "@articollab/sync";
import { openFileServerStore, openFileStore, type FileStoreFileSystem } from "@articollab/sync/node";
import { acquireFileLock } from "../packages/sync/dist/file-lock.js";

async function directory(t: TestContext): Promise<string> {
  const path = await fs.mkdtemp(join(tmpdir(), "articollab-lock-"));
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  return path;
}

/** Another Node.js process that opens a server store in `path` and keeps it open until killed. */
async function holdInAnotherProcess(t: TestContext, path: string) {
  const code = `
    import { openFileServerStore } from "@articollab/sync/node";
    await openFileServerStore(${JSON.stringify(path)});
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { child.kill("SIGKILL"); });
  const [chunk] = await once(child.stdout, "data") as [Buffer]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A data event's chunk.
  assert.equal(chunk.toString().trim(), "ready");
  return child;
}

/** Writes a lock file as another holder would, refreshed `age` milliseconds ago. */
async function plant(path: string, holder: unknown, age = 0) {
  await fs.writeFile(path, typeof holder === "string" ? holder : JSON.stringify(holder));
  const then = new Date(Date.now() - age);
  await fs.utimes(path, then, then);
}

const fast = { heartbeat: 20, stale: 200 };
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("file store locks across processes", () => {
  it("refuses a directory another process holds, and takes it over as soon as that process dies", async (t) => {
    const path = join(await directory(t), "board");
    const child = await holdInAnotherProcess(t, path);
    const refused = await openFileServerStore(path).then(() => assert.fail("opened twice"), (error: unknown) => error);
    assert.ok(refused instanceof CheckpointLockedError);
    assert.match(refused.message, new RegExp(`process ${String(child.pid)} on `));
    assert.match(refused.message, /30 seconds/);
    child.kill("SIGKILL");
    await once(child, "exit");
    const store = await openFileServerStore(path);
    await store.close();
    assert.deepEqual(await fs.readdir(path), [], "close removes the lock file");
  });

  it("writes and refreshes a lock file with this machine, pid and a token, and removes it on close", async (t) => {
    const path = join(await directory(t), "lock");
    const lock = await acquireFileLock(path, fast);
    const holder = JSON.parse(await fs.readFile(path, "utf8")) as { host: string; pid: number; token: string }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The lock's content.
    assert.equal(holder.host, hostname());
    assert.equal(holder.pid, process.pid);
    assert.equal(typeof holder.token, "string");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(path, old, old);
    await tick(80);
    assert.ok(Date.now() - (await fs.stat(path)).mtimeMs < 1000, "refreshed");
    await lock.check();
    await lock.release();
    await assert.rejects(fs.stat(path), { code: "ENOENT" });
  });

  it("takes over a lock refreshed too long ago, or left by this process's pid in an earlier life", async (t) => {
    const dir = await directory(t);
    const cases: [string, unknown, number][] = [
      ["another machine, long ago", { host: "elsewhere", pid: 1, token: "x" }, 1000],
      ["this pid, a token it does not hold", { host: hostname(), pid: process.pid, token: "earlier" }, 0],
      ["unreadable, long ago", "{\"host", 1000],
    ];
    for (const [name, holder, age] of cases) {
      const path = join(dir, name);
      await plant(path, holder, age);
      const lock = await acquireFileLock(path, fast);
      await lock.release();
      assert.deepEqual((await fs.readdir(dir)).filter((file) => file.includes("stale")), [], name);
    }
  });

  it("refuses a lock refreshed recently by another machine or a running process, or not yet written", async (t) => {
    const dir = await directory(t);
    const cases: [string, unknown][] = [
      ["another machine", { host: "elsewhere", pid: 1, token: "x" }],
      ["a running process", { host: hostname(), pid: process.ppid, token: "x" }],
      ["not yet written", ""],
    ];
    for (const [name, holder] of cases) {
      const path = join(dir, name);
      await plant(path, holder);
      await assert.rejects(acquireFileLock(path, fast), CheckpointLockedError, name);
      assert.equal(await fs.readFile(path, "utf8"), typeof holder === "string" ? holder : JSON.stringify(holder), "left as it was");
    }
  });

  it("lets only one of several stores take over the same abandoned lock", async (t) => {
    const path = join(await directory(t), "lock");
    await plant(path, { host: "elsewhere", pid: 1, token: "x" }, 1000);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => acquireFileLock(path, fast)));
    const won = results.filter((result) => result.status === "fulfilled");
    for (const result of results) if (result.status === "rejected") assert.ok(result.reason instanceof CheckpointLockedError);
    for (const result of won) await result.value.release();
    assert.equal(won.length, 1);
  });

  it("keeps the prior or new token readable throughout a takeover and refuses competing opens", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    await plant(path, { host: "elsewhere", pid: 1, token: "old" }, 1000);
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
    const acquired = acquireFileLock(path, { ...fast, heartbeat: 60_000 }, paused);
    try {
      await ready.promise;
      assert.equal(await fs.readFile(path, "utf8"), prior, "the old token stays until replacement");
      await assert.rejects(acquireFileLock(path, fast), CheckpointLockedError);
      publish.resolve();
      await published.promise;
      const current = await fs.readFile(path, "utf8");
      assert.notEqual(current, prior);
      await assert.rejects(acquireFileLock(path, fast), CheckpointLockedError);
      finish.resolve();
      const winner = await acquired;
      await winner.check();
      assert.equal(await fs.readFile(path, "utf8"), current);
      assert.deepEqual(await fs.readdir(dir), ["lock"]);
    } finally {
      publish.resolve();
      finish.resolve();
      await (await acquired).release();
    }
    const reopened = await acquireFileLock(path, fast);
    await reopened.release();
  });

  it("starts the lease when the lock is published even if the staged file aged out", async (t) => {
    const path = join(await directory(t), "lock");
    const timings = { heartbeat: 60_000, stale: 30_000 };
    const delayed = { ...fs, async rename(...args: Parameters<typeof fs.rename>) {
      // The staging and rename may take longer than the lease.
      await fs.utimes(args[0], 1, 1);
      await fs.rename(...args);
    } };
    const holder = await acquireFileLock(path, timings, delayed);
    try {
      const contender = await acquireFileLock(path, timings).then((lock) => ({ lock }), (error: unknown) => ({ error }));
      if ("lock" in contender) await contender.lock.release();
      assert.ok("error" in contender && contender.error instanceof CheckpointLockedError);
      await holder.check();
    } finally { await holder.release(); }
  });

  it("removes the new lock if setting its initial timestamp fails", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    const failed = new Error("initial timestamp failed");
    const broken = { ...fs, utimes() { return Promise.reject(failed); } };
    await assert.rejects(acquireFileLock(path, fast, broken), (error) => error === failed);
    assert.deepEqual(await fs.readdir(dir), []);
    const recovered = await acquireFileLock(path, fast);
    await recovered.release();
  });

  it("keeps the staged lock separate from the prior store's checkpoint cleanup", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    const previous = await openFileServerStore(dir);
    await previous.compact({ checkpoint: 1 });
    await fs.utimes(path, 1, 1);
    const staged = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
    const paused = { ...fs, async rename(...args: Parameters<typeof fs.rename>) {
      staged.resolve();
      await publish.promise;
      await fs.rename(...args);
    } };
    const acquired = acquireFileLock(path, { ...fast, heartbeat: 60_000 }, paused);
    const result = acquired.then(async (lock) => {
      try { await lock.check(); }
      finally { await lock.release(); }
    });
    try {
      await staged.promise;
      assert.deepEqual(await previous.load(), { checkpoint: { checkpoint: 1 }, entries: [] });
      publish.resolve();
      await result;
    } finally {
      publish.resolve();
      try { await result; }
      finally { await previous.close(); }
    }
  });

  it("keeps the live holder renewed while an opener is stalled under the guard", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    const path = join(await directory(t), "lock");
    let pulse = Promise.withResolvers<void>();
    const observed = { ...fs,
      async open(...args: Parameters<typeof fs.open>) {
        const file = await fs.open(...args);
        if (args[1] === "r+") {
          const close = file.close.bind(file);
          t.mock.method(file, "close", async () => { await close(); pulse.resolve(); });
        }
        return file;
      },
    };
    t.mock.method(observed, "mkdir", async (target: Parameters<typeof fs.mkdir>[0]) => {
      try { await fs.mkdir(target); }
      catch (error) {
        // Before the fix, a skipped heartbeat signals here instead of closing a file.
        pulse.resolve();
        throw error;
      }
    });
    const holder = await acquireFileLock(path, fast, observed);
    const now = new Date();
    await fs.utimes(path, now, now);
    const reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const paused = { ...fs };
    t.mock.method(paused, "stat", async (target: Parameters<typeof fs.stat>[0]) => {
      reading.resolve();
      await resume.promise;
      return fs.stat(target);
    });
    const opening = acquireFileLock(path, fast, paused).then((lock) => ({ lock }), (error: unknown) => ({ error }));
    try {
      await reading.promise;
      for (let i = 0; i <= fast.stale / fast.heartbeat; i++) {
        pulse = Promise.withResolvers<void>();
        t.mock.timers.tick(fast.heartbeat);
        await pulse.promise;
        await settle();
      }
      resume.resolve();
      const result = await opening;
      assert.ok("error" in result && result.error instanceof CheckpointLockedError);
      await holder.check();
    } finally {
      resume.resolve();
      const result = await opening;
      if ("lock" in result) await result.lock.release();
      await holder.release();
    }
  });

  it("keeps a prior lock that renewed while its replacement was being prepared", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    await plant(path, { host: "elsewhere", pid: 1, token: "old" }, 1000);
    const prior = await fs.readFile(path, "utf8");
    const staging = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const paused = { ...fs, async open(...args: Parameters<typeof fs.open>) {
      if (args[1] === "wx") {
        staging.resolve();
        await resume.promise;
      }
      return fs.open(...args);
    } };
    const opening = acquireFileLock(path, fast, paused).then((lock) => ({ lock }), (error: unknown) => ({ error }));
    try {
      await staging.promise;
      const now = new Date();
      await fs.utimes(path, now, now);
      resume.resolve();
      const result = await opening;
      assert.ok("error" in result && result.error instanceof CheckpointLockedError);
      assert.equal(await fs.readFile(path, "utf8"), prior);
      assert.deepEqual(await fs.readdir(dir), ["lock"]);
    } finally {
      resume.resolve();
      const result = await opening;
      if ("lock" in result) await result.lock.release();
    }
  });

  it("waits for an in-flight refresh before removing the lock", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const dir = await directory(t), path = join(dir, "lock");
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const paused = { ...fs, async open(...args: Parameters<typeof fs.open>) {
      const file = await fs.open(...args);
      if (args[1] === "r+") {
        const renew = file.utimes.bind(file);
        t.mock.method(file, "utimes", async (...times: Parameters<typeof file.utimes>) => {
          entered.resolve();
          await resume.promise;
          await renew(...times);
        });
      }
      return file;
    } };
    const lock = await acquireFileLock(path, fast, paused);
    t.mock.timers.tick(fast.heartbeat);
    await entered.promise;
    const closing = lock.release();
    try {
      assert.equal(lock.release(), closing);
      await lock.check();
      await assert.rejects(acquireFileLock(path, fast), CheckpointLockedError);
      await fs.utimes(path, 1, 1);
      const next = await acquireFileLock(path, { ...fast, heartbeat: 60_000 });
      try {
        // A late heartbeat from the first holder must leave the replacement's timestamp alone.
        const marked = new Date(Date.now() - 60_000);
        await fs.utimes(path, marked, marked);
        const stamp = (await fs.stat(path)).mtimeMs;
        resume.resolve();
        await closing;
        assert.equal((await fs.stat(path)).mtimeMs, stamp);
        await next.check();
      } finally { await next.release(); }
    } finally {
      resume.resolve();
      await closing;
    }
    assert.deepEqual(await fs.readdir(dir), []);
    const reopened = await acquireFileLock(path, fast);
    await reopened.release();
  });

  it("leaves an abandoned guard in place and bounds the wait on close", async (t) => {
    const dir = await directory(t), path = join(dir, "lock"), guard = `${path}.guard`;
    const lock = await acquireFileLock(path, fast);
    const holder = await fs.readFile(path, "utf8");
    await fs.mkdir(guard);
    await fs.utimes(guard, 1, 1);
    await assert.rejects(acquireFileLock(path, fast), CheckpointLockedError);
    let now = 0;
    t.mock.method(performance, "now", () => { now += fast.heartbeat; return now; });
    await assert.rejects(lock.release(), CheckpointLockedError);
    assert.equal(await fs.readFile(path, "utf8"), holder);
    assert.ok((await fs.stat(guard)).isDirectory());
    // All writers have stopped. Remove the empty guard and let ordinary takeover handle the lock.
    await fs.rmdir(guard);
    const recovered = await acquireFileLock(path, fast);
    await recovered.check();
    await recovered.release();
    assert.deepEqual(await fs.readdir(dir), []);
  });

  it("preserves the prior lock and original error if publishing the replacement fails", async (t) => {
    const dir = await directory(t), path = join(dir, "lock");
    await plant(path, { host: "elsewhere", pid: 1, token: "old" }, 1000);
    const prior = await fs.readFile(path, "utf8");
    const failed = new Error("rename failed");
    const broken = { ...fs, rename() { return Promise.reject(failed); } };
    await assert.rejects(acquireFileLock(path, fast, broken), (error) => error === failed);
    assert.equal(await fs.readFile(path, "utf8"), prior);
    assert.deepEqual(await fs.readdir(dir), ["lock"]);
    const recovered = await acquireFileLock(path, fast);
    await recovered.release();
  });

  it("leaves the new holder's lock when the old holder closes before noticing the takeover", async (t) => {
    const path = join(await directory(t), "lock");
    const timings = { ...fast, heartbeat: 60_000 };
    const first = await acquireFileLock(path, timings);
    await fs.utimes(path, 1, 1);
    const next = await acquireFileLock(path, timings);
    try {
      await first.release();
      await next.check();
    } finally {
      await first.release();
      await next.release();
    }
  });

  it("stops a store whose lock another process took over, and leaves that process's lock alone", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "lock");
    const lock = await acquireFileLock(path, fast);
    await plant(path, { host: "elsewhere", pid: 1, token: "theirs" });
    await tick(80);
    await assert.rejects(lock.check(), CheckpointLockedError);
    await lock.release();
    assert.match(await fs.readFile(path, "utf8"), /theirs/);
  });

  it("refuses the next operation at once after another process takes the lock over", async (t) => {
    const dir = await directory(t);
    const server = await openFileServerStore(join(dir, "board"));
    await server.compact({ checkpoint: 1 });
    const file = join(dir, "writer.json");
    const client = await openFileStore(file);
    await client.save({ seq: 1 });
    // As a process that found these locks abandoned would, without waiting for a refresh.
    await plant(join(dir, "board", "lock"), { host: "elsewhere", pid: 1, token: "theirs" });
    await plant(`${file}.lock`, { host: "elsewhere", pid: 1, token: "theirs" });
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
