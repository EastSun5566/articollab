import type { DocumentOperation, ServerResolveContext } from "@articollab/core";
import type { Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * The server's rule for every batch. Any writer can send any operation, so the server checks; what it
 * drops or adds reaches the writer that sent the batch too.
 *
 * - Links must use http: or https:.
 * - Text typed in a paragraph that another writer moved at the same time, by dragging it, follows
 *   it, whichever edit arrives first. Without this, the typing stays behind, at the end of the paragraph
 *   that was before the moved one.
 * - Text typed into text that another writer deleted at the same time goes with it, whichever edit
 *   arrives first. Without this, deleting a sentence while someone types in it leaves their letters behind.
 */
export function notePolicy(context: ServerResolveContext<Shape>): readonly Operation[] {
  return deleteStranded(context, keepSafeLinks(followMoves(context)));
}

/** The batch's operations, applied to where concurrent moves took the paragraphs they name. */
function followMoves({ batch, concurrent }: ServerResolveContext<Shape>): readonly Operation[] {
  return concurrent?.followMoves("body", batch.operations) ?? batch.operations;
}

function keepSafeLinks(operations: readonly Operation[]): readonly Operation[] {
  const kept = operations.filter((operation) => operation.type !== "text/mark" || operation.key !== "link" ||
    operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value)));
  return kept.length === operations.length ? operations : kept;
}

/** `operations`, the batch's own as kept, then a deletion of the text stranded inside concurrent deletions. */
function deleteStranded({ concurrent }: ServerResolveContext<Shape>, operations: readonly Operation[]): readonly Operation[] {
  const stranded = concurrent?.textInsideDeletions("body", operations) ?? [];
  if (stranded.length === 0) return operations;
  return [...operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
}
