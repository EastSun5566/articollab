// @ts-check
import { defineDocument, text } from "@articollab/core";

/** A tiny Standard Schema, so the example needs no validation library.
 * @template {import("@articollab/core").JsonValue} T @param {(value: unknown) => value is T} test @param {string} message
 * @returns {import("@articollab/core").PayloadSchema<T>} */
function check(test, message) {
  return { "~standard": { version: 1, vendor: "example", validate: (value) => (test(value) ? { value } : { issues: [{ message }] }) } };
}

/** An image's address, and optionally its description and title.
 * @typedef {{ readonly src: string, readonly alt?: string, readonly title?: string }} Image */

/** @param {unknown} value @returns {value is Image} */
function isImage(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, each]) => (key === "src" || key === "alt" || key === "title") && typeof each === "string") &&
    "src" in value;
}

/**
 * One shared rich text with the marks and paragraph attributes of Tiptap's StarterKit: a code
 * block's language is the value of `code`, and lists nest with `indent`. An inline image is one
 * element of the text, and a horizontal rule one element on a line of its own.
 */
export const Note = defineDocument({
  body: text({
    marks: {
      bold: { expand: "after" }, italic: { expand: "after" }, strike: { expand: "after" }, underline: { expand: "after" },
      code: { expand: "after" },
      link: { expand: "none", payload: check(/** @returns {value is string} */ (value) => typeof value === "string", "Expected a URL string") },
    },
    blocks: {
      heading: { payload: check(/** @returns {value is 1 | 2 | 3} */ (value) => value === 1 || value === 2 || value === 3, "Expected a level from 1 to 3") },
      list: { payload: check(/** @returns {value is "bullet" | "ordered"} */ (value) => value === "bullet" || value === "ordered", "Expected bullet or ordered") },
      indent: { payload: check(/** @returns {value is number} */ (value) => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 8, "Expected 1 to 8") },
      quote: { payload: check(/** @returns {value is true} */ (value) => value === true, "Expected true") },
      code: { payload: check(/** @returns {value is true | string} */ (value) => value === true || (typeof value === "string" && /^[a-z]{1,20}$/.test(value)),
        "Expected true or a language name") },
    },
    // A horizontal rule is an embed alone on its line.
    embeds: { image: { payload: check(isImage, "Expected an image: a src, and an optional alt and title") }, rule: {} },
  }),
});

/** @typedef {typeof Note.definition} Shape */
/** @typedef {import("@articollab/core").DocumentOperation<Shape>} NoteOperation */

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
