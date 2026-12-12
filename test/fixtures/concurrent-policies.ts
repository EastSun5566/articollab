// The server policies from docs/concurrency.md, built on what the resolver knows about edits the
// batch's writer had not seen (`concurrent`). Writers make plain edits: no intent tags.
import { defineDocument, map, text, type Cursor, type DocumentOperation, type ServerResolver } from "@articollab/core";

/** A replacement that lost to a concurrent one: the text, and where it was typed. */
export type Proposal = { readonly at: Cursor; readonly text: string };

// Marks for the move fuzz: one key ends a mark at the text end when it reaches it, one does not.
export const Draft = defineDocument({ body: text({ marks: { bold: { expand: "after" }, link: { expand: "none" } } }), proposals: map<Proposal>() });
type Shape = typeof Draft.definition;
type Operation = DocumentOperation<Shape>;

/** Deletes text typed inside a deletion it was concurrent with, whichever arrives first. */
export const dropStranded: ServerResolver<Shape> = ({ batch, concurrent }) => {
  const stranded = concurrent?.textInsideDeletions("body", batch.operations) ?? [];
  if (stranded.length === 0) return batch.operations;
  return [...batch.operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
};

/**
 * Keeps a replacement as a proposal when another writer already replaced the same text: the text
 * the batch typed in place of text a concurrent commit deleted becomes a `proposals` entry, and is
 * deleted from the body. Every other edit of the batch stays.
 */
export const proposeReplacements: ServerResolver<Shape> = ({ batch, concurrent }) => {
  const lost = concurrent?.lostReplacements("body", batch.operations) ?? [];
  if (lost.length === 0) return batch.operations;
  // Keep the typed text, deleted, rather than drop it: the writer's later edits may be anchored to it.
  const proposals: Operation[] = lost.map((run, index) => ({
    type: "map/set", path: "proposals", key: `${batch.clientId}:${batch.seq}:${index}`, value: { at: run.at, text: run.text },
  }));
  return [...batch.operations, { type: "text/delete", path: "body", ranges: lost.flatMap((run) => run.ranges) }, ...proposals];
};

/**
 * Both policies: stranded text is deleted, and a replacement that lost becomes a proposal. Stranded
 * text is judged on the writer's own edits, before the proposal's deletion is added to them.
 */
export const resolveConcurrent: ServerResolver<Shape> = (context) =>
  proposeReplacements({ ...context, batch: { ...context.batch, operations: dropStranded(context) } });
