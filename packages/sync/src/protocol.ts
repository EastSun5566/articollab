import { PROTOCOL_VERSION, PROTOCOL_VERSION_MESSAGE } from "./errors.ts";
import type { Reply } from "./socket-handler.ts";

/**
 * The sync protocol version this release speaks. Both transports send it in every request URL, as
 * the `articollab-protocol` query parameter: browsers cannot set headers on a WebSocket, and a
 * header on a cross-origin fetch needs a CORS preflight. Handlers also read an
 * `Articollab-Protocol` header. A request without either speaks 1, as 0.17 did.
 */
export const SYNC_PROTOCOL = 1;

/** The oldest protocol version handlers of this release still serve. */
const OLDEST_PROTOCOL = 1;

const PROTOCOL_HEADER = "articollab-protocol";
export const PROTOCOL_PARAMETER = "articollab-protocol";

const VERSION = /^[1-9][0-9]{0,8}$/;

/**
 * The answer to a request that speaks a protocol version this handler does not serve, or names
 * none it can read; undefined when it may proceed. Both carriers are read, so a forwarded or
 * proxied socket upgrade that kept either is understood.
 */
export function protocolRefusal(request: Request): Reply | undefined {
  const named = [request.headers.get(PROTOCOL_HEADER), ...new URL(request.url).searchParams.getAll(PROTOCOL_PARAMETER)]
    .filter((value) => value !== null);
  if (named.length === 0) return undefined;
  if (!named.every((value) => VERSION.test(value)) || new Set(named).size !== 1) {
    return { status: 400, body: { error: "Expected one positive integer Articollab-Protocol version" } };
  }
  const version = Number(named[0]);
  if (version >= OLDEST_PROTOCOL && version <= SYNC_PROTOCOL) return undefined;
  return { status: 409, body: { error: PROTOCOL_VERSION_MESSAGE, code: PROTOCOL_VERSION,
    protocol: { oldest: OLDEST_PROTOCOL, newest: SYNC_PROTOCOL } } };
}
