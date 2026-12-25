import type { ClientBatch, JsonValue } from "@articollab/core";
import type { SyncSubscription, SyncTransport } from "./client.ts";
import { PROTOCOL_VERSION, syncRequestError, SyncRequestError, SyncResponseError } from "./errors.ts";
import { readRegistration, readResume } from "./http-client.ts";
import { ACCESS_PARAMETER, BASE_PROTOCOL, PROTOCOL_PARAMETER } from "./protocol.ts";
import { isJsonObject } from "@articollab/core/adapter";

/** The part of the standard `WebSocket` the transport uses. */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** `message` events carry the text in `data`. */
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
}

export interface WebSocketTransportOptions {
  /**
   * The `accept`ed socket's URL, usually `ws:` or `wss:`. A function is called before each
   * connection, for example to add a fresh token: browsers cannot set headers on a WebSocket.
   */
  readonly url: string | URL | (() => string | URL | Promise<string | URL>);
  /** Default: the global `WebSocket`. */
  readonly WebSocket?: new (url: string) => WebSocketLike;
}

/**
 * `address` naming the sync protocol the socket speaks, as a WebSocket cannot carry a header for it, and
 * asking to hear the writer's access. The rest is kept as written: re-encoding the query could change a signed token in it.
 */
function withProtocol(address: string): string {
  const hash = address.indexOf("#");
  const path = hash === -1 ? address : address.slice(0, hash);
  const separator = !path.includes("?") ? "?" : path.endsWith("?") || path.endsWith("&") ? "" : "&";
  return `${path}${separator}${ACCESS_PARAMETER}=1&${PROTOCOL_PARAMETER}=${BASE_PROTOCOL}${hash === -1 ? "" : address.slice(hash)}`;
}

/** The socket closed before a request was answered: the outcome is unknown, so the client retries. */
class SyncConnectionError extends Error {}

interface Answer { readonly status: number; readonly body?: unknown }

function expect(answer: Answer, status: number): Answer {
  if (answer.status !== status) throw syncRequestError(answer.status, answer.body);
  return answer;
}

/** Whether a close event says that the server lets this request in nowhere. */
function isRefusal(event: unknown): boolean {
  return typeof event === "object" && event !== null && "code" in event && event.code === 1008 &&
    "reason" in event && event.reason === "Forbidden";
}

/**
 * WebSocket transport for `connectSync`, served by `SyncHandler.accept`. Requests and pushes share
 * one socket, opened on first use and again after it closes. `sync.close()` closes it.
 */
export function createWebSocketTransport(options: WebSocketTransportOptions): SyncTransport {
  const { url } = options;
  // Fails now rather than on every retry.
  if (typeof url !== "function" && !URL.canParse(url)) throw new TypeError(`Invalid WebSocket URL: ${String(url)}`);
  const Socket = options.WebSocket ?? globalThis.WebSocket;
  let connecting: Promise<WebSocketLike> | undefined;
  let current: WebSocketLike | undefined;
  /** Why each socket ended, for a request that was still to be sent on it. */
  const causes = new WeakMap<WebSocketLike, unknown>();
  let closed = false;
  let nextId = 0;
  const waiting = new Map<number, { resolve(answer: Answer): void; reject(error: unknown): void }>();
  /** The latest subscription; it takes pushes only once its reply arrived, as the server sends that first. */
  let subscription: { readonly handlers: SyncSubscription; active: boolean; opened: boolean } | undefined;

  /** Ends everything the socket carried, with `cause` as the reason. */
  function lost(socket: WebSocketLike, cause: unknown): void {
    if (socket !== current) return;
    causes.set(socket, cause);
    current = undefined;
    connecting = undefined;
    for (const waiter of waiting.values()) waiter.reject(cause);
    waiting.clear();
    const ended = subscription;
    subscription = undefined;
    if (ended?.active === true) { ended.active = false; ended.handlers.onEnd(cause); }
  }
  /** A message that breaks the protocol: retrying cannot repair it. */
  function invalid(socket: WebSocketLike, message: string, cause?: unknown): void {
    lost(socket, new SyncResponseError(message, { cause }));
    try { socket.close(1002, "Protocol error"); } catch { /* Already closing. */ }
  }
  function received(socket: WebSocketLike, data: unknown): void {
    if (socket !== current) return;
    let message: unknown;
    try { message = typeof data === "string" ? JSON.parse(data) : undefined; }
    catch (cause) { invalid(socket, "Invalid message JSON", cause); return; }
    if (!isJsonObject(message)) { invalid(socket, "Expected a JSON object message"); return; }
    if ("id" in message) {
      const { id, status } = message;
      const waiter = typeof id === "number" ? waiting.get(id) : undefined;
      if (waiter === undefined || typeof id !== "number" || typeof status !== "number") { invalid(socket, "Unexpected reply"); return; }
      waiting.delete(id);
      waiter.resolve({ status, body: message.body });
      return;
    }
    // Pushes before the reply belong to a subscription this one replaced.
    const handlers = subscription?.active === true && subscription.opened ? subscription.handlers : undefined;
    switch (message.type) {
      case "commits": handlers?.onCommits(message.commits); break;
      case "presence": handlers?.onPresence?.({ clientId: message.clientId, state: message.state }); break;
      case "access": handlers?.onAccess?.({ readOnly: message.readOnly }); break;
      case "gap":
        if (handlers === undefined || subscription === undefined) break;
        subscription.active = false;
        subscription = undefined;
        handlers.onGap();
        break;
      case "ping": handlers?.onActivity(); break;
      default: invalid(socket, "Unknown message type");
    }
  }
  async function open(): Promise<WebSocketLike> {
    const address = withProtocol(String(typeof url === "function" ? await url() : url));
    if (closed) throw new SyncConnectionError("WebSocket transport is closed");
    const socket = new Socket(address);
    current = socket;
    return new Promise((resolve, reject) => {
      let opened = false, answered = false;
      socket.addEventListener("open", () => {
        opened = true;
        if (closed) socket.close(1000, "Client closed");
        resolve(socket);
      });
      socket.addEventListener("message", (event) => {
        answered = true;
        received(socket, typeof event === "object" && event !== null && "data" in event ? event.data : undefined);
      });
      socket.addEventListener("close", (event) => {
        // A host refuses a socket by closing it, before any answer. One that was in use and is refused
        // now may only have an old token, so the next one tries again with the address it gets then.
        const refused = !answered && isRefusal(event);
        const cause = refused ? new SyncRequestError(403)
          : new SyncConnectionError(opened ? "WebSocket closed" : "WebSocket could not connect");
        lost(socket, cause);
        if (!opened) reject(cause);
      });
      // A close event follows every error.
      socket.addEventListener("error", () => {});
    });
  }
  function connect(): Promise<WebSocketLike> {
    if (closed) return Promise.reject(new SyncConnectionError("WebSocket transport is closed"));
    if (connecting === undefined) {
      const attempt = open();
      connecting = attempt;
      // A failed attempt is forgotten, so the next request tries again.
      attempt.catch(() => { if (connecting === attempt) connecting = undefined; });
    }
    return connecting;
  }
  /** Sends one request on the current socket; `waiter` hears its answer as soon as the reply arrives. */
  async function send(message: Record<string, unknown>, waiter: { resolve(answer: Answer): void; reject(error: unknown): void }) {
    const socket = await connect();
    // It may have closed meanwhile; a closed WebSocket drops sends without an error.
    if (socket !== current) throw causes.get(socket) ?? new SyncConnectionError("WebSocket closed");
    const id = nextId++;
    waiting.set(id, waiter);
    try { socket.send(JSON.stringify({ id, ...message })); }
    catch (cause) { waiting.delete(id); throw new SyncConnectionError("WebSocket send failed", { cause }); }
  }
  function request(message: Record<string, unknown>): Promise<Answer> {
    return new Promise((resolve, reject) => { send(message, { resolve, reject }).catch(reject); });
  }

  return {
    async register() { return readRegistration(expect(await request({ type: "register" }), 201).body); },
    async submit(batch: ClientBatch) {
      if (batch.action === undefined) { expect(await request({ type: "submit", batch }), 204); return; }
      // Protocol 3's own message, as the socket named its protocol when it opened, maybe before the
      // first action: reopening it would clear this writer's presence for everyone.
      const answer = await request({ type: "act", batch });
      // A server of an older protocol does not know the message.
      if (answer.status === 404) throw new SyncRequestError(409, PROTOCOL_VERSION);
      expect(answer, 204);
    },
    async reject(batch: ClientBatch) { expect(await request({ type: "reject", batch }), 204); },
    async commitsSince(watermark: number) { return expect(await request({ type: "commits", since: watermark }), 200).body; },
    async resume(clientId: string) { return readResume(expect(await request({ type: "resume", clientId }), 200).body); },
    async publishPresence(clientId: string, state: JsonValue | null) {
      expect(await request({ type: "presence", clientId, state }), 204);
    },
    subscribe(watermark: number, handlers: SyncSubscription) {
      const mine = { handlers, active: true, opened: false };
      subscription = mine;
      const end = (cause: unknown) => {
        if (!mine.active) return;
        mine.active = false;
        if (subscription === mine) subscription = undefined;
        handlers.onEnd(cause);
      };
      // Handled as the reply arrives, not a microtask later: the pushes that follow it on the socket
      // can be dispatched in the same task, and must find the subscription open.
      send({ type: "subscribe", since: watermark }, {
        resolve(answer) {
          if (!mine.active) return;
          if (answer.status !== 200) { end(syncRequestError(answer.status, answer.body)); return; }
          mine.opened = true;
          handlers.onOpen();
        },
        reject: end,
      }).catch(end);
      return () => {
        if (!mine.active) return;
        mine.active = false;
        if (subscription === mine) subscription = undefined;
        // The server opens only the latest subscribe, so this also cancels one still waiting.
        if (current !== undefined && !closed) void request({ type: "unsubscribe" }).catch(() => {});
      };
    },
    close() {
      if (closed) return;
      closed = true;
      const socket = current;
      if (socket !== undefined) {
        lost(socket, new SyncConnectionError("WebSocket transport is closed"));
        try { socket.close(1000, "Client closed"); } catch { /* Already closing. */ }
      }
    },
  };
}
