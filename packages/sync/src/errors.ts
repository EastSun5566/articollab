import { isJsonObject } from "@articollab/core/adapter";

export const WATERMARK_AHEAD = "watermark_ahead";
export const WATERMARK_AHEAD_MESSAGE = "Catch-up watermark is ahead of the server";
export const SCHEMA_VERSION = "schema_version";
export const SCHEMA_VERSION_MESSAGE = "The batch was made under another schema version than the server's";
export const PROTOCOL_VERSION = "protocol_version";
export const PROTOCOL_VERSION_MESSAGE = "The client speaks a sync protocol version the server does not serve";
export const HISTORY_GAP = "history_gap";
export const HISTORY_GAP_MESSAGE = "The server no longer has every commit since the writer's last one";
export const READ_ONLY = "read_only";
export const READ_ONLY_MESSAGE = "This writer may only read the document";

/** The diagnostics a sync server names in a 409 answer, or a 403 one for `"read_only"`. */
export type SyncErrorCode = typeof WATERMARK_AHEAD | typeof SCHEMA_VERSION | typeof PROTOCOL_VERSION | typeof HISTORY_GAP | typeof READ_ONLY;

const MESSAGES: Readonly<Record<SyncErrorCode, string>> = {
  [WATERMARK_AHEAD]: WATERMARK_AHEAD_MESSAGE,
  [SCHEMA_VERSION]: SCHEMA_VERSION_MESSAGE,
  [PROTOCOL_VERSION]: PROTOCOL_VERSION_MESSAGE,
  [HISTORY_GAP]: HISTORY_GAP_MESSAGE,
  [READ_ONLY]: READ_ONLY_MESSAGE,
};

const isSyncErrorCode = (value: unknown): value is SyncErrorCode => typeof value === "string" && Object.hasOwn(MESSAGES, value);

/** A sync request answered with an unexpected status, over HTTP or a WebSocket. */
export class SyncRequestError extends Error {
  readonly status: number;
  /** Timeouts, rate limits and server errors may succeed later; other statuses will not. */
  readonly retryable: boolean;

  /**
   * Present when the server names the problem: `"watermark_ahead"` when the checkpoint is ahead of
   * its sequence, `"schema_version"` when a batch was made under another schema version,
   * `"protocol_version"` when the client and server releases speak sync protocols that do not overlap,
   * `"history_gap"` when a batch's writer has to resume first, `"read_only"` when the writer may only read.
   */
  readonly code: SyncErrorCode | undefined;

  constructor(status: number, code?: SyncErrorCode) {
    super(code === undefined ? `Sync request failed with status ${status}` : MESSAGES[code]);
    this.code = code;
    this.name = "SyncRequestError";
    this.status = status;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

/** Interprets the known diagnostics and leaves other error bodies opaque. */
export function syncRequestError(status: number, body: unknown): SyncRequestError {
  const named = isJsonObject(body) ? body.code : undefined;
  const known = isSyncErrorCode(named) && status === (named === READ_ONLY ? 403 : 409);
  return new SyncRequestError(status, known ? named : undefined);
}

/** A response that is not the expected JSON. Retrying cannot repair it. */
export class SyncResponseError extends Error {
  readonly retryable = false;
}
