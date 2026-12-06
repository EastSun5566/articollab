import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";

import { FORWARDED_HEADER } from "./forward.ts";

export interface FetchRequestOptions {
  /** Becomes the request's `signal`. */
  readonly signal?: AbortSignal;
}

/** Lets a handler stop reading while the HTTP response can still use the connection. */
function requestBody(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<unknown, unknown> = incoming.iterator({ destroyOnReturn: false });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done === true) controller.close();
      else if (value instanceof Uint8Array) controller.enqueue(value);
      else controller.error(new TypeError("Expected request body bytes"));
    },
    async cancel() { await chunks.return?.(); },
  }, { highWaterMark: 0 });
}

/**
 * Builds a Fetch API `Request` from a `node:http` request, with every header as sent. The URL takes its
 * host from the `Host` header, which the client chooses, so do not authorize by it; without a usable
 * one it is `localhost`. The body streams in for methods other than GET and HEAD. Give a WebSocket
 * upgrade request to `accept` this way, so `authorize` sees its cookies and other headers.
 */
export function toFetchRequest(incoming: IncomingMessage, options: FetchRequestOptions = {}): Request {
  const method = incoming.method ?? "GET";
  const headers = new Headers();
  for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]!;
    if (!name.startsWith(":")) headers.append(name, incoming.rawHeaders[index + 1]!); // HTTP/2 pseudo-headers
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(requestUrl(incoming), {
    method,
    headers,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(hasBody ? { body: requestBody(incoming), duplex: "half" } : {}),
  });
}

function requestUrl(incoming: IncomingMessage): URL {
  // Appended rather than resolved, so a path such as //other/x stays a path.
  const path = incoming.url?.startsWith("/") === true ? incoming.url : "/";
  const scheme = "encrypted" in incoming.socket && incoming.socket.encrypted === true ? "https" : "http";
  const host = incoming.headers.host;
  // A Host with a path, query, fragment or user part would change the URL's path, so it is not used.
  if (host !== undefined && /^[^/?#@\\\s]+$/.test(host)) {
    try { return new URL(`${scheme}://${host}${path}`); } catch { /* An invalid host name. */ }
  }
  return new URL(`${scheme}://localhost${path}`);
}

/**
 * Serves a Fetch API handler, such as a sync handler or host, as a `node:http` request listener. The
 * response streams as the handler produces it, waiting while the connection is backed up, and the
 * request's signal aborts when the client disconnects. A response to an unfinished request closes
 * the connection after the response. A handler that throws answers 500, or ends the
 * connection once the response has started.
 */
export function toNodeListener(
  handle: (request: Request) => Response | Promise<Response>,
): (incoming: IncomingMessage, outgoing: ServerResponse) => void {
  return (incoming, outgoing) => {
    const disconnected = new AbortController();
    outgoing.once("close", () => { disconnected.abort(); });
    void (async () => {
      const response = await handle(toFetchRequest(incoming, { signal: disconnected.signal }));
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of response.headers) if (name !== "set-cookie") headers[name] = value;
      // A handler or upstream may answer before the rest of the request reaches this socket.
      if (!incoming.complete) headers.connection = "close";
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) headers["set-cookie"] = cookies;
      outgoing.writeHead(response.status, headers);
      outgoing.flushHeaders();
      if (response.body === null) { outgoing.end(); return; }
      for await (const chunk of response.body) {
        if (outgoing.destroyed) break;
        if (!outgoing.write(chunk)) await once(outgoing, "drain", { signal: disconnected.signal });
      }
      outgoing.end();
    })().catch(() => {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) { outgoing.destroy(); return; }
      if (!incoming.complete) outgoing.setHeader("Connection", "close");
      outgoing.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal Server Error");
    });
  };
}

export interface ForwardUpgradeOptions {
  /**
   * Milliseconds to wait for the holder to start answering, from connecting until its first bytes, 10
   * seconds by default. Then the upgrade is answered with 502. Once the holder answers, no time limit
   * applies.
   */
  readonly timeout?: number;
}

/**
 * Forwards a WebSocket upgrade to the host that holds its document, at `holder`, such as
 * `http://10.0.0.5:3000`, as `host.holderOf()` returns it. It sends the upgrade request on with every
 * header as sent, cookies and `Authorization` included, then joins the two connections, so messages
 * flow both ways until either side closes. Call it from a `node:http` server's `upgrade` event,
 * instead of accepting the socket. A holder that cannot be reached, closes before answering or does
 * not answer within `timeout` is answered with 502.
 */
export function forwardUpgrade(
  incoming: IncomingMessage, socket: Duplex, head: Buffer, holder: string, options: ForwardUpgradeOptions = {},
): void {
  const timeout = options.timeout ?? 10_000;
  if (typeof timeout !== "number" || !(timeout > 0)) throw new RangeError("timeout must be a positive number");
  const target = new URL(holder);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const port = Number(target.port === "" ? (secure ? 443 : 80) : target.port);
  const upstream = secure
    ? tlsConnect({ host: target.hostname, port, servername: target.hostname })
    : netConnect({ host: target.hostname, port });
  const lines = [`${incoming.method ?? "GET"} ${incoming.url ?? "/"} HTTP/1.1`];
  for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]!, lower = name.toLowerCase();
    if (lower === FORWARDED_HEADER || name.startsWith(":")) continue;
    lines.push(`${name}: ${lower === "host" ? target.host : incoming.rawHeaders[index + 1]!}`);
  }
  lines.push(`${FORWARDED_HEADER}: 1`);
  // "waiting" until the holder's first bytes, then "joined"; "done" once either side is finished.
  let state: "waiting" | "joined" | "done" = "waiting";
  /** Ends a forward the holder never answered, with 502 when the client can still hear it. */
  const fail = () => {
    if (state !== "waiting") return;
    state = "done";
    clearTimeout(timer);
    socket.unpipe(upstream);
    upstream.destroy();
    if (socket.writable) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  };
  const timer = setTimeout(fail, timeout);
  upstream.once(secure ? "secureConnect" : "connect", () => {
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.once("data", (chunk: Buffer) => {
      if (state !== "waiting") return;
      state = "joined";
      clearTimeout(timer);
      socket.write(chunk);
      upstream.pipe(socket);
    });
  });
  upstream.on("error", () => { if (state === "waiting") fail(); else socket.destroy(); });
  upstream.on("close", () => {
    if (state === "waiting") fail();
    else if (state === "joined") { state = "done"; socket.destroy(); }
  });
  const finish = () => {
    if (state === "waiting") { state = "done"; clearTimeout(timer); }
    upstream.destroy();
  };
  socket.on("error", finish);
  socket.on("close", finish);
}
