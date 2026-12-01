import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { Readable, type Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";

import { FORWARDED_HEADER } from "./forward.ts";

export interface FetchRequestOptions {
  /** Becomes the request's `signal`. */
  readonly signal?: AbortSignal;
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
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- node:stream/web and the global ReadableStream are the same class with separate typings.
    ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: "half" } : {}),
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
 * request's signal aborts when the client disconnects. A handler that throws answers 500, or ends the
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
      outgoing.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal Server Error");
    });
  };
}

/**
 * Forwards a WebSocket upgrade to the host that holds its document, at `holder`, such as
 * `http://10.0.0.5:3000`, as `host.holderOf()` returns it. It sends the upgrade request on with every
 * header as sent, cookies and `Authorization` included, then joins the two connections, so messages
 * flow both ways until either side closes. Call it from a `node:http` server's `upgrade` event,
 * instead of accepting the socket. A holder that cannot be reached is answered with 502.
 */
export function forwardUpgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer, holder: string): void {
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
  let joined = false;
  upstream.once(secure ? "secureConnect" : "connect", () => {
    joined = true;
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => {
    if (!joined && socket.writable) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  upstream.on("close", () => { if (joined) socket.destroy(); });
  socket.on("error", () => { upstream.destroy(); });
  socket.on("close", () => { upstream.destroy(); });
}
