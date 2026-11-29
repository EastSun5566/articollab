import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

/**
 * Runs a Fetch API handler, such as Articollab's sync host, under node:http. It streams responses,
 * which event streams need, and aborts the request when the client goes away. Frameworks such as
 * Hono do this for you.
 */
export function toNodeListener(handle: (request: Request) => Promise<Response>) {
  return (incoming: IncomingMessage, outgoing: ServerResponse): void => {
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    const disconnected = new AbortController();
    outgoing.once("close", () => { disconnected.abort(); });
    const request = new Request(new URL(incoming.url ?? "/", "http://localhost"), {
      method: incoming.method ?? "GET",
      signal: disconnected.signal,
      headers: Object.entries(incoming.headers).flatMap(([name, header]) =>
        header === undefined ? [] : (Array.isArray(header) ? header : [header]).map((entry): [string, string] => [name, entry])),
      // node:stream/web's ReadableStream and the global one are the same class with separate typings.
      ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
    });
    void handle(request).then(async (response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.flushHeaders();
      if (response.body === null) { outgoing.end(); return; }
      for await (const chunk of response.body) {
        if (outgoing.destroyed) break;
        if (!outgoing.write(chunk)) await once(outgoing, "drain", { signal: disconnected.signal });
      }
      outgoing.end();
    }).catch(() => { outgoing.destroy(); });
  };
}
