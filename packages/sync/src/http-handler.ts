import {
  decodeClientBatch,
  SchemaVersionError,
  type ClientBatch,
  type DocumentOperation,
  type DocumentSchema,
  type SchemaShape,
  type ServerCheckpoint,
  type ServerDocument,
  type PayloadSchema,
  type JsonValue,
  type ServerCommit,
} from "@articollab/core";
import {
  isJsonObject,
  jsonEquals,
  validateJsonValue,
  integerOption,
  hasOpenClient,
  onClientClosed,
  readServerSequence,
  checkPayload,
  checkUser,
} from "@articollab/core/adapter";
import {
  HISTORY_GAP, HISTORY_GAP_MESSAGE, READ_ONLY, READ_ONLY_MESSAGE, SCHEMA_VERSION, SCHEMA_VERSION_MESSAGE, WATERMARK_AHEAD, WATERMARK_AHEAD_MESSAGE,
} from "./errors.ts";
import { bodyTooLarge, DEFAULT_MAX_BODY_SIZE, readBody } from "./http-body.ts";
import { protocolRefusal } from "./protocol.ts";
import { restoreServer } from "./restore.ts";
import {
  acceptSocket,
  DEFAULT_MAX_SOCKETS,
  failure,
  type PresenceOwner,
  type PushEvent,
  type Reply,
  type Subscriber,
  type SyncConnection,
  type SyncCore,
  type SyncSocket,
} from "./socket-handler.ts";

export type SyncAction = "register" | "submit" | "reject" | "catchUp" | "presence" | "resume";

/**
 * What `authorize` answers: `false` refuses the request, and `{ user }` allows it and says who sent
 * it, for the server's `resolve`, checks and actions. `true` is enough for a document that declares no `user`.
 * With `readOnly: true` the writer may read the document but not edit it, and its page hears that.
 */
export type SyncAuthorization<U = undefined> = false | { readonly user: U; readonly readOnly?: boolean } |
  (undefined extends U ? true | { readonly user?: U; readonly readOnly: boolean } : never);

export interface SyncHandlerPresenceOptions {
  /** Validates each writer's state; invalid ones are answered with 400. */
  readonly schema?: PayloadSchema;
  /** Milliseconds a state lives without being sent again. Default 30000. */
  readonly ttl?: number;
}

export interface SyncHandlerOptions<S extends SchemaShape, U = undefined> {
  /**
   * Persists the server after it opens a session or processes a new batch, before responding.
   * If it fails, the handler answers 503 until it is recreated from the last saved checkpoint.
   */
  readonly saveCheckpoint?: (checkpoint: ServerCheckpoint<S>) => void | Promise<void>;
  /**
   * Saves the server's changes instead of whole checkpoints, at the same points as `saveCheckpoint`
   * and in `notify()`: pass the result of `openServer()` or `persistServer()`. Not with `saveCheckpoint`.
   */
  readonly persist?: { flush(): Promise<void> };
  /**
   * Decides whether the request may perform `action`, for `clientId` when the request names one, and
   * says who sent it. Submission is authorized before the batch enters the queue. A POST
   * requesting commits needs a separate catchUp decision after the save.
   */
  readonly authorize?: (
    request: Request,
    context: { readonly action: SyncAction; readonly clientId?: string }
  ) => SyncAuthorization<U> | Promise<SyncAuthorization<U>>;
  /**
   * Milliseconds after which `authorize` is asked again, as `catchUp`, about each open event stream
   * and socket subscription, with the request that opened it: one it refuses is closed. If it throws,
   * the connection stays open until it is asked the next time. Default 300000; 0 asks only when you
   * call `reauthorize()`.
   */
  readonly reauthorizeInterval?: number;
  /**
   * Called with each new writer session's ID, after it is saved and before the request that opened
   * it is answered: record which caller owns it, so `authorize` can check later requests that name
   * it. If it throws or rejects, the session is closed and the request is answered with 500.
   */
  readonly registered?: (request: Request, context: { readonly clientId: string }) => void | Promise<void>;
  /** Enables `POST rejections`, which cancels pending work. Default false. */
  readonly allowRejections?: boolean;
  /** Maximum request body or socket message size in bytes. Default 1 MiB. */
  readonly maxBodySize?: number;
  /** Milliseconds between heartbeats on event streams and subscribed sockets. Default 15000. */
  readonly heartbeatInterval?: number;
  /** Maximum event streams and socket subscriptions open at once; more are answered with 503. Default 1000. */
  readonly maxEventStreams?: number;
  /** Maximum open WebSockets per handler, including those without a subscription. Extra sockets close with 1013. Default 1000. */
  readonly maxSockets?: number;
  /**
   * Enables `POST presence` and socket `presence` messages: writers' ephemeral states, kept in
   * memory only and pushed to every subscriber until they are cleared, expire, or the socket that
   * sent them closes.
   */
  readonly presence?: SyncHandlerPresenceOptions;
}

/** A Fetch API handler that also serves WebSockets and can push commits made outside it. */
export interface SyncHandler {
  (request: Request): Promise<Response>;
  /**
   * Serves one WebSocket with the same server, queue and presence as the HTTP routes. `request` is
   * the upgrade request, passed to `authorize` for every message. Pass each received message to the
   * returned connection's `message()`, and call its `close()` when the socket closes.
   */
  accept(socket: SyncSocket, request: Request): SyncConnection;
  /**
   * Sends commits that were applied to the server without this handler, such as by a direct
   * `server.receive()`, to open event streams and sockets. With `persist` it saves them first;
   * otherwise call it after they are saved.
   */
  notify(): Promise<void>;
  /**
   * Asks `authorize` again about every open event stream and socket subscription: call it after
   * permissions changed. Those it refuses are closed, and the others hear whether they may only read.
   * If `authorize` throws, that connection stays open, and this rejects after the others were asked.
   */
  reauthorize(): Promise<void>;
  /**
   * Restores the document to `snapshot`, a value `server.snapshot()` returned, as a new commit: the
   * server's `resolve` checks it, and it is saved and pushed like any writer's batch. It runs in the
   * write queue. Resolves to the commit, or `undefined` when the document already reads as
   * `snapshot`. Rejects with `WireDecodeError` for a snapshot of another schema. Pass `user` when the
   * document declares one: who restores it, for the server's rules.
   */
  restore(snapshot: unknown, options?: { readonly user?: unknown }): Promise<{ readonly commit: ServerCommit } | undefined>;
  /**
   * Stops serving: ends event streams, closes sockets with 1001, drops presence states, and answers
   * later requests with 503. Resolves once the writes and saves already accepted have finished. It
   * does not close the server's persistence, and `notify()` does nothing afterwards. Repeated calls
   * share the same outcome.
   */
  close(): Promise<void>;
}

/** What a host learns from a handler; internal to this package. */
interface HandlerHooks {
  /** Called with the number of requests in progress, event streams and sockets, when it changes. */
  activity?: (busy: number) => void;
  /** Called once when checkpoint storage fails, with the original error. */
  failure?: (cause: unknown) => void;
  /** Reports errors hidden behind a generic response. */
  error?: (cause: unknown) => void;
  /** Whether the request that opened a connection may still use the document at all, asked before `authorize`. */
  admits?: (request: Request) => boolean | Promise<boolean>;
}

/** Internal access for `createSyncHost`: its hooks, the current activity and the write queue. */
const internals = new WeakMap<SyncHandler, {
  watch(hooks: HandlerHooks): void;
  busy(): number;
  /** Runs `work` in the write queue, then saves and pushes its changes in the same turn, as `notify()` does. */
  apply<T>(work: () => Promise<T> | T): Promise<T>;
}>();

/** Internal: the hooks and queue of a handler made by `createSyncHandler`. */
export function handlerInternals(handler: SyncHandler) {
  const found = internals.get(handler);
  if (found === undefined) throw new TypeError("Not a sync handler");
  return found;
}

function routeMethod(route: string): "GET" | "POST" | undefined {
  switch (route) {
    case "clients": case "batches": case "rejections": case "presence": case "resume": return "POST";
    case "commits": case "events": return "GET";
    default: return undefined;
  }
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
const error = (status: number, message: string, headers?: HeadersInit) => {
  const response = json(status, { error: message });
  new Headers(headers).forEach((value, name) => { response.headers.set(name, value); });
  return response;
};

const WATERMARK = /^(0|[1-9]\d*)$/;
const MAX_EVENT_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
const STORAGE_FAILED = "Checkpoint storage failed; restart this host";
const CLOSED = "This document is closing; try again";

/** Formats a push event as one server-sent event. */
function eventFrame(event: PushEvent): string {
  switch (event.type) {
    case "commits": return `event: commits\nid: ${event.last}\ndata: ${JSON.stringify(event.commits)}\n\n`;
    case "presence": return `event: presence\ndata: ${JSON.stringify({ clientId: event.clientId, state: event.state })}\n\n`;
    case "access": return `event: access\ndata: ${JSON.stringify({ readOnly: event.readOnly })}\n\n`;
    case "gap": return "event: gap\ndata: null\n\n";
    default: return ": ping\n\n";
  }
}

const toResponse = ({ status, body }: Reply): Response =>
  body === undefined ? new Response(null, { status, headers: { "Cache-Control": "no-store" } }) : json(status, body);

/**
 * Who sent the request, from what `authorize` answered; undefined when it refused. Throws unless the
 * document declares such a user, for reads too: `{ user: undefined }` must not let a stranger in.
 */
function sender(schema: DocumentSchema<SchemaShape>, answer: SyncAuthorization<unknown>): { readonly user: unknown; readonly readOnly: boolean } | undefined {
  if (!answer) return undefined;
  const user = answer === true ? undefined : answer.user;
  checkUser(schema, user);
  return { user, readOnly: answer !== true && answer.readOnly === true };
}

/**
 * A Fetch API handler for the routes `createHttpTransport` uses, which also serves sockets for
 * `createWebSocketTransport` through `accept`. It matches the last path segment, so mount it under
 * any prefix. It does not authenticate: use `authorize` to bind requests to writers.
 */
export function createSyncHandler<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>,
  server: ServerDocument<S>,
  options: SyncHandlerOptions<S, U> = {}
): SyncHandler {
  if (options.authorize === undefined) {
    // Then no batch has a user: say so now rather than at the first one.
    try { checkUser(schema, undefined); }
    catch (cause) { throw new TypeError("The document declares a user: return { user } from authorize", { cause }); }
  }
  if (options.persist !== undefined && options.saveCheckpoint !== undefined) {
    throw new TypeError("Pass persist or saveCheckpoint, not both");
  }
  const maxBodySize = integerOption(options.maxBodySize ?? DEFAULT_MAX_BODY_SIZE, "maxBodySize", 0);
  const heartbeatInterval = integerOption(options.heartbeatInterval ?? 15_000, "heartbeatInterval", 0);
  const reauthorizeInterval = integerOption(options.reauthorizeInterval ?? 300_000, "reauthorizeInterval", 0);
  const maxEventStreams = integerOption(options.maxEventStreams ?? 1000, "maxEventStreams", 0);
  const maxSockets = integerOption(options.maxSockets ?? DEFAULT_MAX_SOCKETS, "maxSockets", 0);
  const presenceTtl = options.presence === undefined ? 0 : integerOption(options.presence.ttl ?? 30_000, "presence.ttl", 1);
  /** Writers' current presence, in memory only, with the socket that sent it, if any. */
  const presence = new Map<string, { readonly state: JsonValue; readonly owner: PresenceOwner | undefined; expiresAt: number }>();
  let sweeper: ReturnType<typeof setInterval> | undefined;
  const encoder = new TextEncoder();
  /** Open event streams and subscribed sockets, each with how to ask again whether it may read. */
  const subscribers = new Map<Subscriber, { readonly ask: () => Promise<void>; readonly timer: ReturnType<typeof setInterval> | undefined }>();
  const sockets = new Set<{ end(code: number, reason: string): void }>();
  /** How often `reauthorize()` ran. */
  let asked = 0;
  let failed = false;
  let closing: Promise<void> | undefined;
  let hooks: HandlerHooks = {};
  /** HTTP requests being handled; event streams count as subscribers once open. */
  let requests = 0;
  const busy = () => requests + subscribers.size + sockets.size;
  let reported = 0;
  /** Tells the host when the activity count changes. */
  function activity(): void {
    const now = busy();
    if (now === reported) return;
    reported = now;
    hooks.activity?.(now);
  }
  // Write groups, their saves and every read of commits run one at a time, so no unsaved commit is served.
  let queue: Promise<unknown> = Promise.resolve();

  function serialize<T>(work: () => Promise<T> | T): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  /**
   * Queues a request's work, or refuses it once the handler is closing: a request that waited for
   * `authorize` while `close()` ran must not write after the persistence it saves to has closed.
   */
  function admit(work: () => Promise<Reply> | Reply): Promise<Reply> {
    return closing === undefined ? serialize(work) : Promise.resolve(failure(503, CLOSED));
  }
  /** Writes waiting for their group to run. */
  let writes: { readonly kind: "submit" | "reject"; readonly batch: ClientBatch<DocumentOperation<S>>; readonly user: unknown; readonly watermark: number | undefined; readonly resolve: (reply: Reply) => void }[] = [];
  /**
   * Applies every write that arrived before this group started, then saves once and pushes: writes
   * that arrive while a save runs share the next one. Runs in the queue, so reads see only saved commits.
   */
  async function applyWrites(): Promise<void> {
    const group = writes;
    writes = [];
    const replies: Reply[] = [];
    try {
      // A retry can replay a commit made earlier in this group. Both requests depend on this save.
      const beforeGroup = readServerSequence(server);
      const unsaved: number[] = [];
      for (const { kind, batch, user, watermark } of group) {
        if (failed) { replies.push(failure(503, STORAGE_FAILED)); continue; }
        // Made before a cleaning, for example: the writer rebases, and sends it again as it is then.
        if (watermark !== undefined && server.commitsSince(watermark) === null) {
          replies.push({ status: 409, body: { error: HISTORY_GAP_MESSAGE, code: HISTORY_GAP } });
          continue;
        }
        try {
          const { commit } = kind === "reject" ? server.reject(batch) : server.receive(batch, { user });
          if (commit.serverSeq > beforeGroup) unsaved.push(replies.length);
          // Acceptance is not an acknowledgement: the writer confirms it through catch-up.
          replies.push({ status: 204 });
        } catch (cause) {
          replies.push(cause instanceof SchemaVersionError
            ? { status: 409, body: { error: SCHEMA_VERSION_MESSAGE, code: SCHEMA_VERSION } }
            : failure(409, "Batch could not be applied"));
          hooks.error?.(cause);
        }
      }
      if (unsaved.length > 0) {
        if (await saved()) broadcast(); // Still inside the queue: only saved commits are pushed.
        else for (const index of unsaved) replies[index] = failure(500, "Checkpoint could not be saved");
      }
    } catch (cause) {
      hooks.error?.(cause);
    } finally {
      group.forEach(({ resolve }, index) => { resolve(replies[index] ?? failure(500, "Internal server error")); });
    }
  }
  async function saved(): Promise<boolean> {
    try {
      if (options.persist !== undefined) await options.persist.flush();
      else await options.saveCheckpoint?.(server.checkpoint());
      return true;
    }
    catch (cause) {
      failed = true;
      for (const subscriber of [...subscribers.keys()]) subscriber.close();
      for (const socket of [...sockets]) socket.end(1011, "Checkpoint storage failed");
      hooks.failure?.(cause);
      return false;
    }
  }
  // The HTTP and WebSocket parsers have already validated the number.
  function checkWatermark(watermark: number): Reply | undefined {
    if (watermark <= readServerSequence(server)) return undefined;
    return { status: 409, body: { error: WATERMARK_AHEAD_MESSAGE, code: WATERMARK_AHEAD } };
  }
  /** Sends `subscriber` the saved commits it has not received; runs inside the queue. */
  function deliver(subscriber: Subscriber): void {
    const commits = server.commitsSince(subscriber.sent);
    if (commits === null) { subscriber.push({ type: "gap" }); subscriber.close(); return; }
    const last = commits.at(-1);
    if (last === undefined) return;
    if (subscriber.push({ type: "commits", commits, last: last.serverSeq })) subscriber.sent = last.serverSeq;
    // Finish after the queued frames so the client can catch up from what it received.
    else subscriber.close();
  }
  function broadcast(): void {
    for (const subscriber of [...subscribers.keys()]) deliver(subscriber);
  }
  function broadcastPresence(clientId: string, state: JsonValue | null): void {
    for (const subscriber of [...subscribers.keys()]) {
      if (!subscriber.push({ type: "presence", clientId, state })) subscriber.close();
    }
  }
  /**
   * Asks again whether `subscriber`, opened by `request`, may read, and closes it or tells it its
   * access. It always tells, as the page may have heard otherwise from a request since. Rejects when
   * the question could not be answered: that says nothing about the writer, so it stays open.
   */
  function asking(subscriber: Subscriber, request: Request): () => Promise<void> {
    let latest = 0;
    return async () => {
      const mine = ++latest;
      const admitted = await hooks.admits?.(request) !== false;
      const answer = admitted && (options.authorize === undefined || await options.authorize(request, { action: "catchUp" }));
      // The answer to a question asked later counts, whichever comes first.
      if (mine !== latest || subscriber.closed) return;
      let access: ReturnType<typeof sender>;
      // An answer without a valid user lets nobody in, here as for a request.
      try { access = sender(schema, answer); } catch (cause) { subscriber.refuse(); throw cause; }
      if (access === undefined) subscriber.refuse();
      else tellAccess(subscriber, access.readOnly);
    };
  }
  function tellAccess(subscriber: Subscriber, readOnly: boolean): void {
    if (!subscriber.push({ type: "access", readOnly })) subscriber.close();
  }
  /** Removes expired states; runs only while some exist. */
  function sweep(): void {
    const now = Date.now();
    for (const [clientId, entry] of [...presence]) {
      if (entry.expiresAt > now) continue;
      presence.delete(clientId);
      broadcastPresence(clientId, null);
    }
    if (presence.size === 0 && sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
  }
  function setPresence(clientId: string, state: JsonValue | null, owner?: PresenceOwner): void {
    const previous = presence.get(clientId);
    if (state === null) {
      if (previous === undefined) return;
      presence.delete(clientId);
      broadcastPresence(clientId, null);
    } else {
      presence.set(clientId, { state, owner, expiresAt: Date.now() + presenceTtl });
      // A re-send of the same state only extends it.
      if (previous === undefined || !jsonEquals(previous.state, state)) broadcastPresence(clientId, state);
    }
    if (presence.size > 0 && sweeper === undefined) {
      sweeper = setInterval(sweep, Math.max(1, Math.floor(presenceTtl / 3)));
      // Presence alone must not keep a Node.js process alive.
      if (typeof sweeper === "object" && "unref" in sweeper) sweeper.unref();
    } else if (presence.size === 0 && sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
  }

  // A closed session's state goes at once, not when its TTL runs out.
  if (options.presence !== undefined) onClientClosed(server, (clientId) => { setPresence(clientId, null); });

  const core: SyncCore = {
    maxMessageSize: maxBodySize,
    heartbeatInterval,
    maxBufferedBytes: MAX_EVENT_STREAM_BUFFER_BYTES,
    rejections: options.allowRejections === true,
    presence: options.presence !== undefined,
    get unavailable() {
      if (failed) return { code: 1011, reason: "Checkpoint storage failed" };
      return closing === undefined ? undefined : { code: 1001, reason: "Server closing" };
    },
    report(cause) { hooks.error?.(cause); },
    allow(request) {
      const { authorize } = options;
      return async (action, clientId) => authorize === undefined ? { user: undefined, readOnly: false } :
        sender(schema, await authorize(request, clientId === undefined ? { action } : { action, clientId }));
    },
    async register(allowed, request) {
      const access = await allowed("register");
      if (access === undefined) return failure(403, "Forbidden");
      let opened: string | undefined;
      const reply = await admit(async () => {
        if (failed) return failure(503, STORAGE_FAILED);
        let clientId: string;
        try { clientId = server.openClient(); }
        catch (cause) {
          hooks.error?.(cause);
          return failure(409, "Client session could not be opened");
        }
        if (!(await saved())) return failure(500, "Checkpoint could not be saved");
        opened = clientId;
        return { status: 201, body: { clientId, snapshot: server.snapshot(), ...(access.readOnly ? { readOnly: true } : {}) } };
      });
      const { registered } = options;
      if (opened === undefined || registered === undefined) return reply;
      const clientId = opened;
      // Outside the queue: recording the owner must not hold up other writers.
      try { await registered(request, { clientId }); return reply; }
      catch (cause) {
        // Nobody may use a session whose owner was not recorded.
        return admit(async () => {
          if (failed) return failure(503, STORAGE_FAILED);
          if (hasOpenClient(server, clientId)) {
            server.closeClient(clientId);
            if (!(await saved())) return failure(500, "Checkpoint could not be saved");
          }
          return failure(500, "Client session could not be recorded");
        }).finally(() => hooks.error?.(cause));
      }
    },
    async write(kind, input, allowed, watermark) {
      let batch: ClientBatch<DocumentOperation<S>>;
      try { batch = decodeClientBatch(schema, input); } catch { return failure(400, "Invalid batch"); }
      const writer = await allowed(kind, batch.clientId);
      if (writer === undefined) return failure(403, "Forbidden");
      // Rejecting only cancels the writer's own unsent edits, so one who may only read can still do it.
      if (writer.readOnly && kind === "submit") return { status: 403, body: { error: READ_ONLY_MESSAGE, code: READ_ONLY } };
      // A write must not advance a rolled-back server past the writer's watermark.
      if (watermark !== undefined) {
        const refused = checkWatermark(watermark);
        if (refused !== undefined) return refused;
      }
      const { user } = writer;
      if (closing !== undefined) return failure(503, CLOSED);
      return new Promise<Reply>((resolve) => {
        writes.push({ kind, batch, user, watermark, resolve });
        // The first write of a group queues it; the rest join until it starts.
        if (writes.length === 1) void serialize(applyWrites);
      });
    },
    async catchUp(watermark, allowed) {
      const reader = await allowed("catchUp");
      if (reader === undefined) return failure(403, "Forbidden");
      return admit(() => {
        if (failed) return failure(503, STORAGE_FAILED);
        // Read inside the queue: a write that is still saving cannot have its commit served.
        const refused = checkWatermark(watermark);
        if (refused !== undefined) return refused;
        return { status: 200, body: { commits: server.commitsSince(watermark), readOnly: reader.readOnly } };
      });
    },
    async resume(clientId, allowed) {
      if (await allowed("resume", clientId) === undefined) return failure(403, "Forbidden");
      return admit(() => {
        if (failed) return failure(503, STORAGE_FAILED);
        // Read inside the queue, as catch-up is: only saved state, and the session's progress with it.
        const session = server.listClients().find((each) => each.clientId === clientId);
        if (session === undefined) return failure(409, "Unknown client session");
        return { status: 200, body: { snapshot: server.snapshot(), lastSeq: session.lastSeq } };
      });
    },
    async publish(clientId, state, allowed, owner) {
      if (state !== null) {
        try {
          validateJsonValue(state, ["state"]);
          checkPayload(options.presence?.schema, state, ["state"]);
        } catch { return failure(400, "Invalid presence state"); }
      }
      if (await allowed("presence", clientId) === undefined) return failure(403, "Forbidden");
      if (failed) return failure(503, STORAGE_FAILED);
      if (closing !== undefined) return failure(503, CLOSED);
      if (owner?.active === false) return { status: 204 };
      if (!hasOpenClient(server, clientId)) return failure(409, "Unknown client session");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Checked to be JSON above.
      setPresence(clientId, state as JsonValue | null, owner);
      return { status: 204 };
    },
    async subscribe(watermark, request, create) {
      const before = asked;
      const reader = await core.allow(request)("catchUp");
      if (reader === undefined) return failure(403, "Forbidden");
      return serialize(() => {
        if (failed) return failure(503, STORAGE_FAILED);
        if (closing !== undefined) return failure(503, CLOSED);
        // Admission and creation share this queue, so concurrent subscribes cannot exceed the limit.
        if (subscribers.size >= maxEventStreams) return failure(503, "Too many event streams");
        const refused = checkWatermark(watermark);
        if (refused !== undefined) return refused;
        const subscriber = create();
        if (subscriber.closed) return undefined;
        const ask = asking(subscriber, request);
        const asks = reauthorizeInterval > 0 && (options.authorize !== undefined || hooks.admits !== undefined);
        subscribers.set(subscriber, { ask, timer: asks
          ? setInterval(() => { ask().catch((cause: unknown) => { hooks.error?.(cause); }); }, reauthorizeInterval) : undefined });
        activity();
        // Its access may have changed since the catch-up before this, such as while it reconnected.
        tellAccess(subscriber, reader.readOnly);
        // Permissions changed after it was let in, and before `reauthorize()` could ask about it.
        if (asked !== before) ask().catch((cause: unknown) => { hooks.error?.(cause); });
        // Commits already saved past the watermark go first; an uncovered watermark ends the subscription.
        deliver(subscriber);
        // Then everyone's current presence, which the client rebuilds from on every new subscription.
        for (const [clientId, { state }] of presence) {
          if (subscriber.closed) break;
          if (!subscriber.push({ type: "presence", clientId, state })) subscriber.close();
        }
        return undefined;
      });
    },
    drop(subscriber) { clearInterval(subscribers.get(subscriber)?.timer); subscribers.delete(subscriber); activity(); },
    release(owner) {
      for (const [clientId, entry] of [...presence]) if (entry.owner === owner) setPresence(clientId, null);
    },
    track(socket) {
      if (sockets.size >= maxSockets) return undefined;
      sockets.add(socket);
      activity();
      return () => { sockets.delete(socket); activity(); };
    },
  };

  /** Opens an event stream as a subscriber; the response, or the reason it was refused. */
  async function openStream(request: Request, watermark: number): Promise<Response> {
    let response: Response | undefined;
    const refused = await core.subscribe(watermark, request, () => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(started) { controller = started; },
        cancel() { stream.close(); },
      }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_EVENT_STREAM_BUFFER_BYTES }));
      let open = true;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const send = (text: string): boolean => {
        const remaining = controller?.desiredSize ?? null;
        // UTF-16 length is a lower bound on UTF-8 bytes, so skip encoding if already too large.
        if (!open || remaining === null || text.length > remaining) return false;
        try {
          const bytes = encoder.encode(text);
          if (bytes.byteLength > remaining) return false;
          controller?.enqueue(bytes);
          return true;
        } catch {
          stream.close();
          return false;
        }
      };
      const stream: Subscriber = {
        sent: watermark,
        get closed() { return !open; },
        push: (event) => send(eventFrame(event)),
        close() {
          if (!open) return;
          open = false;
          core.drop(stream);
          if (heartbeat !== undefined) clearInterval(heartbeat);
          request.signal.removeEventListener("abort", onAbort);
          try { controller?.close(); } catch { /* The reader already went away. */ }
        },
        refuse() { stream.close(); },
      };
      const onAbort = (): void => { stream.close(); };
      request.signal.addEventListener("abort", onAbort);
      response = new Response(body, { status: 200, headers: {
        "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
      } });
      // Abort may have happened before authorization or while waiting in the queue.
      if (request.signal.aborted) stream.close();
      else if (heartbeatInterval > 0) heartbeat = setInterval(() => { send(eventFrame({ type: "ping" })); }, heartbeatInterval);
      return stream;
    });
    return refused === undefined && response !== undefined ? response : toResponse(refused ?? failure(500, "Internal server error"));
  }

  async function handle(request: Request): Promise<Response> {
    // First: a client of another protocol may not even know the routes or their answers.
    const url = new URL(request.url);
    const refused = protocolRefusal(request.headers, url.searchParams);
    if (refused !== undefined) return toResponse(refused);
    if (failed) return error(503, STORAGE_FAILED);
    if (closing !== undefined) return error(503, CLOSED);
    const route = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    const method = routeMethod(route);
    if (method === undefined || (route === "rejections" && options.allowRejections !== true) ||
      (route === "presence" && options.presence === undefined)) {
      return error(404, "Unknown route");
    }
    if (request.method !== method) return error(405, "Method not allowed", { Allow: method });
    const allowed = core.allow(request);

    let watermark: number | undefined;
    if (route === "commits" || route === "events" || (route === "batches" && url.searchParams.has("since"))) {
      const since = url.searchParams.getAll("since");
      if (since.length !== 1 || !WATERMARK.test(since[0]!)) return error(400, "Expected one non-negative decimal watermark");
      watermark = Number(since[0]);
      // A reconnecting EventSource resumes after the last event it received.
      const resumed = request.headers.get("last-event-id");
      if (route === "events" && resumed !== null && WATERMARK.test(resumed)) watermark = Math.max(watermark, Number(resumed));
      if (!Number.isSafeInteger(watermark)) return error(400, "Invalid catch-up watermark");
      if (route === "commits") return toResponse(await core.catchUp(watermark, allowed));
      if (route === "events") return openStream(request, watermark);
    }

    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return error(415, "Expected application/json");
    }
    const message = await readBody(request, maxBodySize);
    if (message === null) return bodyTooLarge(maxBodySize);
    let input: unknown;
    try { input = JSON.parse(new TextDecoder().decode(message)); } catch { return error(400, "Invalid JSON"); }

    if (route === "resume") {
      if (!isJsonObject(input) || Object.keys(input).length !== 1 || typeof input.clientId !== "string") {
        return error(400, "Expected { clientId }");
      }
      return toResponse(await core.resume(input.clientId, allowed));
    }
    if (route === "presence") {
      if (!isJsonObject(input) || Object.keys(input).length !== 2 || typeof input.clientId !== "string" || !("state" in input)) {
        return error(400, "Expected { clientId, state }");
      }
      return toResponse(await core.publish(input.clientId, input.state, allowed));
    }
    if (route === "clients") {
      if (!isJsonObject(input) || Object.keys(input).length !== 0) {
        return error(400, "Expected an empty registration object");
      }
      return toResponse(await core.register(allowed, request));
    }
    const reply = await core.write(route === "rejections" ? "reject" : "submit", input, allowed, watermark);
    if (reply.status !== 204 || watermark === undefined) return toResponse(reply);
    // Read only after the save, through the same authorization and queue as GET commits.
    // A policy may allow reads only on GET. Leave the writer to make that request.
    const catchUp = await core.catchUp(watermark, allowed);
    return toResponse(catchUp.status === 403 ? reply : catchUp);
  }

  /** Runs `work` in the write queue, then saves and pushes its changes in the same turn. */
  function apply<T>(work: () => Promise<T> | T): Promise<T> {
    return serialize(async () => {
      if (closing !== undefined) throw new Error(CLOSED);
      if (failed) throw new Error(STORAGE_FAILED);
      const result = Promise.resolve().then(work);
      // Work may have already committed changes before throwing. Save them before returning its result.
      await result.catch(() => {});
      if (options.persist !== undefined && !(await saved())) throw new Error("Checkpoint could not be saved");
      broadcast();
      return result;
    });
  }

  const handler = async (request: Request): Promise<Response> => {
    requests++;
    activity();
    try { return await handle(request); }
    catch (cause) { hooks.error?.(cause); return error(500, "Internal server error"); }
    finally { requests--; activity(); }
  };
  const made: SyncHandler = Object.assign(handler, {
    accept: (socket: SyncSocket, request: Request) => acceptSocket(core, socket, request),
    async reauthorize() {
      asked++;
      const answers = await Promise.allSettled([...subscribers.values()].map(({ ask }) => ask()));
      const unanswered = answers.find((answer) => answer.status === "rejected");
      if (unanswered !== undefined) throw new Error("Some connections could not be checked again", { cause: unanswered.reason });
    },
    notify: () => serialize(async () => {
      // A closed handler's persistence may be closed too; its host saves through a new handler.
      if (closing !== undefined) return;
      // Changes made outside the handler are saved before anyone sees them.
      if (!failed && options.persist !== undefined) await saved();
      if (!failed) { broadcast(); return; }
      for (const subscriber of [...subscribers.keys()]) subscriber.close();
    }),
    restore: (snapshot: unknown, restoring: { readonly user?: unknown } = {}) => serialize(async () => {
      if (closing !== undefined) throw new Error(CLOSED);
      if (failed) throw new Error(STORAGE_FAILED);
      const result = restoreServer(schema, server, snapshot, restoring.user);
      if (result === undefined) return undefined;
      // Saved with persist or saveCheckpoint, as a writer's batch is, before anyone sees it.
      if (!(await saved())) throw new Error("Checkpoint could not be saved");
      broadcast();
      return result;
    }),
    close() {
      if (closing !== undefined) return closing;
      // Refuse new work at once; let the writes already in the queue finish and save.
      closing = serialize(() => undefined);
      for (const subscriber of [...subscribers.keys()]) subscriber.close();
      for (const socket of [...sockets]) socket.end(1001, "Server closing");
      presence.clear();
      if (sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
      return closing;
    },
  });
  internals.set(made, { watch(next) { hooks = next; }, busy, apply });
  return made;
}
