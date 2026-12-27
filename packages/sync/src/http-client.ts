import type { ClientBatch, JsonValue } from "@articollab/core";
import { isJsonObject } from "@articollab/core/adapter";
import type { SyncSubscription, SyncTransport } from "./client.ts";
import { syncRequestError, SyncResponseError } from "./errors.ts";
import { ACCESS_PARAMETER, BASE_PROTOCOL, PROTOCOL_PARAMETER, SYNC_PROTOCOL } from "./protocol.ts";
import { readServerSentEvents } from "./sse.ts";

export interface HttpTransportOptions {
  /** Base URL of the sync handler; `clients`, `batches`, `rejections`, `commits`, `events`, `presence` and `resume` resolve under it. */
  readonly url: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  /** Extra request headers, such as authorization, read before every request. */
  readonly headers?: () => HeadersInit | Promise<HeadersInit>;
}

/** Checks a resume answer, from either transport. */
export function readResume(input: unknown): { readonly snapshot: unknown; readonly lastSeq: number } {
  if (!isJsonObject(input) || !("snapshot" in input) || typeof input.lastSeq !== "number" ||
    !Number.isSafeInteger(input.lastSeq) || input.lastSeq < 0) {
    throw new SyncResponseError("Invalid resume response");
  }
  return { snapshot: input.snapshot, lastSeq: input.lastSeq };
}

/** Checks a registration answer, from either transport. */
export function readRegistration(input: unknown): { readonly clientId: string; readonly snapshot: unknown; readonly readOnly: boolean } {
  if (!isJsonObject(input) || typeof input.clientId !== "string" || !("snapshot" in input)) {
    throw new SyncResponseError("Invalid registration response");
  }
  return { clientId: input.clientId, snapshot: input.snapshot, readOnly: input.readOnly === true };
}

function parse(message: string, what: string): unknown {
  try { return JSON.parse(message); }
  catch (cause) { throw new SyncResponseError(`Invalid ${what} JSON`, { cause }); }
}

/** A proxy can return an empty or non-JSON error body. Keep its status in either case. */
function readRequestError(status: number, message: string) {
  let body: unknown;
  if (status === 409 || status === 403) {
    try { body = JSON.parse(message); } catch { /* No structured diagnostic. */ }
  }
  return syncRequestError(status, body);
}

/** HTTP transport for `connectSync`, matching the routes of `createSyncHandler`. */
export function createHttpTransport(options: HttpTransportOptions): SyncTransport {
  const base = new URL(options.url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  // Read once: a native fetch must not be called as a method of the options object.
  const fetch = options.fetch ?? globalThis.fetch;
  /**
   * A route's URL, naming the sync protocol the request speaks. A query parameter rather than a header:
   * browsers send a header of their own only after a CORS preflight the server may not allow.
   */
  const address = (path: string, protocol = BASE_PROTOCOL) => {
    const url = new URL(path, base);
    url.searchParams.append(PROTOCOL_PARAMETER, String(protocol));
    return url;
  };

  async function request(path: string, init: RequestInit = {}, protocol?: number) {
    const headers = new Headers(await options.headers?.());
    new Headers(init.headers).forEach((value, name) => { headers.set(name, value); });
    const response = await fetch(address(path, protocol), { ...init, headers });
    return { status: response.status, message: await response.text() };
  }
  const post = (path: string, body: unknown, protocol?: number) =>
    request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, protocol);

  function expect(reply: { status: number; message: string }, status: number): string {
    if (reply.status !== status) throw readRequestError(reply.status, reply.message);
    return reply.message;
  }

  return {
    async register() { return readRegistration(parse(expect(await post("clients", {}), 201), "registration")); },
    async submit(batch: ClientBatch, watermark?: number) {
      const path = watermark === undefined ? "batches" : `batches?since=${watermark}`;
      const reply = await post(path, batch, batch.action === undefined ? undefined : SYNC_PROTOCOL);
      if (watermark === undefined || reply.status === 204) {
        expect(reply, 204);
        return undefined;
      }
      const input = parse(expect(reply, 200), "catch-up");
      if (!isJsonObject(input) || typeof input.readOnly !== "boolean" || !("commits" in input)) {
        throw new SyncResponseError("Invalid submission response");
      }
      return { commits: input.commits, readOnly: input.readOnly };
    },
    async reject(batch: ClientBatch) { expect(await post("rejections", batch), 204); },
    async publishPresence(clientId: string, state: JsonValue | null) { expect(await post("presence", { clientId, state }), 204); },
    async commitsSince(watermark: number) {
      return parse(expect(await request(`commits?since=${watermark}&${ACCESS_PARAMETER}=1`), 200), "catch-up");
    },
    async resume(clientId: string) { return readResume(parse(expect(await post("resume", { clientId }), 200), "resume")); },
    subscribe(watermark: number, handlers: SyncSubscription) {
      const abort = new AbortController();
      void (async () => {
        const headers = new Headers(await options.headers?.());
        headers.set("Accept", "text/event-stream");
        const response = await fetch(address(`events?since=${watermark}&${ACCESS_PARAMETER}=1`), { headers, signal: abort.signal });
        if (response.status !== 200 || response.body === null) {
          throw readRequestError(response.status, await response.text());
        }
        handlers.onOpen();
        await readServerSentEvents(response.body, (event) => {
          if (event.type === "commits") handlers.onCommits(parse(event.data, "pushed commit"));
          else if (event.type === "presence") handlers.onPresence?.(parse(event.data, "presence"));
          else if (event.type === "access") handlers.onAccess?.(parse(event.data, "access"));
          else if (event.type === "gap") handlers.onGap();
        }, () => { if (!abort.signal.aborted) handlers.onActivity(); });
        if (!abort.signal.aborted) handlers.onEnd();
      })().catch((cause: unknown) => { if (!abort.signal.aborted) handlers.onEnd(cause); });
      return () => { abort.abort(); };
    },
  };
}
