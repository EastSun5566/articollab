// @ts-check
import { defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";

/** A tiny Standard Schema, so the example needs no validation library.
 * @template {import("@articollab/core").JsonValue} T @param {readonly T[]} allowed
 * @returns {import("@articollab/core").PayloadSchema<T>} */
function oneOf(allowed) {
  return { "~standard": { version: 1, vendor: "example", validate: (value) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Checked against the allowed values first.
    allowed.includes(/** @type {T} */ (value)) ? { value: /** @type {T} */ (value) } : { issues: [{ message: "Not allowed: " + String(value) }] } } };
}

/** An image's address, and optionally its description and title.
 * @typedef {{ readonly src: string, readonly alt?: string, readonly title?: string }} Image */

/** @param {unknown} value @returns {value is Image} */
function isImage(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, each]) => (key === "src" || key === "alt" || key === "title") && typeof each === "string") &&
    "src" in value;
}

/** @type {import("@articollab/core").PayloadSchema<Image>} */
const image = { "~standard": { version: 1, vendor: "example", validate: (value) =>
  isImage(value) ? { value } : { issues: [{ message: "Expected an image: a src, and an optional alt and title" }] } } };

/** @type {import("@articollab/core").PayloadSchema<string>} */
const href = { "~standard": { version: 1, vendor: "example", validate: (value) =>
  typeof value === "string" ? { value } : { issues: [{ message: "Expected a URL string" }] } } };

/** @type {{ expand: "after" }} */
const after = { expand: "after" };
/** @type {{ expand: "none", payload: typeof href }} */
const link = { expand: "none", payload: href };
const marks = { bold: after, italic: after, code: after, link };

/** The tables of the text. Their cells take its marks and images, but no headings or lists. */
export const tables = defineTables({ marks, embeds: { image: { payload: image } } });

/**
 * One shared rich text. Marks match ProseMirror's: bold, italic and code continue when you type at
 * their end, links do not. Each paragraph, a run of text between "\n"s, can be a heading, a list item
 * (nested by `indent`, and `checked` in a task list), part of a quote or a line of a code block. An image is one element of the text,
 * and a horizontal rule or a table one element on a line of its own: the rows, columns and cells of
 * the tables are in collections beside the text.
 */
export const Note = defineDocument({
  body: text({
    marks,
    blocks: {
      heading: { payload: oneOf([1, 2, 3]) },
      list: { payload: oneOf(["bullet", "ordered", "task"]) },
      indent: { payload: oneOf([1, 2, 3, 4, 5, 6, 7, 8]) },
      checked: { payload: oneOf([true]) },
      quote: { payload: oneOf([true]) },
      code: { payload: oneOf([true]) },
    },
    // A horizontal rule and a table are embeds alone on their lines.
    embeds: { image: { payload: image }, rule: {}, table: {} },
  }),
  ...tables.collections,
});

/** @typedef {NonNullable<(typeof Note.definition.body)["marks"]>} NoteMarks */
/** @typedef {NonNullable<(typeof Note.definition.body)["blocks"]>} NoteBlocks */
/** @typedef {import("@articollab/core").DocumentOperation<typeof Note.definition>} NoteOperation */

/** What the server keeps of an image whose address is not http: or https:. */
export const REMOVED_IMAGE = Object.freeze({ src: "", alt: "Image removed: the server keeps only http: and https: images" });

/**
 * The server's policy, in cells too: links and images must use http: or https:. Any writer can send anything, so
 * the server checks. A dropped link disappears from the writer that set it; an image keeps its place
 * as an empty one, since later edits in the batch can be next to it.
 * @param {{ batch: { operations: readonly NoteOperation[] } }} context
 * @returns {readonly NoteOperation[]}
 */
export function keepSafeLinks({ batch }) {
  return batch.operations.flatMap((operation) => {
    if (operation.type === "text/mark" && operation.key === "link" && operation.value !== null &&
      !(typeof operation.value === "string" && /^https?:\/\//.test(operation.value))) return [];
    if ((operation.type === "text/embed" || operation.type === "text/set") && operation.key === "image" &&
      !/^https?:\/\//.test(operation.value.src)) {
      return [{ ...operation, value: REMOVED_IMAGE }];
    }
    return [operation];
  });
}
