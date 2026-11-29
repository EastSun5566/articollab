import { decodeCursor, type Cursor, type StandardSchemaV1 } from "@articollab/core";

/** A cursor as JSON: the element it is anchored to, or null at the document's edge, and its side. */
type WireCursor = { readonly anchor: { readonly bunchId: string; readonly counter: number } | null; readonly bind: "left" | "right" };

/** What each writer shares while it is connected: its selection as two cursors, or null. */
export type Presence = { readonly selection: { readonly from: WireCursor; readonly to: WireCursor } | null };

/** A selection whose cursors were checked. */
export type Selection = { readonly from: Cursor; readonly to: Cursor };

/** The selection in a presence state, with checked cursors; throws for anything else. */
export function selectionOf(input: unknown): Selection | null {
  if (typeof input !== "object" || input === null || !("selection" in input)) throw new TypeError("Expected { selection }");
  const { selection } = input;
  if (selection === null) return null;
  if (typeof selection !== "object" || !("from" in selection) || !("to" in selection)) throw new TypeError("Expected { from, to }");
  return { from: decodeCursor(selection.from), to: decodeCursor(selection.to) };
}

/** Whether `input` is a presence state with a valid selection. */
function isPresence(input: unknown): input is Presence {
  selectionOf(input);
  return true;
}

/** Checks presence on the server and in every browser, so a malformed selection is refused. */
export const presenceSchema: StandardSchemaV1<Presence> = {
  "~standard": {
    version: 1,
    vendor: "articollab-starter",
    validate(input) {
      try {
        if (isPresence(input)) return { value: input };
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
      }
      return { issues: [{ message: "Expected { selection }" }] };
    },
  },
};
