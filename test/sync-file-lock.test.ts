import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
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

  it("puts back a lock another store took over while this one was about to take it", async (t) => {
    const dir = await directory(t);
    const path = join(dir, "lock");
    await plant(path, { host: "elsewhere", pid: 1, token: "x" }, 1000);
    // B finds the lock abandoned, but moves it aside only after A has taken it over.
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const late = { ...fs, async rename(from: string, to: string) { await gate; await fs.rename(from, to); } } as typeof fs; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The module, with one function delayed.
    const b = acquireFileLock(path, fast, late);
    await tick(50);
    const a = await acquireFileLock(path, { heartbeat: 60_000, stale: 200 });
    const taken = await fs.readFile(path, "utf8");
    go();
    await assert.rejects(b, CheckpointLockedError);
    assert.equal(await fs.readFile(path, "utf8"), taken, "A's lock file is back in place");
    await a.check();
    assert.deepEqual(await fs.readdir(dir), ["lock"], "nothing left aside");
    await a.release();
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
