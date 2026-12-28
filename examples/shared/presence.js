// @ts-check
import { decodeCursor } from "@articollab/core";

/** @typedef {import("@articollab/core").Cursor} Cursor */
/** A selection as two cursors; `from === to` is a caret. In a table, `cell` names the cell the cursors are in,
 * and `cells` two opposite corners of the selected cells.
 * @typedef {{ readonly from: Cursor, readonly to: Cursor, readonly cell?: string,
 *   readonly cells?: { readonly from: string, readonly to: string } }} CursorSelection */
/** A cursor as it travels: its anchor element, or null for a document edge, and the side it binds to.
 * @typedef {{ readonly anchor: { readonly bunchId: string, readonly counter: number } | null, readonly bind: "left" | "right" }} WireCursor */
/** What each writer shares as presence: its main selection, or null when it has none.
 * @typedef {{ readonly selection: { readonly from: WireCursor, readonly to: WireCursor, readonly cell?: string,
 *   readonly cells?: { readonly from: string, readonly to: string } } | null }} SelectionPresence */

/** Whether `value` can name a cell: its table, row and column. @param {unknown} value @returns {value is string} */
const isCell = (value) => typeof value === "string" && value.length <= 200 && value.split("/").length === 3;

/** Decodes a shared selection into owned, validated cursors. @param {unknown} input @returns {CursorSelection | null} */
function decodeSelection(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).length !== 1 ||
    !("selection" in input)) throw new TypeError("Expected { selection }");
  const { selection } = input;
  if (selection === null) return null;
  if (typeof selection !== "object" || Array.isArray(selection) || !("from" in selection) || !("to" in selection)) {
    throw new TypeError("Expected a selection with from and to");
  }
  const cell = "cell" in selection ? selection.cell : undefined, cells = "cells" in selection ? selection.cells : undefined;
  if (cell !== undefined && !isCell(cell)) throw new TypeError("Expected cell to name a cell");
  const cursors = { from: decodeCursor(selection.from), to: decodeCursor(selection.to), ...(cell === undefined ? {} : { cell }) };
  if (cells === undefined) return cursors;
  if (typeof cells !== "object" || cells === null || !("from" in cells) || !("to" in cells) || !isCell(cells.from) || !isCell(cells.to)) {
    throw new TypeError("Expected cells to name two cells");
  }
  return { ...cursors, cells: { from: cells.from, to: cells.to } };
}

/**
 * Checked by the host and by every writer, so a malformed cursor is refused and skipped.
 * @type {import("@articollab/core").StandardSchemaV1<SelectionPresence>}
 */
export const selectionSchema = {
  "~standard": {
    version: 1,
    vendor: "articollab-examples",
    validate(input) {
      try {
        decodeSelection(input);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- decodeSelection has just accepted its shape.
        return { value: /** @type {SelectionPresence} */ (input) };
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
      }
    },
  },
};

/** A peer's selection as owned cursors, from a state the schema accepted.
 * @param {SelectionPresence} state @returns {CursorSelection | null} */
export function selectionOf(state) {
  return decodeSelection(state);
}
