// Two conflict-aware text edits from "Text Editing with Character IDs" (§4.3), built in app code:
// a range deletion that also deletes text inserted into the range concurrently, and a word edit that
// applies only if nobody changed the word meanwhile. The writer tags its batch with an intent, a Map
// entry written in the same batch, and the server's resolver reads the tag, rewrites or rejects the
// batch, and drops the tag, so intents are never stored.
import {
  createClient, decodeCursorRange, defineDocument, map, text,
  type ClientDocument, type CursorRange, type DocumentOperation, type ServerResolver, type StandardSchemaV1,
} from "@articollab/core";

type Intent =
  | { readonly kind: "deleteRange"; readonly range: CursorRange }
  | { readonly kind: "editWord"; readonly range: CursorRange; readonly original: string };

function isIntent(input: unknown): input is Intent {
  if (typeof input !== "object" || input === null) return false;
  const value: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(input));
  try { decodeCursorRange(value.range); } catch { return false; }
  if (value.kind === "deleteRange") return Object.keys(value).length === 2;
  return value.kind === "editWord" && typeof value.original === "string" && Object.keys(value).length === 3;
}
const intentSchema: StandardSchemaV1<Intent> = { "~standard": { version: 1, vendor: "articollab-test",
  validate: (input) => isIntent(input) ? { value: input } : { issues: [{ message: "Not an intent" }] } } };

export const Note = defineDocument({
  body: text({ marks: { bold: { expand: "after" } } }),
  // Never stored: the resolver drops every write to it.
  intents: map(intentSchema),
});
type Shape = typeof Note.definition;
type Doc = ClientDocument<Shape>;
type Operation = DocumentOperation<Shape>;

/**
 * Deletes `count` characters at `index`, and whatever the server already has between them when the
 * deletion arrives (the paper's deleteRange).
 */
export function deleteRange(doc: Doc, index: number, count: number): void {
  doc.transact(() => {
    doc.state.intents.set(crypto.randomUUID(), { kind: "deleteRange", range: doc.state.body.rangeAt(index, count) });
    doc.state.body.delete(index, count);
  });
}

/**
 * Makes `edit` to the `count` characters at `index`, in one batch that the server applies only if
 * those characters are still there unchanged when it arrives (the paper's editWord).
 */
export function editWord(doc: Doc, index: number, count: number, edit: (body: Doc["state"]["body"]) => void): void {
  const body = doc.state.body;
  doc.transact(() => {
    doc.state.intents.set(crypto.randomUUID(), { kind: "editWord", range: body.rangeAt(index, count), original: slice(body.toString(), index, count) });
    edit(body);
  });
}

/** `count` characters from `index`, counted in code points as Text counts them. */
const slice = (value: string, index: number, count: number) => Array.from(value).slice(index, index + count).join("");

/** The resolver: accepts untagged batches as they are, and rewrites or rejects tagged ones. */
export const resolveIntents: ServerResolver<Shape> = ({ batch, snapshot }) => {
  const tags = batch.operations.filter((operation) => operation.path === "intents");
  const rest = batch.operations.filter((operation) => operation.path !== "intents");
  if (tags.length === 0) return rest;
  const tag = tags[0];
  if (tags.length !== 1 || tag?.type !== "map/set") return [];
  const intent = tag.value;

  // The range as the server has it now, with whatever was inserted into it meanwhile.
  const body = createClient(Note, { clientId: "resolver", snapshot, onBatch() { throw new Error("The resolver does not edit"); } }).state.body;
  const range = body.rangeIndex(intent.range);
  if (range === undefined) return [];

  if (intent.kind === "editWord") {
    return slice(body.toString(), range.index, range.count) === intent.original ? rest : [];
  }
  // deleteRange puts the deletion in a batch of its own, so every deletion here is the range's.
  const others = rest.filter((operation) => operation.type !== "text/delete");
  if (range.count === 0) return others;
  const ids = Array.from({ length: range.count }, (_, offset) => body.cursorAt(range.index + offset, "right").anchor!);
  const deletion: Operation = { type: "text/delete", path: "body", ranges: ids.map((start) => ({ start, count: 1 })) };
  return [...others, deletion];
};
