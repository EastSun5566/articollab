import { decodeClientCheckpoint, type DocumentSchema, type SchemaShape } from "@articollab/core";
import type { CheckpointStore, SyncStatus } from "@articollab/sync";

/** A temporary network outage still allows offline edits. */
export function syncStopped(status: SyncStatus): boolean {
  return status === "failed" || status === "closed" || status === "gap";
}

export function downloadCheckpoint(checkpoint: unknown, filename: string): void {
  const file = new Blob([JSON.stringify(checkpoint)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export interface CheckpointRecovery {
  readonly saved: unknown;
  readonly reason: string;
  discard(confirm: () => boolean): Promise<void> | undefined;
}

/** Keep the selected store locked until the user leaves or explicitly starts a new writer. */
export async function startOrRecover<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  store: Pick<CheckpointStore, "load" | "clear" | "close">,
  start: () => Promise<void>,
): Promise<CheckpointRecovery | undefined> {
  let saved: unknown;
  try {
    saved = await store.load();
  } catch (cause) {
    store.close();
    throw new Error("The browser could not read the saved checkpoint.", { cause });
  }
  const reason = incompatibility(schema, saved);
  if (reason === undefined) {
    await start();
    return undefined;
  }

  let discarding = false;
  return {
    saved,
    reason,
    discard(confirm) {
      if (discarding || !confirm()) return undefined;
      discarding = true;
      return store.clear().then(start, (cause: unknown) => {
        discarding = false;
        throw new Error("The browser could not delete the saved checkpoint. Your draft is still saved.", { cause });
      });
    },
  };
}

function incompatibility<S extends SchemaShape>(schema: DocumentSchema<S>, saved: unknown): string | undefined {
  if (saved === undefined) return undefined;
  try {
    const checkpoint = decodeClientCheckpoint(schema, saved);
    if (checkpoint.pendingBatches.some((batch) => batch.version !== schema.version)) {
      return "The saved edits were made with a different version of this app.";
    }
  } catch {
    return "This version of the app cannot read the saved checkpoint.";
  }
  return undefined;
}
