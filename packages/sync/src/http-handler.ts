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
import { SCHEMA_VERSION, SCHEMA_VERSION_MESSAGE, WATERMARK_AHEAD, WATERMARK_AHEAD_MESSAGE } from "./errors.ts";
import { bodyTooLarge, DEFAULT_MAX_BODY_SIZE, readBody } from "./http-body.ts";
import { commitsFor, requestProtocol } from "./protocol.ts";
import { restoreServer } from "./restore.ts";
import {
  acceptSocket,
  DEFAULT_MAX_SOCKETS,
  failure,
  type Allow,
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
 */
export type SyncAuthorization<U = undefined> = false | { readonly user: U } | (undefined extends U ? true : never);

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
   * says who sent it. It finishes before a batch enters the write queue.
   */
  readonly authorize?: (
    request: Request,
    context: { readonly action: SyncAction; readonly clientId?: string }
  ) => SyncAuthorization<U> | Promise<SyncAuthorization<U>>;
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
function sender(schema: DocumentSchema<SchemaShape>, answer: SyncAuthorization<unknown>): { readonly user: unknown } | undefined {
  if (!answer) return undefined;
  const user = answer === true ? undefined : answer.user;
  checkUser(schema, user);
  return { user };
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
  const maxEventStreams = integerOption(options.maxEventStreams ?? 1000, "maxEventStreams", 0);
  const maxSockets = integerOption(options.maxSockets ?? DEFAULT_MAX_SOCKETS, "maxSockets", 0);
  const presenceTtl = options.presence === undefined ? 0 : integerOption(options.presence.ttl ?? 30_000, "presence.ttl", 1);
  /** Writers' current presence, in memory only, with the socket that sent it, if any. */
  const presence = new Map<string, { readonly state: JsonValue; readonly owner: PresenceOwner | undefined; expiresAt: number }>();
  let sweeper: ReturnType<typeof setInterval> | undefined;
  const encoder = new TextEncoder();
  /** Open event streams and subscribed sockets. */
  const subscribers = new Set<Subscriber>();
  const sockets = new Set<{ end(code: number, reason: string): void }>();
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
  let writes: { readonly kind: "submit" | "reject"; readonly batch: ClientBatch<DocumentOperation<S>>; readonly user: unknown; readonly resolve: (reply: Reply) => void }[] = [];
  /**
   * Applies every write that arrived before this group started, then saves once and pushes: writes
   * that arrive while a save runs share the next one. Runs in the queue, so reads see only saved commits.
   */
  async function applyWrites(): Promise<void> {
    const group = writes;
    writes = [];
    const replies: Reply[] = [];
    try {
      /** Writes whose commits the save must store. */
      const unsaved: number[] = [];
      for (const { kind, batch, user } of group) {
        if (failed) { replies.push(failure(503, STORAGE_FAILED)); continue; }
        try {
          const { replayed } = kind === "reject" ? server.reject(batch) : server.receive(batch, { user });
          if (!replayed) unsaved.push(replies.length);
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
      for (const subscriber of [...subscribers]) subscriber.close();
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
    if (subscriber.push({ type: "commits", commits: commitsFor(subscriber.protocol, commits), last: last.serverSeq })) subscriber.sent = last.serverSeq;
    // Finish after the queued frames so the client can catch up from what it received.
    else subscriber.close();
  }
  function broadcast(): void {
    for (const subscriber of [...subscribers]) deliver(subscriber);
  }
  function broadcastPresence(clientId: string, state: JsonValue | null): void {
    for (const subscriber of [...subscribers]) {
      if (!subscriber.push({ type: "presence", clientId, state })) subscriber.close();
    }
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
      return async (action, clientId) => authorize === undefined ? { user: undefined } :
        sender(schema, await authorize(request, clientId === undefined ? { action } : { action, clientId }));
    },
    async register(allowed, request) {
      if (await allowed("register") === undefined) return failure(403, "Forbidden");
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
        return { status: 201, body: { clientId, snapshot: server.snapshot() } };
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
    async write(kind, input, allowed) {
      let batch: ClientBatch<DocumentOperation<S>>;
      try { batch = decodeClientBatch(schema, input); } catch { return failure(400, "Invalid batch"); }
      const writer = await allowed(kind, batch.clientId);
      if (writer === undefined) return failure(403, "Forbidden");
      const { user } = writer;
      if (closing !== undefined) return failure(503, CLOSED);
      return new Promise<Reply>((resolve) => {
        writes.push({ kind, batch, user, resolve });
        // The first write of a group queues it; the rest join until it starts.
        if (writes.length === 1) void serialize(applyWrites);
      });
    },
    async catchUp(watermark, protocol, allowed) {
      if (await allowed("catchUp") === undefined) return failure(403, "Forbidden");
      return admit(() => {
        if (failed) return failure(503, STORAGE_FAILED);
        // Read inside the queue: a write that is still saving cannot have its commit served.
        const refused = checkWatermark(watermark);
        if (refused !== undefined) return refused;
        const commits = server.commitsSince(watermark);
        return { status: 200, body: commits === null ? null : commitsFor(protocol, commits) };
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
    async subscribe(watermark, allowed, create) {
      if (await allowed("catchUp") === undefined) return failure(403, "Forbidden");
      return serialize(() => {
        if (failed) return failure(503, STORAGE_FAILED);
        if (closing !== undefined) return failure(503, CLOSED);
        // Admission and creation share this queue, so concurrent subscribes cannot exceed the limit.
        if (subscribers.size >= maxEventStreams) return failure(503, "Too many event streams");
        const refused = checkWatermark(watermark);
        if (refused !== undefined) return refused;
        const subscriber = create();
        if (subscriber.closed) return undefined;
        subscribers.add(subscriber);
        activity();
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
    drop(subscriber) { subscribers.delete(subscriber); activity(); },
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
  async function openStream(request: Request, watermark: number, protocol: number, allowed: Allow): Promise<Response> {
    let response: Response | undefined;
    const refused = await core.subscribe(watermark, allowed, () => {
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
        protocol,
        get closed() { return !open; },
        push: (event) => send(eventFrame(event)),
        close() {
          if (!open) return;
          open = false;
          subscribers.delete(stream);
          activity();
          if (heartbeat !== undefined) clearInterval(heartbeat);
          request.signal.removeEventListener("abort", onAbort);
          try { controller?.close(); } catch { /* The reader already went away. */ }
        },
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
    const spoken = requestProtocol(request);
    if ("refused" in spoken) return toResponse(spoken.refused);
    const { protocol } = spoken;
    if (failed) return error(503, STORAGE_FAILED);
    if (closing !== undefined) return error(503, CLOSED);
    const url = new URL(request.url);
    const route = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    const method = routeMethod(route);
    if (method === undefined || (route === "rejections" && options.allowRejections !== true) ||
      (route === "presence" && options.presence === undefined)) {
      return error(404, "Unknown route");
    }
    if (request.method !== method) return error(405, "Method not allowed", { Allow: method });
    const allowed = core.allow(request);

    if (route === "commits" || route === "events") {
      const since = url.searchParams.getAll("since");
      if (since.length !== 1 || !WATERMARK.test(since[0]!)) return error(400, "Expected one non-negative decimal watermark");
      let watermark = Number(since[0]);
      // A reconnecting EventSource resumes after the last event it received.
      const resumed = request.headers.get("last-event-id");
      if (route === "events" && resumed !== null && WATERMARK.test(resumed)) watermark = Math.max(watermark, Number(resumed));
      if (!Number.isSafeInteger(watermark)) return error(400, "Invalid catch-up watermark");
      return route === "commits" ? toResponse(await core.catchUp(watermark, protocol, allowed)) : openStream(request, watermark, protocol, allowed);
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
    return toResponse(await core.write(route === "rejections" ? "reject" : "submit", input, allowed));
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
    notify: () => serialize(async () => {
      // A closed handler's persistence may be closed too; its host saves through a new handler.
      if (closing !== undefined) return;
      // Changes made outside the handler are saved before anyone sees them.
      if (!failed && options.persist !== undefined) await saved();
      if (!failed) { broadcast(); return; }
      for (const subscriber of [...subscribers]) subscriber.close();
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
      for (const subscriber of [...subscribers]) subscriber.close();
      for (const socket of [...sockets]) socket.end(1001, "Server closing");
      presence.clear();
      if (sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
      return closing;
    },
  });
  internals.set(made, { watch(next) { hooks = next; }, busy, apply });
  return made;
}
