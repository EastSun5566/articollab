import {
  createClient,
  decodeSnapshot,
  restoreSnapshot,
  type DocumentOperation,
  type DocumentSchema,
  type SchemaShape,
  type ServerCommit,
  type ServerDocument,
} from "@articollab/core";

/**
 * Restores `server` to `snapshot` as a change of its own: a writer session opened on the server
 * makes the edits `restoreSnapshot` finds and the server receives them as one batch, checked by its
 * `resolve`. Returns the commit, or `undefined` when the document already reads as `snapshot`. Run it
 * in the handler's write queue, so that no other batch lands between reading and receiving.
 */
export function restoreServer<S extends SchemaShape>(
  schema: DocumentSchema<S>, server: ServerDocument<S>, snapshot: unknown
): { readonly commit: ServerCommit<DocumentOperation<S>> } | undefined {
  // A snapshot of another schema throws here, before the server is touched.
  const version = decodeSnapshot(schema, snapshot);
  const current = server.snapshot();
  const preview = createClient(schema, { clientId: "restore-preview", snapshot: current, onBatch() {} });
  if (preview.track(() => { restoreSnapshot(preview, version); }).batch === undefined) return undefined;
  const clientId = server.openClient();
  try {
    const writer = createClient(schema, { clientId, snapshot: current, onBatch() {} });
    const { batch } = writer.track(() => { restoreSnapshot(writer, version); });
    if (batch === undefined) return undefined;
    return { commit: server.receive(batch).commit };
  } finally {
    server.closeClient(clientId);
  }
}
