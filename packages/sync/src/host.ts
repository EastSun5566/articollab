import {
  createServer, type Cursor, type CursorRange, type DocumentOperation, type DocumentSchema, type SchemaShape, type ServerCommit, type ServerDocument,
} from "@articollab/core";
import { integerOption } from "@articollab/core/adapter";

import { FORWARDED_HEADER } from "./forward.ts";
import { DEFAULT_MAX_BODY_SIZE } from "./http-body.ts";
import { restoreServer } from "./restore.ts";
import { CheckpointLockedError } from "./store.ts";
import { createSyncHandler, handlerInternals, type SyncAction, type SyncAuthorization, type SyncHandler, type SyncHandlerOptions } from "./http-handler.ts";
import { DEFAULT_MAX_SOCKETS, type SyncConnection, type SyncSocket } from "./socket-handler.ts";

/** A document a host serves: its server and the persistence that saves it, as `openServer()` returns. */
export interface HostedDocument<S extends SchemaShape> {
  readonly server: ServerDocument<S>;
  /** Saves the server's changes; the handler calls it before answering and pushing. */
  flush(): Promise<void>;
  /** Saves what is left and releases the store, so the document can be opened again. */
  close(): Promise<void>;
}

export interface SyncHostOptions<S extends SchemaShape, U = undefined>
  extends Omit<SyncHandlerOptions<S, U>, "saveCheckpoint" | "persist" | "authorize" | "registered"> {
  /**
   * Opens a document's server, such as with `openServer()`, the first time a request needs it and
   * again after it was unloaded. Return `undefined` for a document that does not exist: the request
   * is answered with 404. It is never called twice at once for one ID.
   */
  readonly open: (id: string) => Promise<HostedDocument<S> | undefined>;
  /** Decides whether the request may use the document at all, before it is opened. */
  readonly authorizeDocument?: (request: Request, id: string) => boolean | Promise<boolean>;
  /** Decides whether the request may perform `action` on the document, and says who sent it, as the handler's `authorize` does. */
  readonly authorize?: (
    request: Request,
    context: { readonly document: string; readonly action: SyncAction; readonly clientId?: string }
  ) => SyncAuthorization<U> | Promise<SyncAuthorization<U>>;
  /** Records who owns each new writer session of the document, as the handler's `registered` does. */
  readonly registered?: (
    request: Request,
    context: { readonly document: string; readonly clientId: string }
  ) => void | Promise<void>;
  /**
   * The document a request is for, or `undefined` for none (404). By default, the path segment before
   * the route, as in `/sync/<id>/batches` or `/sync/<id>/socket`, when it matches `^[A-Za-z0-9._~-]{1,200}$`.
   */
  readonly documentId?: (request: Request) => string | undefined;
  /** Milliseconds a document stays open with no request, event stream or socket. Default 60000. */
  readonly idleTimeout?: number;
  /**
   * Whether to clean a document nobody has used for `idleTimeout`, before unloading it, with
   * `server.clean()`: once at least 1000 ranges of deleted IDs would go. Pass a function that returns
   * the cursors and ranges your app keeps outside the document, such as comments in a database, or
   * `true` when it keeps none. The document is not available until the function resolves; if it
   * throws, the document is not cleaned. Default false.
   */
  readonly clean?: boolean | ((id: string) => Iterable<Cursor | CursorRange> | Promise<Iterable<Cursor | CursorRange>>);
  /**
   * Documents loaded at once, counting those still closing. At the limit, opening another waits for a
   * closing one, or unloads the least recently used idle one first. Default 1000.
   */
  readonly maxDocuments?: number;
  /**
   * Reports document open, clean, close, save, writer registration and batch failures.
   * Unexpected errors in HTTP requests, socket messages and write groups also go here.
   * Save errors carry the original failure in `cause`. A document held at a known address is handled as routing.
   */
  readonly onError?: (error: unknown, id: string) => void;
  /**
   * Answers a request for a document another host holds, at `holder`, its store's address: pass
   * `forwardRequest` to send the request on to it. Without it, such a request is answered with 421
   * and `{ error, holder }`. The host passes its `maxBodySize` as the third argument.
   * A request another host already forwarded is never forwarded again.
   */
  readonly forward?: (request: Request, holder: string, maxBodySize?: number) => Promise<Response>;
}

/** A Fetch API handler and WebSocket acceptor for many documents, each opened when first used. */
export interface SyncHost<S extends SchemaShape> {
  (request: Request): Promise<Response>;
  /**
   * Serves one WebSocket for the document its upgrade request names. Messages that arrive while the
   * document opens share a host-wide 4 MiB buffer. `maxSockets` also limits how many sockets can
   * wait across the host. Pass each message to the connection's `message()`, and call `close()` when
   * the socket closes.
   */
  accept(socket: SyncSocket, request: Request): SyncConnection;
  /**
   * Runs `work` on a document's server in its write queue, then saves and pushes its changes, as the
   * handler's `notify()` does, even if `work` throws after committing. The document stays open meanwhile.
   * Rejects if saving fails, or for a document `open` does not know.
   */
  use<T>(id: string, work: (server: ServerDocument<S>) => T | Promise<T>): Promise<T>;
  /**
   * Restores a document to `snapshot`, a value its `server.snapshot()` returned, as a new commit:
   * the server's `resolve` checks it, and it is saved and pushed like any writer's batch. Resolves to
   * the commit, or `undefined` when the document already reads as `snapshot`. Rejects for a document
   * `open` does not know, and with `WireDecodeError` for a snapshot of another schema. Pass `user` when
   * the document declares one: who restores it, for the server's rules.
   */
  restore(id: string, snapshot: unknown, options?: { readonly user?: unknown }): Promise<{ readonly commit: ServerCommit<DocumentOperation<S>> } | undefined>;
  /**
   * Asks `authorizeDocument` and `authorize` again about every open event stream and socket
   * subscription of a document, or of all documents without `id`, as the handler's `reauthorize()`
   * does: call it after permissions changed. Nothing is opened for it, and with several hosts each
   * asks only about its own connections.
   */
  reauthorize(id?: string): Promise<void>;
  /**
   * Where the document a request names is served: `undefined` when it is served here, or for an
   * unknown or refused document, which `accept` then refuses; otherwise the address of the host that
   * holds it, to forward a WebSocket upgrade to, as `forwardUpgrade` does. It opens the document
   * when it can. A request another host forwarded always gets `undefined`.
   */
  holderOf(request: Request): Promise<string | undefined>;
  /** The IDs of the documents open now. */
  readonly documents: readonly string[];
  /** Unloads every document and answers later requests with 503. Repeated calls share the outcome. */
  close(): Promise<void>;
}

const DOCUMENT_ID = /^[A-Za-z0-9._~-]{1,200}$/;
const MAX_WAITING_MESSAGES = 64;
const MAX_WAITING_BYTES = 4 * 1024 * 1024;
/** About 85 KB of a checkpoint. Each page that comes back after a cleaning downloads the document. */
const CLEAN_RANGES = 1000;
const HOST_CLOSING = "The host is closing";
const encoder = new TextEncoder();

/** The path segment before the route: `<id>` in `/sync/<id>/batches`. */
function defaultDocumentId(request: Request): string | undefined {
  const segments = new URL(request.url).pathname.split("/");
  const segment = segments.at(-2);
  if (segment === undefined) return undefined;
  let id: string;
  try { id = decodeURIComponent(segment); } catch { return undefined; }
  return DOCUMENT_ID.test(id) ? id : undefined;
}

function reply(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

interface Loaded<S extends SchemaShape> {
  readonly document: HostedDocument<S>;
  readonly handler: SyncHandler;
}

/** One document's place in the host: opening, open, or closing. */
interface Entry<S extends SchemaShape> {
  readonly id: string;
  state: "opening" | "open" | "closing";
  /** Resolves to the open document, or undefined when `open` does not know it. */
  readonly ready: Promise<Loaded<S> | undefined>;
  loaded: Loaded<S> | undefined;
  /** Requests, sockets and `use()` calls holding the document while they reach its handler. */
  holds: number;
  /** The handler's own requests, event streams and sockets. */
  busy: number;
  lastUsed: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  closed: Promise<void> | undefined;
}

/** The address of the host that holds a document, when `open` failed because one does. */
function heldElsewhere(error: unknown): string | undefined {
  return error instanceof CheckpointLockedError ? error.holder : undefined;
}

/** Why a document could not be held. */
type Refusal = "unknown" | "full" | "closing";

/**
 * Serves many documents of one schema: each request goes to the document its URL names, opened with
 * `open` on first use and unloaded once idle. Writers connect to `/sync/<id>/` as to a single
 * handler. A document whose storage fails is unloaded at once, so the next request opens it again
 * from its store.
 */
export function createSyncHost<S extends SchemaShape, U = unknown>(schema: DocumentSchema<S, U>, options: SyncHostOptions<S, U>): SyncHost<S> {
  const {
    open, authorizeDocument, authorize, registered, documentId = defaultDocumentId, onError, forward, clean = false,
    idleTimeout: idleOption = 60_000, maxDocuments: maxOption = 1000, ...handlerOptions
  } = options;
  if (typeof open !== "function") throw new TypeError("open must be a function");
  if (typeof clean !== "boolean" && typeof clean !== "function") throw new TypeError("clean must be a boolean or a function");
  const idleTimeout = integerOption(idleOption, "idleTimeout", 0);
  const maxDocuments = integerOption(maxOption, "maxDocuments", 1);
  const maxBodySize = handlerOptions.maxBodySize ?? DEFAULT_MAX_BODY_SIZE;
  const maxSockets = handlerOptions.maxSockets ?? DEFAULT_MAX_SOCKETS;
  // Check the handler's own options now rather than at the first request.
  void createSyncHandler(schema, createServer(schema), {
    ...handlerOptions, ...(authorize === undefined ? {} : { authorize: () => false as const }),
  }).close();

  const entries = new Map<string, Entry<S>>();
  const openingSockets = new Set<(code: number, reason: string) => void>();
  let openingBytes = 0;
  let closing: Promise<void> | undefined;
  const report = (error: unknown, id: string) => { try { onError?.(error, id); } catch { /* Reporting must not break serving. */ } };

  const idle = (entry: Entry<S>) => entry.state === "open" && entry.holds === 0 && entry.busy === 0;

  /**
   * With `unused`, because nobody uses the document, it is cleaned first. Not after a failed save, nor
   * when the host closes: its pages are still there, and would all download their documents.
   */
  function unload(entry: Entry<S>, unused = false): Promise<void> {
    if (entry.closed !== undefined) return entry.closed;
    entry.state = "closing";
    clearTimeout(entry.timer);
    entry.closed = (async () => {
      const loaded = entry.loaded ?? await entry.ready.catch(() => undefined);
      if (loaded !== undefined) {
        await loaded.handler.close();
        if (unused && clean !== false) {
          try { loaded.document.server.clean({ keep: clean === true ? [] : await clean(entry.id), minRanges: CLEAN_RANGES }); }
          catch (error) { report(error, entry.id); }
        }
        try { await loaded.document.close(); } catch (error) { report(error, entry.id); }
      }
    })().finally(() => { if (entries.get(entry.id) === entry) entries.delete(entry.id); });
    return entry.closed;
  }

  /** Unloads the document once it has been idle for `idleTimeout`. */
  function settle(entry: Entry<S>): void {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.lastUsed = Date.now();
    if (!idle(entry)) return;
    if (closing !== undefined) { void unload(entry); return; }
    entry.timer = setTimeout(() => { if (idle(entry)) void unload(entry, true); }, idleTimeout);
    if (typeof entry.timer === "object" && "unref" in entry.timer) entry.timer.unref();
  }

  /**
   * Waits until one more document fits, counting those still closing: for a closing one to finish, or
   * for the least recently used idle one to unload. False when every document is in use.
   */
  async function makeRoom(): Promise<boolean> {
    while (entries.size >= maxDocuments) {
      let closingEntry: Entry<S> | undefined, oldest: Entry<S> | undefined;
      for (const entry of entries.values()) {
        if (entry.state === "closing") closingEntry ??= entry;
        else if (idle(entry) && (oldest === undefined || entry.lastUsed < oldest.lastUsed)) oldest = entry;
      }
      if (closingEntry !== undefined) await closingEntry.closed;
      else if (oldest !== undefined) await unload(oldest, closing === undefined);
      else return false;
    }
    return true;
  }

  function start(id: string): Entry<S> {
    const entry: Entry<S> = {
      id, state: "opening", loaded: undefined, holds: 0, busy: 0, lastUsed: Date.now(), timer: undefined, closed: undefined,
      // Register the entry before calling open, which can itself initiate shutdown.
      ready: Promise.resolve().then(async () => {
        if (closing !== undefined) return undefined;
        const document = await open(id);
        if (document === undefined) return undefined;
        const handler = createSyncHandler(schema, document.server, {
          ...handlerOptions,
          persist: document,
          ...(authorize === undefined ? {} : {
            authorize: (request: Request, context: { readonly action: SyncAction; readonly clientId?: string }) =>
              authorize(request, { ...context, document: id }),
          }),
          ...(registered === undefined ? {} : {
            registered: (request: Request, context: { readonly clientId: string }) =>
              registered(request, { ...context, document: id }),
          }),
        });
        return { document, handler };
      }),
    };
    entry.ready.then((loaded) => {
      if (loaded === undefined) { entries.delete(id); return; }
      entry.loaded = loaded;
      const internals = handlerInternals(loaded.handler);
      internals.watch({
        activity: (busy) => { entry.busy = busy; settle(entry); },
        // Its handler now refuses everything; the next request opens the document again from its store.
        failure: (cause) => { report(new Error(`Checkpoint storage failed: ${id}`, { cause }), id); void unload(entry); },
        error: (cause) => { report(cause, id); },
        ...(authorizeDocument === undefined ? {} : { admits: (request: Request) => authorizeDocument(request, id) }),
      });
      if (entry.state === "opening") entry.state = "open";
      if (closing !== undefined) void unload(entry);
    }, (error: unknown) => {
      if (heldElsewhere(error) === undefined) report(error, id);
      entries.delete(id);
    });
    entries.set(id, entry);
    return entry;
  }

  /** Holds a document open until `release()`; opens it when needed. */
  async function hold(id: string): Promise<{ loaded: Loaded<S>; release(): void } | Refusal> {
    for (;;) {
      if (closing !== undefined) return "closing";
      let entry = entries.get(id);
      if (entry?.state === "closing") { await entry.closed; continue; }
      if (entry === undefined) {
        const room = await makeRoom();
        if (closing !== undefined) return "closing";
        if (!room) return "full";
        // Another request may have started it while this one waited for room; nothing awaits between here and start().
        entry = entries.get(id) ?? (entries.size < maxDocuments ? start(id) : undefined);
        if (entry === undefined) continue;
      }
      entry.holds++;
      clearTimeout(entry.timer);
      let loaded: Loaded<S> | undefined;
      try { loaded = await entry.ready; } catch (error) {
        entry.holds--;
        if (closing !== undefined) return "closing";
        throw error;
      }
      if (closing !== undefined) { entry.holds--; return "closing"; }
      if (loaded === undefined) { entry.holds--; return "unknown"; }
      // It may have started closing, for a storage failure, while this request waited.
      if (entry.state === "closing") { entry.holds--; continue; }
      const held = entry;
      let released = false;
      return {
        loaded,
        release() {
          if (released) return;
          released = true;
          held.holds--;
          settle(held);
        },
      };
    }
  }

  async function handle(request: Request): Promise<Response> {
    if (closing !== undefined) return reply(503, HOST_CLOSING);
    const id = documentId(request);
    if (id === undefined) return reply(404, "Unknown document");
    if (authorizeDocument !== undefined && !(await authorizeDocument(request, id))) return reply(403, "Forbidden");
    let held: Awaited<ReturnType<typeof hold>>;
    try { held = await hold(id); } catch (error) {
      if (closing !== undefined) return reply(503, HOST_CLOSING);
      const holder = heldElsewhere(error);
      return holder === undefined ? reply(503, "The document could not be opened", { "Retry-After": "1" }) : elsewhere(request, holder);
    }
    if (held === "closing") return reply(503, HOST_CLOSING);
    if (held === "unknown") return reply(404, "Unknown document");
    if (held === "full") return reply(503, "Too many open documents", { "Retry-After": "1" });
    try { return await held.loaded.handler(request); }
    finally { held.release(); }
  }

  /** Answers a request for a document `holder` holds: forwards it, or says where it is. */
  async function elsewhere(request: Request, holder: string): Promise<Response> {
    // Forwarded here by a host that thought this one held it: sending it on could loop.
    if (request.headers.has(FORWARDED_HEADER)) return reply(503, "The document is held by another host", { "Retry-After": "1" });
    if (forward === undefined) {
      return new Response(JSON.stringify({ error: "The document is held by another host", holder }), {
        status: 421, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "1" },
      });
    }
    try { return await forward(request, holder, maxBodySize); }
    catch { return reply(502, "The host that holds the document could not be reached", { "Retry-After": "1" }); }
  }

  const host = async (request: Request): Promise<Response> => {
    try { return await handle(request); }
    catch { return reply(500, "Internal server error"); }
  };

  const made = Object.assign(host, {
    accept(socket: SyncSocket, request: Request): SyncConnection {
      let target: SyncConnection | undefined;
      let ended = false;
      const waiting: (string | Uint8Array)[] = [];
      let waitingBytes = 0;
      const releaseWaiting = (): void => {
        openingBytes -= waitingBytes;
        waitingBytes = 0;
        waiting.length = 0;
      };
      const shut = (code: number, reason: string) => {
        if (ended) return;
        ended = true;
        releaseWaiting();
        try { socket.close(code, reason); } catch { /* Already closing. */ }
      };
      const admit = async () => {
        try {
          const id = documentId(request);
          if (id === undefined) { shut(1008, "Unknown document"); return; }
          if (authorizeDocument !== undefined && !(await authorizeDocument(request, id))) { shut(1008, "Forbidden"); return; }
          if (ended) return;
          const held = await hold(id);
          if (held === "closing") { shut(1001, HOST_CLOSING); return; }
          if (held === "unknown") { shut(1008, "Unknown document"); return; }
          if (held === "full") { shut(1013, "Too many open documents"); return; }
          try {
            if (ended) return;
            if (closing !== undefined) { shut(1001, HOST_CLOSING); return; }
            const messages = waiting.splice(0);
            releaseWaiting();
            openingSockets.delete(shut);
            // The handler counts the socket from here, so the document stays open while it is.
            target = held.loaded.handler.accept(socket, request);
            for (const message of messages) {
              if (ended) break;
              target.message(message);
            }
          } finally { held.release(); }
        } catch (error) {
          if (closing !== undefined) { shut(1001, HOST_CLOSING); return; }
          const holder = heldElsewhere(error);
          // A close reason is at most 123 bytes.
          if (holder !== undefined) shut(1013, `Held by ${holder}`.slice(0, 120));
          else shut(1011, "The document could not be opened");
        } finally {
          // A disconnect drops the messages, but an unfinished authorization or open still counts.
          openingSockets.delete(shut);
        }
      };
      if (closing !== undefined) shut(1001, HOST_CLOSING);
      else if (openingSockets.size >= maxSockets) shut(1013, "Too many sockets waiting to open");
      else { openingSockets.add(shut); void admit(); }
      return {
        message(data) {
          if (target !== undefined) { target.message(data); return; }
          if (ended) return;
          if (waiting.length >= MAX_WAITING_MESSAGES) { shut(1013, "Too many messages while opening"); return; }
          const remaining = MAX_WAITING_BYTES - openingBytes;
          let size = typeof data === "string" ? data.length : data.byteLength;
          // UTF-16 length is a lower bound. Avoid allocating an encoded copy when it cannot fit.
          if (typeof data === "string" && size <= Math.min(maxBodySize, remaining)) size = encoder.encode(data).byteLength;
          if (size > maxBodySize) { shut(1009, "Message too large"); return; }
          if (size > remaining) { shut(1013, "Too much data waiting to open"); return; }
          // Retain only the message bytes, never the larger backing buffer of a view.
          const message = typeof data === "string" ? data : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
            : new Uint8Array(data).slice();
          waiting.push(message);
          openingBytes += size;
          waitingBytes += size;
        },
        close() {
          ended = true;
          releaseWaiting();
          target?.close();
        },
      };
    },
    async use<T>(id: string, work: (server: ServerDocument<S>) => T | Promise<T>): Promise<T> {
      if (closing !== undefined) throw new Error(HOST_CLOSING);
      const held = await hold(id);
      if (held === "closing") throw new Error(HOST_CLOSING);
      if (held === "unknown") throw new Error(`Unknown document: ${id}`);
      if (held === "full") throw new Error("Too many open documents");
      try {
        if (closing !== undefined) throw new Error(HOST_CLOSING);
        const { document, handler } = held.loaded;
        // The change and its save share one turn of the queue, so an unload waits for both.
        return await handlerInternals(handler).apply(() => work(document.server));
      } finally { held.release(); }
    },
    async reauthorize(id?: string): Promise<void> {
      const chosen = id === undefined ? [...entries.values()] : [entries.get(id)].filter((entry) => entry !== undefined);
      const answers = await Promise.allSettled(chosen.map(async (entry) => {
        // One that is opening may already have let a request in; one that cannot open has none.
        const loaded = await entry.ready.catch(() => undefined);
        await loaded?.handler.reauthorize();
      }));
      const failure = answers.find((answer) => answer.status === "rejected");
      if (failure !== undefined) throw failure.reason;
    },
    async holderOf(request: Request): Promise<string | undefined> {
      if (closing !== undefined || request.headers.has(FORWARDED_HEADER)) return undefined;
      const id = documentId(request);
      if (id === undefined) return undefined;
      if (authorizeDocument !== undefined && !(await authorizeDocument(request, id))) return undefined;
      try {
        const held = await hold(id);
        if (typeof held === "object") held.release();
        return undefined;
      } catch (error) { return closing === undefined ? heldElsewhere(error) : undefined; }
    },
    restore(id: string, snapshot: unknown, restoring: { readonly user?: unknown } = {}) {
      return made.use(id, (server) => restoreServer(schema, server, snapshot, restoring.user));
    },
    close(): Promise<void> {
      if (closing !== undefined) return closing;
      const shutdown = Promise.withResolvers<void>();
      // A socket's close callback can call back into the host during unload.
      closing = shutdown.promise;
      for (const shut of [...openingSockets]) shut(1001, HOST_CLOSING);
      void Promise.all([...entries.values()].map((entry) => unload(entry))).then(() => shutdown.resolve(), shutdown.reject);
      return closing;
    },
  });
  // A getter: Object.assign would copy its value once.
  const withDocuments = Object.defineProperty(made, "documents", {
    get: (): readonly string[] => Object.freeze([...entries.values()].filter((entry) => entry.state === "open").map((entry) => entry.id)),
    enumerable: true,
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `documents` is defined just above.
  return withDocuments as SyncHost<S>;
}
