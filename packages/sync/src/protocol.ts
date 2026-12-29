import { PROTOCOL_VERSION, PROTOCOL_VERSION_MESSAGE } from "./errors.ts";
import type { Reply } from "./socket-handler.ts";

/** HTTP requests and WebSocket connections use the same wire format, including actions. */
export const SYNC_PROTOCOL = 4;
export const PROTOCOL_PARAMETER = "articollab-protocol";

const VERSION = /^[1-9][0-9]{0,8}$/;

/** A proxy can preserve either carrier. Fetch combines repeated header values with commas. */
export function protocolRefusal(headers: Headers, query: URLSearchParams): Reply | undefined {
  const header = headers.get(PROTOCOL_PARAMETER);
  const named = [...(header === null ? [] : header.split(",").map((value) => value.trim())),
    ...query.getAll(PROTOCOL_PARAMETER)];
  const version = named[0];
  if (version !== undefined && (!VERSION.test(version) || named.some((value) => value !== version))) {
    return { status: 400, body: { error: "Expected one positive integer Articollab-Protocol version" } };
  }
  if (version === String(SYNC_PROTOCOL)) return undefined;
  // Unversioned requests also come from older clients. Refuse them before reading a batch.
  return { status: 409, body: { error: PROTOCOL_VERSION_MESSAGE, code: PROTOCOL_VERSION,
    protocol: { oldest: SYNC_PROTOCOL, newest: SYNC_PROTOCOL } } };
}
