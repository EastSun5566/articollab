// @ts-check
import { applyMapUpdate, decodeCursorRange, defineDocument, map, text } from "@articollab/core";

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

/** The longest comment, and the longest quote a thread keeps of its text, in code points. */
export const MAX_COMMENT = 2000, MAX_QUOTE = 200;
const ID = /^[\w-]{1,64}$/;
const isWithin = (/** @type {unknown} */ value, /** @type {number} */ max) =>
  typeof value === "string" && Array.from(value).length <= max;

/**
 * A comment thread: the text it is about, as a range that follows that text, and what the text read
 * when the thread began, to show once the text is deleted. `author` is the writer that began it.
 * @typedef {{ readonly range: import("@articollab/core").CursorRange, readonly quote: string, readonly author: string,
 *   readonly createdAt: number, readonly resolved: boolean }} Thread
 */

/** @param {unknown} value @returns {value is Thread} */
function isThread(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 5 ||
    !("range" in value && "quote" in value && "author" in value && "createdAt" in value && "resolved" in value)) return false;
  const { range, quote, author, createdAt, resolved } = value;
  try { decodeCursorRange(range); } catch { return false; }
  return isWithin(quote, MAX_QUOTE) && typeof author === "string" && ID.test(author) &&
    Number.isSafeInteger(createdAt) && typeof resolved === "boolean";
}

/**
 * One comment in a thread, by the writer that wrote it. Each comment is a key of its own, so
 * replies that two writers send at once are both kept.
 * @typedef {{ readonly thread: string, readonly author: string, readonly body: string, readonly createdAt: number }} Comment
 */

/** @param {unknown} value @returns {value is Comment} */
function isComment(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 4 ||
    !("thread" in value && "author" in value && "body" in value && "createdAt" in value)) return false;
  const { thread, author, body, createdAt } = value;
  return typeof thread === "string" && ID.test(thread) && typeof author === "string" && ID.test(author) &&
    isWithin(body, MAX_COMMENT) && typeof body === "string" && body.trim() !== "" && Number.isSafeInteger(createdAt);
}

/**
 * One shared rich text with the marks and paragraph attributes of Tiptap's StarterKit: a code
 * block's language is the value of `code`, lists nest with `indent`, and a task list's items are
 * `checked` while their box is. An inline image is one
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
      list: { payload: check(/** @returns {value is "bullet" | "ordered" | "task"} */ (value) => value === "bullet" || value === "ordered" || value === "task",
        "Expected bullet, ordered or task") },
      indent: { payload: check(/** @returns {value is number} */ (value) => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 8, "Expected 1 to 8") },
      quote: { payload: check(/** @returns {value is true} */ (value) => value === true, "Expected true") },
      checked: { payload: check(/** @returns {value is true} */ (value) => value === true, "Expected true") },
      code: { payload: check(/** @returns {value is true | string} */ (value) => value === true || (typeof value === "string" && /^[a-z]{1,20}$/.test(value)),
        "Expected true or a language name") },
    },
    // A horizontal rule is an embed alone on its line.
    embeds: { image: { payload: check(isImage, "Expected an image: a src, and an optional alt and title") }, rule: {} },
  }),
  /** Comment threads on the text, by ID. */
  threads: map(check(isThread, "Expected a thread: range, quote, author, createdAt and resolved")),
  /** Their comments, by ID. */
  comments: map(check(isComment, "Expected a comment: thread, author, body and createdAt")),
});

/** @typedef {typeof Note.definition} Shape */
/** @typedef {import("@articollab/core").ServerResolveContext<Shape>} ResolveContext */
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
function keepSafeLinks({ batch }) {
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

/** Whether two versions of a thread differ in `resolved` alone. @param {Thread} before @param {Thread} after */
const onlyResolved = (before, after) =>
  JSON.stringify({ ...before, resolved: false }) === JSON.stringify({ ...after, resolved: false });

/**
 * The server's rules for comments. Any writer can send anything, so the server checks who sent each
 * change, as the batch's writer session:
 * - a new thread or comment must name that writer as its author, and a comment's thread must exist;
 * - only its author changes or deletes a comment, and only its text;
 * - anyone resolves or reopens a thread, but only its author moves it to new text;
 * - only its author deletes a thread, once every comment left in it is theirs.
 * Other changes are dropped, so the writer that made them sees them undone.
 * @param {ResolveContext} context @param {readonly NoteOperation[]} operations
 * @returns {readonly NoteOperation[]}
 */
function checkComments({ batch, snapshot }, operations) {
  const writer = batch.clientId;
  // The state as the batch's earlier operations leave it.
  /** @type {Map<string, Thread>} */
  const threads = new Map(Object.entries(snapshot.data.threads));
  /** @type {Map<string, Comment>} */
  const comments = new Map(Object.entries(snapshot.data.comments));
  return operations.filter((operation) => {
    if (operation.path === "threads") {
      const before = threads.get(operation.key);
      if (operation.type === "map/delete") {
        const allowed = before !== undefined && before.author === writer &&
          [...comments.values()].every((comment) => comment.thread !== operation.key || comment.author === writer);
        if (allowed) threads.delete(operation.key);
        return allowed;
      }
      // An update is checked by the value it leaves, as the server computes it.
      const after = operation.type === "map/set" ? operation.value : applyMapUpdate(before, operation);
      if (!isThread(after)) return false;
      const allowed = before === undefined
        ? after.author === writer && !after.resolved
        : after.author === before.author && after.createdAt === before.createdAt && (before.author === writer || onlyResolved(before, after));
      if (allowed) threads.set(operation.key, after);
      return allowed;
    }
    if (operation.path === "comments") {
      const before = comments.get(operation.key);
      if (operation.type === "map/delete") {
        const allowed = before !== undefined && before.author === writer;
        if (allowed) comments.delete(operation.key);
        return allowed;
      }
      const after = operation.type === "map/set" ? operation.value : applyMapUpdate(before, operation);
      if (!isComment(after)) return false;
      const allowed = before === undefined
        ? after.author === writer && threads.has(after.thread)
        : before.author === writer && after.author === writer && after.thread === before.thread && after.createdAt === before.createdAt;
      if (allowed) comments.set(operation.key, after);
      return allowed;
    }
    return true;
  });
}

/**
 * The example's whole policy: safe links and images, then the comment rules.
 * @param {ResolveContext} context
 * @returns {readonly NoteOperation[]}
 */
export function notePolicy(context) {
  return checkComments(context, keepSafeLinks(context));
}
