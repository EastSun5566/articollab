import type { ServerCommit } from "@articollab/core";
import { PROTOCOL_VERSION, PROTOCOL_VERSION_MESSAGE } from "./errors.ts";
import type { Reply } from "./socket-handler.ts";

/**
 * The newest sync protocol version, which handlers of this release serve. Both transports name the
 * one they speak in every request URL, as the `articollab-protocol` query parameter: browsers cannot
 * set headers on a WebSocket, and a header on a cross-origin fetch needs a CORS preflight. Handlers
 * also read an `Articollab-Protocol` header. A request without either speaks 1, as 0.18 and earlier
 * did. Protocol 2 adds `reason` to commits. Protocol 3 adds `action` to batches; only submitting one
 * speaks it, so that a client without actions works with servers of 0.19 and 0.20.
 */
export const SYNC_PROTOCOL = 3;

/** The protocol version of every request but the submission of an action. */
export const BASE_PROTOCOL = 2;

/** The oldest protocol version handlers of this release still serve. */
const OLDEST_PROTOCOL = 1;

const PROTOCOL_HEADER = "articollab-protocol";
export const PROTOCOL_PARAMETER = "articollab-protocol";
/**
 * Asks to hear the writer's access: catch-up then answers `{ commits, readOnly }`, and subscriptions
 * push `access` events. Handlers of 0.23 and earlier ignore it and answer the commits alone.
 */
export const ACCESS_PARAMETER = "articollab-access";

const VERSION = /^[1-9][0-9]{0,8}$/;

/** Whether the client asked to hear its access. */
export function wantsAccess(request: Request): boolean {
  return new URL(request.url).searchParams.has(ACCESS_PARAMETER);
}

/** The commits as a client of `protocol` can decode them: protocol 1 refuses a commit with a reason. */
export function commitsFor(protocol: number, commits: readonly ServerCommit[]): readonly ServerCommit[] {
  if (protocol >= 2 || !commits.some((commit) => commit.reason !== undefined)) return commits;
  return commits.map(({ reason: _reason, ...commit }) => commit);
}

/**
 * The protocol version a request speaks, or the answer to one that speaks a version this handler
 * does not serve or names none it can read. Both carriers are read, so a forwarded or
 * proxied socket upgrade that kept either is understood. Fetch joins a repeated header with ", ",
 * so the header's value is split back into the versions it names.
 */
export function requestProtocol(request: Request): { readonly protocol: number } | { readonly refused: Reply } {
  const header = request.headers.get(PROTOCOL_HEADER);
  const named = [...(header === null ? [] : header.split(",").map((value) => value.trim())),
    ...new URL(request.url).searchParams.getAll(PROTOCOL_PARAMETER)];
  if (named.length === 0) return { protocol: 1 };
  if (!named.every((value) => VERSION.test(value)) || new Set(named).size !== 1) {
    return { refused: { status: 400, body: { error: "Expected one positive integer Articollab-Protocol version" } } };
  }
  const protocol = Number(named[0]);
  if (protocol >= OLDEST_PROTOCOL && protocol <= SYNC_PROTOCOL) return { protocol };
  return { refused: { status: 409, body: { error: PROTOCOL_VERSION_MESSAGE, code: PROTOCOL_VERSION,
    protocol: { oldest: OLDEST_PROTOCOL, newest: SYNC_PROTOCOL } } } };
}
