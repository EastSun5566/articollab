import { integerOption } from "@articollab/core/adapter";

import type { ServerStore } from "./server-store.ts";
import { CheckpointLockedError } from "./store.ts";

export { CheckpointLockedError } from "./store.ts";
export type { ServerStore } from "./server-store.ts";

/** The part of a Postgres connection the store uses; node-postgres `Client` and PGlite both fit. */
export interface PostgresClient {
  query(text: string, values?: unknown[]): Promise<{ readonly rows: readonly unknown[] }>;
}

export interface PostgresServerStoreOptions {
  /**
   * One dedicated connection, held by this store: its advisory lock and transactions belong to the
   * connection's session. Pass `client` or `pool`, not both.
   */
  readonly client?: PostgresClient;
  /**
   * Any connections, such as a node-postgres `Pool`: the store holds a lease instead of a lock, and
   * runs every write as one statement that first checks it still holds the lease.
   */
  readonly pool?: PostgresClient;
  /** The document's key; one server per document. */
  readonly document: string;
  /** Prefix of the tables, `<table>_checkpoints`, `<table>_entries` and, with `pool`, `<table>_leases`. Default `"articollab"`. */
  readonly table?: string;
  /** With `pool`: milliseconds a lease lasts unless renewed. The store renews it every third of this. Default 30000. */
  readonly leaseTtl?: number;
  /**
   * With `pool`: where other hosts can reach this one, such as `http://10.0.0.5:3000`, kept with the
   * lease. A store that cannot open the document because this one holds it reports it as `holder`.
   */
  readonly address?: string;
}

const TABLE = /^[a-z_][a-z0-9_]{0,47}$/;

/**
 * Documents open on each connection or pool, or the release of one closing. Advisory locks do not
 * exclude their own session, and a lease is released only once the store finishes closing.
 */
const opened = new WeakMap<object, Map<string, true | Promise<void>>>();

/**
 * The advisory lock key of a document: the first 64 bits of a SHA-256 of the table prefix and the
 * document, as Postgres's two signed 32-bit halves, so distinct documents practically never share one.
 */
async function lockKey(table: string, document: string): Promise<[number, number]> {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`articollab\0${table}\0${document}`)));
  return [digest.getInt32(0), digest.getInt32(4)];
}

function column(rows: readonly unknown[], index: number, name: string): unknown {
  const row = rows[index];
  if (typeof row !== "object" || row === null || !(name in row)) throw new Error(`Postgres returned no ${name} column`);
  const value: unknown = Reflect.get(row, name);
  return value;
}

function textColumn(rows: readonly unknown[], index: number, name: string): string {
  const value = column(rows, index, name);
  if (typeof value !== "string") throw new Error(`Postgres returned a non-text ${name} column`);
  return value;
}

/** How a store keeps other stores of its document out, and how it writes. */
interface Guard {
  /** Appends entries from `start`; resolves once they are stored. */
  append(start: number, entries: readonly unknown[]): Promise<void>;
  /** Replaces the checkpoint and deletes the entries, in one step. */
  compact(checkpoint: unknown): Promise<void>;
  /** Gives up the lock or lease. */
  release(): Promise<void>;
}

/**
 * Opens one document's server log in Postgres: its checkpoint in `<table>_checkpoints` and the
 * entries after it in `<table>_entries`, created when missing. Values are `json`, kept exactly as
 * written. An append is one insert; a compaction replaces the checkpoint and deletes the entries
 * in one step.
 *
 * Only one store of a document may be open, on any connection to the database; a second one throws
 * `CheckpointLockedError`. Await `close()` before opening the store again elsewhere.
 *
 * With `client`, an advisory lock on that connection, held until `close()`, keeps others out. The
 * caller owns the connection and should discard it if unlocking fails.
 *
 * With `pool`, the store holds a lease in `<table>_leases` and renews it while open. Every write
 * checks the lease in the same statement, so once another store takes over an expired lease, this
 * one's writes throw `CheckpointLockedError` instead of landing. `close()` releases the lease.
 */
export async function openPostgresServerStore(options: PostgresServerStoreOptions): Promise<ServerStore> {
  const { client, pool, document, table = "articollab" } = options;
  if (client !== undefined && pool !== undefined) throw new TypeError("Pass client or pool, not both");
  const connection = client ?? pool;
  if (typeof connection !== "object" || connection === null || typeof connection.query !== "function") {
    throw new TypeError(`${pool === undefined ? "client" : "pool"} must have a query() method`);
  }
  if (typeof document !== "string" || document.length === 0) throw new TypeError("document must be a nonempty string");
  if (typeof table !== "string" || !TABLE.test(table)) {
    throw new TypeError("table must be lowercase letters, digits and underscores, starting with a letter or underscore");
  }
  const leaseTtl = pool === undefined ? 0 : integerOption(options.leaseTtl ?? 30_000, "leaseTtl", 1);
  if (pool === undefined && options.leaseTtl !== undefined) throw new TypeError("leaseTtl needs a pool");
  const { address } = options;
  if (address !== undefined) {
    if (pool === undefined) throw new TypeError("address needs a pool");
    if (typeof address !== "string" || address.length === 0) throw new TypeError("address must be a nonempty string");
  }
  const checkpoints = `${table}_checkpoints`, entries = `${table}_entries`;
  const documents = opened.get(connection) ?? new Map<string, true | Promise<void>>();
  opened.set(connection, documents);
  const name = `${table}\0${document}`;
  // Reopening right after close() waits for its release instead of failing.
  const previous = documents.get(name);
  if (previous === true) throw new CheckpointLockedError(`Server store is in use elsewhere: ${table} ${document}`);
  await previous;
  if (documents.has(name)) throw new CheckpointLockedError(`Server store is in use elsewhere: ${table} ${document}`);
  documents.set(name, true);
  let guard: Guard;
  try {
    const leaseTable = pool === undefined ? "" :
      `CREATE TABLE IF NOT EXISTS ${table}_leases (document text PRIMARY KEY, epoch bigint NOT NULL,
        owner text, expires_at timestamptz NOT NULL);
      -- ALTER TABLE locks out every lease query, even when the column is there, so only when it is not.
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = '${table}_leases'::regclass
          AND attname = 'address' AND NOT attisdropped) THEN
        ALTER TABLE ${table}_leases ADD COLUMN address text;
      END IF;`;
    // Bootstrap once per transaction on one connection, even when query() uses a pool.
    // The bigint lock key space is separate from the document guard's two integers.
    await connection.query(`
      DO $articollab$
      BEGIN
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('articollab:store-schema:${table}', 0));
        CREATE TABLE IF NOT EXISTS ${checkpoints} (document text PRIMARY KEY, checkpoint json NOT NULL);
        CREATE TABLE IF NOT EXISTS ${entries} (document text NOT NULL, position bigint NOT NULL,
          entry json NOT NULL, PRIMARY KEY (document, position));
        ${leaseTable}
      END;
      $articollab$`);
    guard = pool === undefined
      ? await lockedGuard(connection, table, document, checkpoints, entries)
      : await leasedGuard(connection, table, document, checkpoints, entries, leaseTtl, address);
  } catch (error) {
    documents.delete(name);
    throw error;
  }

  /** The position of the next entry, once known. */
  let next: number | undefined;
  let closing: Promise<void> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    if (closing !== undefined) return Promise.reject(new Error("Checkpoint store is closed"));
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  async function position(): Promise<number> {
    if (next !== undefined) return next;
    const { rows } = await connection!.query(`SELECT (SELECT count(*) FROM ${checkpoints} WHERE document = $1)::text AS saved, ` +
      `(SELECT coalesce(max(position) + 1, 0) FROM ${entries} WHERE document = $1)::text AS next`, [document]);
    if (textColumn(rows, 0, "saved") === "0") throw new Error(`Server store has no checkpoint yet; compact first: ${table} ${document}`);
    next = Number(textColumn(rows, 0, "next"));
    return next;
  }

  return {
    load: () => serialized(async () => {
      // Read both tables in one snapshot and return the checkpoint once, before the entries.
      const { rows } = await connection.query(`
        WITH saved AS (SELECT checkpoint::text AS value FROM ${checkpoints} WHERE document = $1)
        SELECT value, (position + 1)::text AS next FROM (
          SELECT value, NULL::bigint AS position FROM saved
          UNION ALL
          SELECT entry::text, position FROM ${entries} WHERE document = $1 AND EXISTS (SELECT 1 FROM saved)
        ) AS journal ORDER BY position NULLS FIRST`, [document]);
      if (rows.length === 0) { next = undefined; return undefined; }
      const checkpoint: unknown = JSON.parse(textColumn(rows, 0, "value"));
      const log = rows.slice(1).map((_row, index): unknown => JSON.parse(textColumn(rows, index + 1, "value")));
      next = log.length === 0 ? 0 : Number(textColumn(rows, rows.length - 1, "next"));
      return { checkpoint, entries: log };
    }),
    append: (added) => serialized(async () => {
      if (!Array.isArray(added)) throw new TypeError("entries must be an array");
      if (added.length === 0) return;
      const start = await position();
      await guard.append(start, added);
      next = start + added.length;
    }),
    compact: (checkpoint) => serialized(async () => {
      await guard.compact(checkpoint);
      next = 0;
    }),
    close() {
      if (closing !== undefined) return closing;
      closing = queue.then(async () => {
        try { await guard.release(); }
        catch (error) {
          // A failed advisory unlock can hold the session indefinitely. A pool lease expires.
          if (pool === undefined) documents.set(name, true);
          else documents.delete(name);
          throw error;
        }
        documents.delete(name);
      });
      documents.set(name, closing);
      return closing;
    },
  };
}

/** A dedicated connection's advisory lock; writes run in that session. */
async function lockedGuard(
  client: PostgresClient, table: string, document: string, checkpoints: string, entries: string
): Promise<Guard> {
  const key = await lockKey(table, document);
  const { rows } = await client.query("SELECT pg_try_advisory_lock($1, $2) AS locked", key);
  if (column(rows, 0, "locked") !== true) throw new CheckpointLockedError(`Server store is in use elsewhere: ${table} ${document}`);
  return {
    async append(start, added) {
      await client.query(`INSERT INTO ${entries} (document, position, entry) ` +
        "SELECT $1, $2::bigint + ordinality - 1, value FROM json_array_elements($3::json) WITH ORDINALITY AS t(value, ordinality)",
      [document, start, JSON.stringify(added)]);
    },
    async compact(checkpoint) {
      await client.query("BEGIN");
      try {
        await client.query(`INSERT INTO ${checkpoints} (document, checkpoint) VALUES ($1, $2::json) ` +
          "ON CONFLICT (document) DO UPDATE SET checkpoint = EXCLUDED.checkpoint", [document, JSON.stringify(checkpoint)]);
        await client.query(`DELETE FROM ${entries} WHERE document = $1`, [document]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
    async release() {
      const { rows: released } = await client.query("SELECT pg_advisory_unlock($1, $2) AS unlocked", key);
      if (column(released, 0, "unlocked") !== true) throw new Error(`Postgres did not release the server store lock: ${table} ${document}`);
    },
  };
}

/**
 * A lease row with an epoch that grows with every new holder. Each write is one statement whose
 * first step locks the lease row and checks this store still holds it, unexpired; a holder whose
 * lease was taken over writes nothing. test/tla/Lease.tla models it.
 */
async function leasedGuard(
  pool: PostgresClient, table: string, document: string, checkpoints: string, entries: string, ttl: number,
  address: string | undefined
): Promise<Guard> {
  const leases = `${table}_leases`;
  const owner = crypto.randomUUID();
  const duration = "$3::bigint * interval '1 millisecond'";
  // Time comes from the database, so hosts with different clocks agree on when a lease expires.
  const { rows } = await pool.query(`INSERT INTO ${leases} AS lease (document, epoch, owner, expires_at, address) ` +
    `VALUES ($1, 1, $2, now() + ${duration}, $4) ON CONFLICT (document) DO UPDATE ` +
    "SET epoch = lease.epoch + 1, owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at, address = EXCLUDED.address " +
    "WHERE lease.owner IS NULL OR lease.expires_at <= now() RETURNING epoch::text AS epoch", [document, owner, ttl, address ?? null]);
  if (rows.length === 0) {
    // Who holds it, if it recorded where it can be reached; the lease may have lapsed meanwhile.
    const { rows: holders } = await pool.query(
      `SELECT address FROM ${leases} WHERE document = $1 AND owner IS NOT NULL AND expires_at > now()`, [document]);
    const holder = holders.length === 0 ? null : column(holders, 0, "address");
    throw new CheckpointLockedError(`Server store is in use elsewhere: ${table} ${document}`,
      typeof holder === "string" && holder !== "" ? { holder } : {});
  }
  const epoch = textColumn(rows, 0, "epoch");
  const lost = () => new CheckpointLockedError(`Server store lease was taken over: ${table} ${document}`);
  const held = `held AS (SELECT 1 FROM ${leases} WHERE document = $1 AND owner = $2 AND epoch = $3::bigint ` +
    "AND expires_at > now() FOR UPDATE)";

  let renewing: Promise<unknown> | undefined;
  const renew = setInterval(() => {
    renewing ??= pool.query(`UPDATE ${leases} SET expires_at = now() + $4::bigint * interval '1 millisecond' ` +
      "WHERE document = $1 AND owner = $2 AND epoch = $3::bigint AND expires_at > now()", [document, owner, epoch, ttl])
      // A failed renewal leaves the lease to expire; the next write then fails.
      .catch(() => {})
      .finally(() => { renewing = undefined; });
  }, Math.max(1, Math.floor(ttl / 3)));
  if (typeof renew === "object" && "unref" in renew) renew.unref();

  return {
    async append(start, added) {
      const { rows: inserted } = await pool.query(`WITH ${held} INSERT INTO ${entries} (document, position, entry) ` +
        "SELECT $1, $4::bigint + ordinality - 1, value FROM json_array_elements($5::json) WITH ORDINALITY AS t(value, ordinality) " +
        "WHERE EXISTS (SELECT 1 FROM held) RETURNING 1 AS inserted", [document, owner, epoch, start, JSON.stringify(added)]);
      if (inserted.length !== added.length) throw lost();
    },
    async compact(checkpoint) {
      const { rows: saved } = await pool.query(`WITH ${held}, ` +
        `saved AS (INSERT INTO ${checkpoints} (document, checkpoint) SELECT $1, $4::json WHERE EXISTS (SELECT 1 FROM held) ` +
        "ON CONFLICT (document) DO UPDATE SET checkpoint = EXCLUDED.checkpoint RETURNING 1), " +
        `removed AS (DELETE FROM ${entries} WHERE document = $1 AND EXISTS (SELECT 1 FROM saved)) ` +
        "SELECT count(*)::text AS saved FROM saved", [document, owner, epoch, JSON.stringify(checkpoint)]);
      if (textColumn(saved, 0, "saved") !== "1") throw lost();
    },
    async release() {
      clearInterval(renew);
      await renewing;
      // A lease already taken over stays with its new holder.
      await pool.query(`UPDATE ${leases} SET owner = NULL, address = NULL, expires_at = now() WHERE document = $1 AND owner = $2 AND epoch = $3::bigint`,
        [document, owner, epoch]);
    },
  };
}
