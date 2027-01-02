import {
  createServer,
  type CreateServerOptions,
  type DocumentSchema,
  type SchemaShape,
  type ServerCheckpoint,
  type ServerDocument,
  type ServerLogEntry,
} from "@articollab/core";
import { integerOption } from "@articollab/core/adapter";

/**
 * Where a server's changes are kept: its latest checkpoint and the log entries recorded after it.
 * Implementations store parsed JSON and must keep entries in the order they were appended.
 */
export interface ServerStore {
  /** The saved checkpoint and the entries after it, as parsed JSON, or undefined when nothing is saved. */
  load(): Promise<{ readonly checkpoint: unknown; readonly entries: readonly unknown[] } | undefined>;
  /** Appends entries after those already saved; resolves once they are stored. */
  append(entries: readonly unknown[]): Promise<void>;
  /**
   * Replaces the checkpoint with one that includes every appended entry and drops those entries, in
   * one step: a load never sees the new checkpoint with entries it already includes.
   */
  compact(checkpoint: unknown): Promise<void>;
  /**
   * Stops accepting operations, finishes accepted work and releases any resources and locks.
   * Await the result before reopening the store. Repeated calls share the same outcome.
   */
  close(): void | Promise<void>;
}

export interface PersistServerOptions {
  /** Entries appended before the next flush also writes a checkpoint. Default 1000. */
  readonly compactEvery?: number;
  /**
   * Bytes of entries, as UTF-8 JSON, appended before the next flush also writes a checkpoint,
   * whichever of this and `compactEvery` comes first. Default 16 MiB.
   */
  readonly compactBytes?: number;
}

const COMPACT_EVERY = 1000;
const COMPACT_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();

/** The size of an entry as UTF-8 JSON, as a file store writes it. */
function entryBytes(entry: unknown): number {
  return encoder.encode(JSON.stringify(entry)).length;
}

/** Checks the compaction options before anything is written. */
function compactionOptions(
  options: { readonly compactEvery?: number | undefined; readonly compactBytes?: number | undefined },
): { compactEvery: number; compactBytes: number } {
  return {
    compactEvery: integerOption(options.compactEvery ?? COMPACT_EVERY, "compactEvery", 1),
    compactBytes: integerOption(options.compactBytes ?? COMPACT_BYTES, "compactBytes", 1),
  };
}

/** Saves a server's changes to a store as they happen. */
export interface ServerPersistence {
  /**
   * Appends the changes recorded since the last flush, and compacts the store when due. Resolves
   * once they are stored. After a failure every flush rejects with the first error: the server has
   * changes the store lacks, so open it again from the store.
   */
  flush(): Promise<void>;
  /** Stops recording, flushes and waits for the store to close. */
  close(): Promise<void>;
}

/** A server restored from a store, with the persistence that keeps the store up to date. */
export interface PersistedServer<S extends SchemaShape> extends ServerPersistence {
  readonly server: ServerDocument<S>;
}

export interface OpenServerOptions<S extends SchemaShape, U = unknown>
  extends Omit<CreateServerOptions<S, U>, "checkpoint" | "log">, PersistServerOptions {}

/**
 * Records `server`'s changes and writes them to `store` on each `flush()`. Every `compactEvery`
 * entries or `compactBytes` bytes of them, and after `server.clean()`, a flush also replaces the
 * store's checkpoint, so a restore replays few entries. `store`
 * must already hold a checkpoint of this server that its later entries follow; `openServer()`
 * ensures this.
 */
export function persistServer<S extends SchemaShape>(
  server: ServerDocument<S>, store: ServerStore, options: PersistServerOptions = {}
): ServerPersistence {
  return persist(server, store, options, 0, 0);
}

function persist<S extends SchemaShape>(
  server: ServerDocument<S>, store: ServerStore, options: PersistServerOptions, saved: number, savedBytes: number
): ServerPersistence {
  const { compactEvery, compactBytes } = compactionOptions(options);
  let pending: ServerLogEntry<S>[] = [];
  /** Entries in the store after its checkpoint, and their size. */
  let appended = saved;
  let bytes = savedBytes;
  let failed = false;
  let closing: Promise<void> | undefined;
  let failure: unknown;
  const stop = server.on("entry", (entry) => { pending.push(entry); });
  let queue: Promise<unknown> = Promise.resolve();

  async function write(): Promise<void> {
    if (failed) throw failure;
    try {
      // A cleaning makes the checkpoint smaller, and replaying it costs more than an ordinary entry.
      const cleaned = pending.some(({ type }) => type === "clean");
      if (pending.length > 0) {
        const entries = pending;
        pending = [];
        await store.append(entries);
        appended += entries.length;
        for (const entry of entries) bytes += entryBytes(entry);
      }
      // Only while nothing is pending does the checkpoint include exactly the appended entries.
      if ((cleaned || appended >= compactEvery || bytes >= compactBytes) && pending.length === 0) {
        const checkpoint: ServerCheckpoint<S> = server.checkpoint();
        appended = 0;
        bytes = 0;
        await store.compact(checkpoint);
      }
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    }
  }
  function flush(): Promise<void> {
    if (closing !== undefined) return Promise.reject(new Error("Server persistence is closed"));
    const result = queue.then(write);
    queue = result.catch(() => {});
    return result;
  }
  return {
    flush,
    close() {
      if (closing !== undefined) return closing;
      const last = flush();
      stop();
      closing = last.then(
        () => store.close(),
        async (error) => {
          try { await store.close(); } catch { /* Keep the first persistence failure. */ }
          throw error;
        }
      );
      return closing;
    },
  };
}

/**
 * Restores a server from `store`, the latest checkpoint and the entries after it, and keeps the
 * store up to date. An empty store gets the new server's checkpoint first. If restoring fails, it
 * closes the store.
 */
export async function openServer<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>, store: ServerStore, options: OpenServerOptions<S, U> = {}
): Promise<PersistedServer<S>> {
  try {
    return await open(schema, store, options);
  } catch (error) {
    try { await store.close(); } catch { /* Keep the error that tells why it did not open. */ }
    throw error;
  }
}

async function open<S extends SchemaShape, U>(
  schema: DocumentSchema<S, U>, store: ServerStore, options: OpenServerOptions<S, U>
): Promise<PersistedServer<S>> {
  const { compactEvery, compactBytes, ...serverOptions } = options;
  // Check the options before anything is written.
  const compaction = compactionOptions({ compactEvery, compactBytes });
  const saved = await store.load();
  let server: ServerDocument<S>;
  if (saved === undefined) {
    server = createServer(schema, serverOptions);
    await store.compact(server.checkpoint());
  } else {
    if (!Array.isArray(saved.entries)) throw new TypeError("Store entries must be an array");
    // createServer decodes the checkpoint and every entry before using them.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Decoded by createServer.
    const checkpoint = saved.checkpoint as ServerCheckpoint<S>;
    const log = saved.entries as readonly ServerLogEntry<S>[];
    server = createServer(schema, { ...serverOptions, checkpoint, log });
  }
  // Entries already past either limit are compacted at the first flush.
  const savedBytes = (saved?.entries ?? []).reduce((total: number, entry) => total + entryBytes(entry), 0);
  const persistence = persist(server, store, compaction, saved?.entries.length ?? 0, savedBytes);
  return { server, flush: () => persistence.flush(), close: () => persistence.close() };
}
