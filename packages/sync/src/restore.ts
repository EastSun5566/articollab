import { restoreFrom } from "@articollab/core/adapter";
import {
  createClient,
  decodeSnapshot,
  type DocumentOperation,
  type DocumentSchema,
  type SchemaShape,
  type ServerCommit,
  type ServerDocument,
} from "@articollab/core";

/**
 * Restores `server` to `snapshot` as a change of its own: a writer session opened on the server
 * makes the edits `restoreSnapshot` finds and the server receives them as one batch, checked by its
 * `resolve`, as `user`. Returns the commit, or `undefined` when the document already reads as `snapshot`. Run it
 * in the handler's write queue, so that no other batch lands between reading and receiving.
 */
export function restoreServer<S extends SchemaShape>(
  schema: DocumentSchema<S>, server: ServerDocument<S>, snapshot: unknown, user: unknown
): { readonly commit: ServerCommit<DocumentOperation<S>> } | undefined {
  // A snapshot of another schema throws here, before the server is touched.
  const version = createClient(schema, { clientId: "restore", snapshot: decodeSnapshot(schema, snapshot), onBatch() {} });
  const clientId = server.openClient();
  try {
    const writer = createClient(schema, { clientId, snapshot: server.snapshot(), onBatch() {} });
    const { batch } = writer.track(() => { restoreFrom(writer, version, snapshot); });
    return batch === undefined ? undefined : { commit: server.receive(batch, { user }).commit };
  } finally {
    server.closeClient(clientId);
  }
}
