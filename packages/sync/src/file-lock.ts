import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { CheckpointLockedError } from "./store.ts";

/** How often a holder refreshes its lock file, and how long one may go unrefreshed before others take it. */
export interface FileLockTimings {
  readonly heartbeat: number;
  readonly stale: number;
}

const TIMINGS: FileLockTimings = { heartbeat: 10_000, stale: 30_000 };

/** The tokens of the lock files this process holds, to tell them from those of an earlier process with the same pid. */
const held = new Set<string>();

/** A lock file this process holds. */
export interface FileLock {
  /**
   * Reads the lock file and rejects with `CheckpointLockedError` once another process has taken it
   * over, so no operation starts after a takeover.
   */
  check(): Promise<void>;
  /** Stops refreshing the lock and removes the file, if it is still this one's. */
  release(): Promise<void>;
}

interface Holder {
  readonly host: string;
  readonly pid: number;
  readonly token: string;
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function parse(text: string): Holder | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const { host, pid, token } = value as Record<string, unknown>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Checked field by field.
    return typeof host === "string" && typeof pid === "number" && typeof token === "string" ? { host, pid, token } : undefined;
  } catch { return undefined; }
}

/** Whether a process with this pid runs on this machine. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return code(error) !== "ESRCH"; }
}

/**
 * Whether a lock file's holder is gone: it went unrefreshed for `stale` milliseconds, or it names a
 * process on this machine that no longer runs, or this process's pid with a token it does not hold,
 * as after a container restart gives a new process the same pid.
 */
function abandoned(holder: Holder | undefined, modified: number, timings: FileLockTimings): boolean {
  if (Date.now() - modified > timings.stale) return true;
  if (holder === undefined || holder.host !== hostname()) return false;
  if (holder.pid === process.pid) return !held.has(holder.token);
  return !running(holder.pid);
}

/** The guard is never removed by a contender, even if its owner has stopped. */
async function tryGuard(guard: string, files: typeof fs): Promise<boolean> {
  try { await files.mkdir(guard); }
  catch (error) {
    if (code(error) === "EEXIST") return false;
    throw error;
  }
  return true;
}

/** Runs with an already acquired guard. Keep the original error if cleanup also fails. */
async function guarded(guard: string, files: typeof fs, operation: () => Promise<void>): Promise<void> {
  try { await operation(); }
  catch (error) {
    await files.rmdir(guard).catch(() => {});
    throw error;
  }
  await files.rmdir(guard);
}

function busyGuard(guard: string): CheckpointLockedError {
  return new CheckpointLockedError(`Store lock update is in progress or was interrupted: ${guard}`);
}

function readLock(path: string, files: typeof fs): Promise<string | undefined> {
  return files.readFile(path, "utf8").catch((error: unknown) => {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  });
}

/** Publishes the complete new holder in one rename while the guard is held. */
async function take(path: string, content: string, timings: FileLockTimings, files: typeof fs): Promise<void> {
  const text = await readLock(path, files);
  const assertAbandoned = async () => {
    if (text === undefined) return;
    const holder = parse(text);
    if (!abandoned(holder, (await files.stat(path)).mtimeMs, timings)) {
      const who = holder === undefined ? "another process" : `process ${String(holder.pid)} on ${holder.host}`;
      throw new CheckpointLockedError(`Store is in use by ${who}: ${path}. ` +
        `It is taken over once that process stops on this machine, or ${String(timings.stale / 1000)} seconds after its last refresh.`);
    }
  };
  await assertAbandoned();
  // A previous store can still be cleaning up checkpoint .tmp files during takeover.
  const temporary = `${path}.${randomUUID()}.lock-update`;
  const file = await files.open(temporary, "wx");
  try {
    try { await file.writeFile(content, "utf8"); }
    catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
    await file.close();
    // The holder can renew while we prepare the replacement, even with the guard held.
    await assertAbandoned();
    await files.rename(temporary, path);
  } catch (error) {
    await files.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  // Staging or renaming may take longer than the lease. Stamp the new lock before releasing the guard.
  const now = new Date();
  try { await files.utimes(path, now, now); }
  catch (error) {
    await files.rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Takes the lock file at `path`, so no other process, here or on another machine sharing the disk,
 * opens the same store. The file holds this machine's name, the pid and a random token. The holder
 * refreshes its time every `heartbeat` milliseconds; another process takes it over once it is
 * abandoned. Throws `CheckpointLockedError` while another process holds it. `files` is for tests.
 * @internal Shared by the file stores.
 */
export async function acquireFileLock(path: string, timings: FileLockTimings = TIMINGS, files: typeof fs = fs): Promise<FileLock> {
  const token = randomUUID(), guard = `${path}.guard`;
  const content = JSON.stringify({ host: hostname(), pid: process.pid, token });
  // Known before the file exists, so another store in this process never takes it for an earlier process's.
  held.add(token);
  try {
    if (!await tryGuard(guard, files)) throw busyGuard(guard);
    await guarded(guard, files, () => take(path, content, timings, files));
  } catch (error) {
    held.delete(token);
    throw error;
  }

  let lost = false;
  const ownsLock = async () => {
    const text = await readLock(path, files);
    return text !== undefined && parse(text)?.token === token;
  };
  const lose = () => { lost = true; clearInterval(timer); };
  const refresh = async () => {
    try {
      // Renew the file whose token we read. A concurrent rename can publish a new holder
      // but cannot redirect this handle to that holder's file.
      const file = await files.open(path, "r+");
      try {
        if (parse(await file.readFile("utf8"))?.token !== token) { lose(); return; }
        const now = new Date();
        await file.utimes(now, now);
      } finally {
        await file.close();
      }
    } catch (error) {
      // A disappearing directory also ends refreshes. Other I/O errors can be transient.
      if (code(error) === "ENOENT") lose();
    }
  };
  let refreshing: Promise<void> | undefined;
  const timer = setInterval(() => {
    refreshing ??= refresh().finally(() => { refreshing = undefined; });
  }, timings.heartbeat);
  timer.unref();
  let released: Promise<void> | undefined;
  return {
    async check() {
      if (!lost && !await ownsLock()) lose();
      if (lost) throw new CheckpointLockedError(`Store lock was taken over by another process: ${path}`);
    },
    release() {
      released ??= (async () => {
        clearInterval(timer);
        try {
          await refreshing;
          if (lost) return;
          const deadline = performance.now() + timings.heartbeat;
          while (!await tryGuard(guard, files)) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw busyGuard(guard);
            await delay(Math.min(remaining, 25));
          }
          await guarded(guard, files, async () => {
            if (await ownsLock()) await files.rm(path, { force: true });
          });
        } finally { held.delete(token); }
      })();
      return released;
    },
  };
}
