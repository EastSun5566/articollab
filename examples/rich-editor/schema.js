// @ts-check
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { defineDocument, text } from "@articollab/core";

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

/**
 * One shared rich text. Marks match ProseMirror's: bold, italic and code continue when you type at
 * their end, links do not. Each paragraph, a run of text between "\n"s, can be a heading, a list item
 * (nested by `indent`), part of a quote or a line of a code block. An image is one element of the text,
 * and a horizontal rule one element on a line of its own.
 */
export const Note = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, code: { expand: "after" }, link: { expand: "none", payload: href } },
    blocks: {
      heading: { payload: oneOf([1, 2, 3]) },
      list: { payload: oneOf(["bullet", "ordered"]) },
      indent: { payload: oneOf([1, 2, 3, 4, 5, 6, 7, 8]) },
      quote: { payload: oneOf([true]) },
      code: { payload: oneOf([true]) },
    },
    // A horizontal rule is an embed alone on its line.
    embeds: { image: { payload: image }, rule: {} },
  }),
});

/** @typedef {NonNullable<(typeof Note.definition.body)["marks"]>} NoteMarks */
/** @typedef {NonNullable<(typeof Note.definition.body)["blocks"]>} NoteBlocks */
/** @typedef {import("@articollab/core").DocumentOperation<typeof Note.definition>} NoteOperation */

/** The editor's schema: ProseMirror's basic nodes and marks, with inline images and horizontal rules, plus lists. */
export const editorSchema = new Schema({
  nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block"),
  marks: basic.spec.marks,
});

/** What the server keeps of an image whose address is not http: or https:. */
export const REMOVED_IMAGE = Object.freeze({ src: "", alt: "Image removed: the server keeps only http: and https: images" });

/**
 * The server's policy: links and images must use http: or https:. Any writer can send anything, so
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
