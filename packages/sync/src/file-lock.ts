import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { CheckpointLockedError } from "./store.ts";

const GUARD_RELEASE_TIMEOUT = 10_000;
let macBootSession: Promise<string | undefined> | undefined;

/** A lock file this process holds. */
export interface FileLock {
  /**
   * Reads the lock file and rejects with `CheckpointLockedError` if this store's token is missing.
   */
  check(): Promise<void>;
  /** Removes the lock file if it still belongs to this store. */
  release(): Promise<void>;
}

interface Holder {
  readonly host: string;
  readonly pid: number;
  readonly token: string;
  readonly processScope: string | undefined;
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function parse(text: string): Holder | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const { host, pid, token, processScope } = value as Record<string, unknown>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Checked field by field.
    if (typeof host !== "string" || typeof token !== "string" ||
      typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
    return { host, pid, token, processScope: typeof processScope === "string" ? processScope : undefined };
  } catch { return undefined; }
}

function bootId(text: string): string | undefined {
  const value = text.trim().toLowerCase();
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value) ? value : undefined;
}

/** The scope in which a PID has meaning. Missing kernel metadata disables crash takeover. */
async function localProcessScope(): Promise<string | undefined> {
  if (process.platform === "linux") {
    try {
      const [boot, namespace] = await Promise.all([
        fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        fs.stat("/proc/self/ns/pid", { bigint: true }),
      ]);
      const id = bootId(boot);
      if (id !== undefined) return `linux:${id}:${namespace.dev}:${namespace.ino}`;
    } catch { return undefined; }
  }
  if (process.platform === "darwin") {
    macBootSession ??= promisify(execFile)("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 1000 })
      .then(({ stdout }) => bootId(stdout), () => undefined);
    const id = await macBootSession;
    if (id !== undefined) return `darwin:${id}`;
  }
  return undefined;
}

/** A timeout cannot rule out an in-flight write by a paused owner. */
function abandoned(holder: Holder | undefined, processScope: string | undefined): boolean {
  if (holder === undefined || processScope === undefined || holder.processScope !== processScope) return false;
  try { process.kill(holder.pid, 0); return false; }
  catch (error) { return code(error) === "ESRCH"; }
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
async function take(path: string, owner: Holder, files: typeof fs): Promise<void> {
  const text = await readLock(path, files);
  if (text !== undefined) {
    const holder = parse(text);
    if (!abandoned(holder, owner.processScope)) {
      const who = holder === undefined ? "another process" : `process ${String(holder.pid)} on ${holder.host}`;
      throw new CheckpointLockedError(`Store is in use by ${who}: ${path}. ` +
        "Close the existing store or verify that all writers have stopped before recovering the lock.");
    }
  }
  // Use a separate suffix from checkpoint temporary files.
  const temporary = `${path}.${randomUUID()}.lock-update`;
  const file = await files.open(temporary, "wx");
  try {
    try { await file.writeFile(JSON.stringify(owner), "utf8"); }
    catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
    await file.close();
    await files.rename(temporary, path);
  } catch (error) {
    await files.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Takes the lock file at `path` on a local filesystem. A contender may replace the file only after
 * confirming that its owner exited in the same OS process scope. `files` is for tests.
 * @internal Shared by the file stores.
 */
export async function acquireFileLock(path: string, files: typeof fs = fs): Promise<FileLock> {
  const token = randomUUID(), guard = `${path}.guard`;
  const owner: Holder = { host: hostname(), pid: process.pid, token, processScope: await localProcessScope() };
  if (!await tryGuard(guard, files)) throw busyGuard(guard);
  await guarded(guard, files, () => take(path, owner, files));

  let lost = false;
  const ownsLock = async () => {
    const text = await readLock(path, files);
    return text !== undefined && parse(text)?.token === token;
  };
  let released: Promise<void> | undefined;
  return {
    async check() {
      if (!lost && !await ownsLock()) lost = true;
      if (lost) throw new CheckpointLockedError(`Store lock was taken over by another process: ${path}`);
    },
    release() {
      released ??= (async () => {
        if (lost) return;
        const deadline = performance.now() + GUARD_RELEASE_TIMEOUT;
        while (!await tryGuard(guard, files)) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw busyGuard(guard);
          await delay(Math.min(remaining, 25));
        }
        await guarded(guard, files, async () => {
          if (await ownsLock()) await files.rm(path, { force: true });
        });
      })();
      return released;
    },
  };
}
