import { decodeCursor, defineDocument, list, map, text, type Cursor, type JsonValue, type StandardSchemaV1 } from "@articollab/core";

export const COLUMNS = ["todo", "doing", "done"] as const;
export type Column = (typeof COLUMNS)[number];
export const COLUMN_NAMES: Readonly<Record<Column, string>> = { todo: "To do", doing: "Doing", done: "Done" };
/** Approval refuses a move, and the server refuses any other batch, that would put more cards than this in Doing. */
export const DOING_LIMIT = 2;
export const MAX_TITLE = 200;
/** The longest text a replacement can select or insert, in characters. */
export const MAX_REPLACEMENT = 512;
const MAX_ID = 100;
const MAX_REASON = 200;

/** A card on the board. A move changes `column` with a Map update, so an edit to `title` at the same time also lands. */
export type Card = { readonly title: string; readonly column: Column };

/**
 * A proposal waits for someone else to approve it. `by` is the writer that proposed it, which the
 * server checks. Only the server sets `applied` or `conflict`; a conflict says why and what is there now.
 */
export type Proposal = (
  | { readonly kind: "replace"; readonly start: Cursor; readonly end: Cursor; readonly original: string; readonly replacement: string }
  | { readonly kind: "move"; readonly cardId: string; readonly title: string; readonly fromColumn: Column; readonly toColumn: Column }
) & { readonly by: string; readonly revision?: string } & (
  | { readonly status: "pending" | "applied" }
  | { readonly status: "conflict"; readonly reason: string; readonly current: string | null }
);

/** A hand-written Standard Schema; Zod, Valibot or ArkType schemas work the same way. */
export function standardSchema<T extends JsonValue>(accepts: (input: unknown) => input is T, message: string): StandardSchemaV1<T> {
  return { "~standard": { version: 1, vendor: "articollab-review",
    validate: (input) => accepts(input) ? { value: input } : { issues: [{ message }] } } };
}

export const isId = (input: unknown): input is string => typeof input === "string" && input.length > 0 && input.length <= MAX_ID;
export const isProposalRevision = isId;
export const isColumn = (input: unknown): input is Column => COLUMNS.some((column) => column === input);
export const isTitle = (input: unknown): input is string =>
  typeof input === "string" && input === input.trim() && input.length > 0 && input.length <= MAX_TITLE;
/** Nonempty text on one line, of at most 512 characters. */
export const isLine = (input: unknown): input is string => typeof input === "string" && input.length > 0 &&
  !/[\r\n\u2028\u2029]/u.test(input) && Array.from(input).length <= MAX_REPLACEMENT;

function isCursor(input: unknown): input is Cursor {
  try { decodeCursor(input); return true; } catch { return false; }
}

export function hasExactly(input: object, keys: readonly string[]): boolean {
  const own = Object.keys(input);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(input, key));
}

export function isCard(input: unknown): input is Card {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  return hasExactly(input, ["title", "column"]) && "title" in input && isTitle(input.title) && "column" in input && isColumn(input.column);
}

function isProposal(input: unknown): input is Proposal {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const value: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(input));
  const status = value.status;
  const statusKeys = status === "conflict" ? ["status", "reason", "current"] : ["status"];
  if (status === "conflict") {
    if (typeof value.reason !== "string" || value.reason.length === 0 || value.reason.length > MAX_REASON) return false;
  } else if (status !== "pending" && status !== "applied") return false;
  if (!isId(value.by)) return false;
  const revisionKeys = Object.hasOwn(value, "revision") ? ["revision"] : [];
  if (revisionKeys.length > 0 && !isProposalRevision(value.revision)) return false;
  if (value.kind === "replace") {
    // The text approval found: up to MAX_REPLACEMENT characters and "…", counted like the proposal's text.
    if (status === "conflict" && value.current !== null &&
      !(typeof value.current === "string" && Array.from(value.current).length <= MAX_REPLACEMENT + 1)) return false;
    return hasExactly(value, ["kind", "by", ...revisionKeys, "start", "end", "original", "replacement", ...statusKeys]) &&
      isCursor(value.start) && isCursor(value.end) && isLine(value.original) && isLine(value.replacement);
  }
  if (value.kind === "move") {
    if (status === "conflict" && value.current !== null && !isColumn(value.current)) return false;
    return hasExactly(value, ["kind", "by", ...revisionKeys, "cardId", "title", "fromColumn", "toColumn", ...statusKeys]) &&
      isId(value.cardId) && (value.title === "" || isTitle(value.title)) &&
      isColumn(value.fromColumn) && isColumn(value.toColumn) && value.fromColumn !== value.toColumn;
  }
  return false;
}

/**
 * One shared document: a note, a small board, and proposals to change either. The browser and the
 * server import the same schema, and both check every value against it.
 */
export const Review = defineDocument({
  body: text({
    marks: {
      bold: { expand: "after" }, italic: { expand: "after" }, strike: { expand: "after" }, underline: { expand: "after" },
      code: { expand: "after" }, link: { expand: "none" },
    },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} },
  }),
  // `order` lists every card; each column shows its cards in that order.
  order: list(standardSchema(isId, "A card ID needs 1–100 characters")),
  cards: map(standardSchema(isCard,
    `A card has a title of 1–${MAX_TITLE} characters, without surrounding spaces, and a column: one of ${COLUMNS.join(", ")}`)),
  proposals: map(standardSchema(isProposal, "Not a valid proposal")),
}, { version: 1 });

export type Shape = typeof Review.definition;
