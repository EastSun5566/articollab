import type { IdList } from "articulated";
import { requireNumber } from "./options.ts";

/**
 * A stable position in the gap between two elements of one Text or List.
 * It follows its anchor element through concurrent edits instead of keeping a fixed index.
 * A JSON value: store it in a Value or Map, or send it as presence.
 */
// A type, not an interface, so that it is a JsonValue.
export type Cursor = {
  /** The element left ("left") or right ("right") of the gap; null for the list start or end. */
  readonly anchor: { readonly bunchId: string; readonly counter: number } | null;
  readonly bind: "left" | "right";
};

/**
 * A stable range of a Text: `from` is bound to its first element and `to` to its last, so text
 * inserted at either edge stays outside and text inserted inside joins it. A JSON value, like a cursor.
 */
export type CursorRange = {
  readonly from: Cursor;
  readonly to: Cursor;
};

function requireBind(bind: unknown): asserts bind is Cursor["bind"] {
  if (bind !== "left" && bind !== "right") {
    throw new RangeError(`Cursor bind must be "left" or "right"`);
  }
}

export function requireCursor(cursor: unknown): asserts cursor is Cursor {
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
    throw new TypeError("Cursor must be an object");
  }
  const { anchor, bind } = cursor as Partial<Cursor>;
  requireBind(bind);
  if (anchor === null) return;
  if (typeof anchor !== "object" || anchor === undefined || Array.isArray(anchor)) {
    throw new TypeError("Cursor anchor must be an ElementId or null");
  }
  if (typeof anchor.bunchId !== "string" || anchor.bunchId.length === 0) {
    throw new TypeError("Cursor anchor bunchId must not be empty");
  }
  if (!Number.isSafeInteger(anchor.counter) || anchor.counter < 0) {
    throw new TypeError("Cursor anchor counter must be a non-negative safe integer");
  }
}

/** A frozen cursor for the gap before `index`, bound to the element on the `bind` side. */
export function cursorAt(idList: IdList, index: number, bind: Cursor["bind"] = "left"): Cursor {
  requireBind(bind);
  requireNumber(index, "Index");
  if (!Number.isSafeInteger(index) || index < 0 || index > idList.length) {
    throw new RangeError(`Index out of bounds: ${index} (length: ${idList.length})`);
  }
  const anchor = idList.cursorAt(index, bind);
  return Object.freeze({
    anchor: anchor === null ? null : Object.freeze({ bunchId: anchor.bunchId, counter: anchor.counter }),
    bind,
  });
}

/** The cursor's current gap index, or undefined while its anchor is not known here. */
export function cursorIndex(idList: IdList, cursor: Cursor): number | undefined {
  requireCursor(cursor);
  if (cursor.anchor !== null && !idList.isKnown(cursor.anchor)) return undefined;
  return idList.cursorIndex(cursor.anchor, cursor.bind);
}
