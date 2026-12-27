import type { ServerCommit, JsonValue } from "@articollab/core";
import { isJsonObject } from "@articollab/core/adapter";
import type { SyncAction } from "./http-handler.ts";
import { requestProtocol, wantsAccess } from "./protocol.ts";

export const DEFAULT_MAX_SOCKETS = 1000;

/** The part of a server-side WebSocket that `SyncHandler.accept` uses; `ws` and Deno sockets fit as they are. */
export interface SyncSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  /** Bytes queued but not yet sent, where the runtime reports it; past 4 MiB the socket is closed with 1013. */
  readonly bufferedAmount?: number;
}

/** One socket accepted by `SyncHandler.accept`. */
export interface SyncConnection {
  /** Handles one received message: text, or the same text as UTF-8 bytes. */
  message(data: string | ArrayBuffer | ArrayBufferView): void;
  /** The socket closed: ends its subscription and clears the presence states it sent. */
  close(): void;
}

/** Something a subscriber receives, formatted by its transport. */
export type PushEvent =
  | { readonly type: "commits"; readonly commits: readonly ServerCommit[]; readonly last: number }
  | { readonly type: "presence"; readonly clientId: string; readonly state: JsonValue | null }
  | { readonly type: "access"; readonly readOnly: boolean }
  | { readonly type: "gap" }
  | { readonly type: "ping" };

/** An event stream or a subscribed socket. */
export interface Subscriber {
  /** The last server sequence pushed. */
  sent: number;
  /** The sync protocol version it speaks. */
  readonly protocol: number;
  /** Whether it takes `access` events. */
  readonly hearsAccess: boolean;
  readonly closed: boolean;
  /** Returns false when it cannot take more; the caller then closes it. */
  push(event: PushEvent): boolean;
  close(): void;
  /** Ends it because its writer may no longer read, so that the client connects again and hears that. */
  refuse(): void;
}

/** A transport-neutral answer: an HTTP response, or a socket reply. */
export interface Reply {
  readonly status: number;
  readonly body?: unknown;
}

/** Resolves to who sent the request, or to undefined when it is refused. */
type Allow = (action: SyncAction, clientId?: string) => Promise<{ readonly user: unknown; readonly readOnly: boolean } | undefined>;

/** The socket that published a presence state, and whether it can still publish. */
export interface PresenceOwner {
  readonly active: boolean;
}

export const failure = (status: number, message: string): Reply => ({ status, body: { error: message } });

/** What `createSyncHandler` shares between its HTTP routes and its sockets. */
export interface SyncCore {
  readonly maxMessageSize: number;
  readonly heartbeatInterval: number;
  readonly maxBufferedBytes: number;
  readonly rejections: boolean;
  readonly presence: boolean;
  /** Why sockets are refused now: checkpoint storage failed, or the handler closed. */
  readonly unavailable: { readonly code: number; readonly reason: string } | undefined;
  /** Binds `authorize` to a request. */
  allow(request: Request): Allow;
  /** Tells the host about an unexpected error while serving a message. */
  report(cause: unknown): void;
  /** Opens a writer session for `request`, then records it with `registered`. */
  register(allow: Allow, request: Request): Promise<Reply>;
  write(kind: "submit" | "reject", input: unknown, allow: Allow, watermark?: number): Promise<Reply>;
  /** The commits after `watermark`; with `access`, and whether the writer may only read them. */
  catchUp(watermark: number, protocol: number, allow: Allow, access: boolean): Promise<Reply>;
  /** The current snapshot and how far the server got with `clientId`'s batches, after a history gap. */
  resume(clientId: string, allow: Allow): Promise<Reply>;
  publish(clientId: string, state: unknown, allow: Allow, owner?: PresenceOwner): Promise<Reply>;
  /** Admits the subscriber `create` makes for `request`; an error reply, or undefined once it is receiving. */
  subscribe(watermark: number, request: Request, create: () => Subscriber): Promise<Reply | undefined>;
  /** Removes a closed subscriber. */
  drop(subscriber: Subscriber): void;
  /** Clears the presence states `owner` sent that no one has sent since. */
  release(owner: PresenceOwner): void;
  /** Tracks a socket until it closes. Returns its untrack function, or undefined at capacity. */
  track(socket: { end(code: number, reason: string): void }): (() => void) | undefined;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Serves one socket with the same operations as the HTTP routes. */
export function acceptSocket(core: SyncCore, socket: SyncSocket, request: Request): SyncConnection {
  const allowed = core.allow(request);
  /** Every request gets this answer when the socket speaks a protocol the handler does not serve. */
  const spoken = requestProtocol(request);
  const refused = "refused" in spoken ? spoken.refused : undefined;
  const protocol = "refused" in spoken ? 0 : spoken.protocol; // Unused when refused.
  const hearsAccess = wantsAccess(request);
  /** Identifies this socket as the sender of presence states. */
  let open = true;
  const owner: PresenceOwner = { get active() { return open; } };
  let subscriber: Subscriber | undefined;
  /** Bumped by every subscribe and unsubscribe, so only the latest subscribe opens. */
  let generation = 0;

  function end(): void {
    if (!open) return;
    open = false;
    if (untrack === undefined) return;
    untrack();
    subscriber?.close();
    core.release(owner);
  }
  function shut(code: number, reason: string): void {
    if (!open) return;
    end();
    try { socket.close(code, reason); } catch { /* Already closing. */ }
  }
  function send(value: unknown): boolean {
    if (!open) return false;
    if ((socket.bufferedAmount ?? 0) > core.maxBufferedBytes) { shut(1013, "Send queue full"); return false; }
    try { socket.send(JSON.stringify(value)); return true; }
    catch { shut(1011, "Send failed"); return false; }
  }
  const unavailable = core.unavailable;
  const untrack = unavailable === undefined ? core.track({ end: shut }) : undefined;
  if (unavailable !== undefined) shut(unavailable.code, unavailable.reason);
  else if (untrack === undefined) shut(1013, "Too many sockets");

  function subscription(watermark: number, live: boolean): Subscriber {
    let active = live;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const created: Subscriber = {
      sent: watermark,
      protocol,
      hearsAccess,
      get closed() { return !active; },
      push(event) {
        if (!active) return false;
        return send(event.type === "commits" ? { type: "commits", commits: event.commits } : event);
      },
      close() {
        if (!active) return;
        active = false;
        if (heartbeat !== undefined) clearInterval(heartbeat);
        if (subscriber === created) subscriber = undefined;
        core.drop(created);
      },
      refuse() { shut(1008, "Forbidden"); },
    };
    if (!live) return created;
    subscriber = created;
    if (core.heartbeatInterval > 0) heartbeat = setInterval(() => { created.push({ type: "ping" }); }, core.heartbeatInterval);
    return created;
  }

  async function handle(input: Record<string, unknown>, id: number): Promise<Reply | undefined> {
    const size = Object.keys(input).length;
    switch (input.type) {
      case "register":
        return size === 2 ? core.register(allowed, request) : failure(400, "Expected { id, type }");
      case "submit":
      case "act": // A batch with an action, from protocol 3 on: older servers do not know the message.
      case "reject":
        if (input.type === "reject" && !core.rejections) return failure(404, "Unknown message type");
        return size === 3 && "batch" in input ? core.write(input.type === "reject" ? "reject" : "submit", input.batch, allowed) : failure(400, "Expected { id, type, batch }");
      case "commits":
        return size === 3 && isNonNegativeInteger(input.since) ? core.catchUp(input.since, protocol, allowed, hearsAccess) : failure(400, "Expected { id, type, since }");
      case "resume":
        return size === 3 && typeof input.clientId === "string" ? core.resume(input.clientId, allowed) : failure(400, "Expected { id, type, clientId }");
      case "subscribe": {
        if (size !== 3 || !isNonNegativeInteger(input.since)) return failure(400, "Expected { id, type, since }");
        const since = input.since;
        const mine = ++generation;
        subscriber?.close();
        let opened = false;
        const reply = await core.subscribe(since, request, () => {
          const created = subscription(since, open && mine === generation);
          // The reply goes before any push, as an event stream's headers do.
          if (!created.closed) opened = send({ id, status: 200 });
          return created;
        });
        // A later subscribe or unsubscribe replaced this one before it opened.
        return reply ?? (opened ? undefined : { status: 204 });
      }
      case "unsubscribe":
        if (size !== 2) return failure(400, "Expected { id, type }");
        generation++;
        subscriber?.close();
        return { status: 204 };
      case "presence": {
        if (!core.presence) return failure(404, "Unknown message type");
        if (size !== 4 || typeof input.clientId !== "string" || !("state" in input)) {
          return failure(400, "Expected { id, type, clientId, state }");
        }
        return core.publish(input.clientId, input.state, allowed, owner);
      }
      default:
        return failure(404, "Unknown message type");
    }
  }

  return {
    message(data) {
      if (!open) return;
      if (core.unavailable !== undefined) { shut(core.unavailable.code, core.unavailable.reason); return; }
      const limit = core.maxMessageSize;
      let text: string;
      if (typeof data === "string") {
        // UTF-16 length is a lower bound on UTF-8 bytes, and a third of an upper bound.
        if (data.length > limit || (data.length * 3 > limit && encoder.encode(data).byteLength > limit)) {
          shut(1009, "Message too large");
          return;
        }
        text = data;
      } else {
        const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        if (bytes.byteLength > limit) { shut(1009, "Message too large"); return; }
        try { text = decoder.decode(bytes); } catch { shut(1007, "Expected UTF-8 text"); return; }
      }
      let input: unknown;
      try { input = JSON.parse(text); } catch { shut(1008, "Expected a JSON message"); return; }
      if (!isJsonObject(input) || !isNonNegativeInteger(input.id) || typeof input.type !== "string") {
        shut(1008, "Expected { id, type }");
        return;
      }
      const id = input.id;
      if (refused !== undefined) { send({ id, ...refused }); return; }
      void handle(input, id).then(
        (reply) => { if (reply !== undefined) send({ id, ...reply }); },
        (cause: unknown) => { core.report(cause); send({ id, ...failure(500, "Internal server error") }); }
      );
    },
    close: end,
  };
}
