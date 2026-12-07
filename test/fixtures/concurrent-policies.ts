// The server policies from docs/concurrency.md, built on what the resolver knows about edits the
// batch's writer had not seen (`concurrent`). Writers make plain edits: no intent tags.
import { defineDocument, map, text, type Cursor, type DocumentOperation, type ServerResolver } from "@articollab/core";

/** A replacement that lost to a concurrent one: the text, and where it was typed. */
export type Proposal = { readonly at: Cursor; readonly text: string };

export const Draft = defineDocument({ body: text(), proposals: map<Proposal>() });
type Shape = typeof Draft.definition;
type Operation = DocumentOperation<Shape>;

/** Deletes text typed inside a deletion it was concurrent with, whichever arrives first. */
export const dropStranded: ServerResolver<Shape> = ({ batch, concurrent }) => {
  const stranded = concurrent?.textInsideDeletions("body", batch.operations) ?? [];
  if (stranded.length === 0) return batch.operations;
  return [...batch.operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
};

/**
 * Keeps a replacement as a proposal when another writer already replaced the same text: the batch
 * deletes text that a concurrent commit deleted, and types new text.
 */
export const proposeReplacements: ServerResolver<Shape> = ({ batch, concurrent }) => {
  if (concurrent === null) return batch.operations;
  const edits = batch.operations.filter((operation) => operation.path === "body");
  const inserts = edits.flatMap((operation) => operation.type === "text/insert" ? [operation] : []);
  const replacedAgain = edits.some((operation) => operation.type === "text/delete" && operation.ranges.some(({ start, count }) =>
    Array.from({ length: count }, (_, offset) => ({ bunchId: start.bunchId, counter: start.counter + offset }))
      .some((id) => concurrent.deleted("body", id))));
  if (!replacedAgain || inserts.length === 0) return batch.operations;
  const proposal: Operation = {
    type: "map/set", path: "proposals", key: `${batch.clientId}:${batch.seq}`,
    value: { at: { anchor: inserts[0]!.before, bind: "left" }, text: inserts.map((insert) => insert.value).join("") },
  };
  // Keep the typed text, deleted, rather than drop it: the writer's later edits may be anchored to it.
  const typed = inserts.map((insert) => ({ start: insert.id, count: Array.from(insert.value).length }));
  const kept = batch.operations.filter((operation) => operation.path !== "body" || operation.type === "text/insert");
  return [...kept, { type: "text/delete", path: "body", ranges: typed }, proposal];
};

/** Both policies: a replacement that lost becomes a proposal, and stranded text is deleted. */
export const resolveConcurrent: ServerResolver<Shape> = (context) =>
  dropStranded({ ...context, batch: { ...context.batch, operations: proposeReplacements(context) } });
