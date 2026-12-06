import { isJsonObject } from "@articollab/core/adapter";

export const WATERMARK_AHEAD = "watermark_ahead";
export const WATERMARK_AHEAD_MESSAGE = "Catch-up watermark is ahead of the server";
export const SCHEMA_VERSION = "schema_version";
export const SCHEMA_VERSION_MESSAGE = "The batch was made under another schema version than the server's";

/** The diagnostics a sync server names in a 409 answer. */
export type SyncErrorCode = typeof WATERMARK_AHEAD | typeof SCHEMA_VERSION;

/** A sync request answered with an unexpected status, over HTTP or a WebSocket. */
export class SyncRequestError extends Error {
  readonly status: number;
  /** Timeouts, rate limits and server errors may succeed later; other statuses will not. */
  readonly retryable: boolean;

  /**
   * Present when the server names the problem: `"watermark_ahead"` when the checkpoint is ahead of
   * its sequence, `"schema_version"` when a batch was made under another schema version.
   */
  readonly code: SyncErrorCode | undefined;

  constructor(status: number, code?: SyncErrorCode) {
    super(code === WATERMARK_AHEAD ? WATERMARK_AHEAD_MESSAGE : code === SCHEMA_VERSION ? SCHEMA_VERSION_MESSAGE
      : `Sync request failed with status ${status}`);
    this.code = code;
    this.name = "SyncRequestError";
    this.status = status;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

/** Interprets the known diagnostics and leaves other error bodies opaque. */
export function syncRequestError(status: number, body: unknown): SyncRequestError {
  const named = status === 409 && isJsonObject(body) ? body.code : undefined;
  return new SyncRequestError(status, named === WATERMARK_AHEAD || named === SCHEMA_VERSION ? named : undefined);
}

/** A response that is not the expected JSON. Retrying cannot repair it. */
export class SyncResponseError extends Error {
  readonly retryable = false;
}
