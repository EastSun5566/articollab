import type { DocumentOperation } from "@articollab/core";
import type { Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * The server's rule for every batch: links must use http: or https:. Any writer can send any
 * operation, so the server checks; a dropped link disappears from the writer that set it.
 */
export function keepSafeLinks({ batch }: { batch: { operations: readonly Operation[] } }): readonly Operation[] {
  return batch.operations.filter((operation) => operation.type !== "text/mark" || operation.key !== "link" ||
    operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value)));
}
