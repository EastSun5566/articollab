import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { hostname } from "node:os";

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

/** Creates the lock file with `content`, taking it over from an abandoned holder. */
async function take(path: string, content: string, timings: FileLockTimings, files: typeof fs): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const file = await files.open(path, "wx");
      try { await file.writeFile(content, "utf8"); }
      finally { await file.close(); }
      return;
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
    let text: string, modified: number;
    try {
      [text, modified] = await Promise.all([files.readFile(path, "utf8"), files.stat(path).then((stats) => stats.mtimeMs)]);
    } catch (error) {
      if (code(error) === "ENOENT") continue; // Released meanwhile: try again.
      throw error;
    }
    const holder = parse(text);
    if (attempt >= 3 || !abandoned(holder, modified, timings)) {
      const who = holder === undefined ? "another process" : `process ${String(holder.pid)} on ${holder.host}`;
      throw new CheckpointLockedError(`Store is in use by ${who}: ${path}. ` +
        `It is taken over once that process stops on this machine, or ${String(timings.stale / 1000)} seconds after its last refresh.`);
    }
    // Move the abandoned file aside first, so two processes taking it over cannot both succeed.
    const aside = `${path}.${randomUUID()}.stale`;
    try { await files.rename(path, aside); }
    catch (error) {
      if (code(error) === "ENOENT") continue;
      throw error;
    }
    const moved = await files.readFile(aside, "utf8").catch(() => undefined);
    if (moved !== text) {
      // Another process took it over first, and this one moved its new file: put it back.
      await files.link(aside, path).catch(() => {});
      await files.rm(aside, { force: true });
      continue;
    }
    await files.rm(aside, { force: true });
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
  const token = randomUUID();
  const content = JSON.stringify({ host: hostname(), pid: process.pid, token });
  // Known before the file exists, so another store in this process never takes it for an earlier process's.
  held.add(token);
  try { await take(path, content, timings, files); }
  catch (error) { held.delete(token); throw error; }
  let lost = false;
  const refresh = async () => {
    try {
      if (parse(await fs.readFile(path, "utf8"))?.token !== token) { lost = true; clearInterval(timer); return; }
      const now = new Date();
      await fs.utimes(path, now, now);
    } catch (error) {
      if (code(error) === "ENOENT") { lost = true; clearInterval(timer); }
    }
  };
  const timer = setInterval(() => { void refresh(); }, timings.heartbeat);
  timer.unref();
  let released: Promise<void> | undefined;
  return {
    async check() {
      if (!lost) {
        const text = await fs.readFile(path, "utf8").catch((error: unknown) => {
          if (code(error) === "ENOENT") return undefined;
          throw error;
        });
        if (text === undefined || parse(text)?.token !== token) { lost = true; clearInterval(timer); }
      }
      if (lost) throw new CheckpointLockedError(`Store lock was taken over by another process: ${path}`);
    },
    release() {
      released ??= (async () => {
        clearInterval(timer);
        held.delete(token);
        if (lost) return;
        const text = await fs.readFile(path, "utf8").catch(() => undefined);
        if (text !== undefined && parse(text)?.token === token) await fs.rm(path, { force: true });
      })();
      return released;
    },
  };
}
