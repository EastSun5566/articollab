// Proposing, shared by the page and the tests: no DOM and no network. Approval runs on the server.
import type { ClientDocument, Cursor } from "@articollab/core";
import { COLUMN_NAMES, isLine, type Column, type Proposal, type Shape } from "./schema.ts";

type Doc = ClientDocument<Shape>;

const writers = new WeakMap<Doc, string>();
/**
 * The writer ID of `doc`, which proposals record as `by`. ClientDocument keeps it private; its
 * checkpoint carries it, so read that once per document.
 */
export function writerOf(doc: Doc): string {
  let writer = writers.get(doc);
  if (writer === undefined) {
    writer = doc.checkpoint().clientId;
    writers.set(doc, writer);
  }
  return writer;
}

/** A range of plain text to replace, bound to its first and last characters, so it follows them as others edit. */
export interface Range {
  readonly start: Cursor;
  readonly end: Cursor;
  readonly original: string;
}

/** The plain text between two cursors, such as an editor's selection; a message when it cannot be replaced. */
export function rangeOf(doc: Doc, selection: { readonly from: Cursor; readonly to: Cursor }): Range | string {
  const body = doc.state.body;
  const from = body.cursorIndex(selection.from), to = body.cursorIndex(selection.to);
  if (from === undefined || to === undefined || to <= from) return "Select the text to replace.";
  const runs = body.toDelta(from, to - from);
  const original = runs.map(({ insert }) => (typeof insert === "string" ? insert : "￼")).join("");
  if (!isLine(original) || runs.some(({ insert }) => typeof insert !== "string")) {
    return "Select up to 512 characters of text within one paragraph.";
  }
  if (runs.some(({ attributes }) => attributes !== undefined && Object.keys(attributes).length > 0)) {
    return "Select text without formatting.";
  }
  return { start: body.cursorAt(from, "right"), end: body.cursorAt(to, "left"), original };
}

/** Proposes replacing a range; `replaces` revises the proposal in conflict with that key. Returns the key. */
export function proposeReplacement(doc: Doc, range: Range, replacement: string, replaces?: string): string {
  if (!isLine(replacement)) throw new RangeError("Enter up to 512 characters of replacement text on one line.");
  const key = replaces ?? crypto.randomUUID();
  doc.state.proposals.set(key, { kind: "replace", ...range, replacement, by: writerOf(doc), status: "pending" });
  return key;
}

/** Proposes moving a card; `replaces` revises the proposal in conflict with that key. Returns the key. */
export function proposeMove(doc: Doc, cardId: string, toColumn: Column, replaces?: string): string {
  const fromColumn = doc.state.columns.get(cardId);
  if (fromColumn === undefined || !doc.state.order.toArray().includes(cardId)) throw new RangeError("The card is not on the board.");
  if (fromColumn === toColumn) throw new RangeError("Choose another column.");
  const key = replaces ?? crypto.randomUUID();
  doc.state.proposals.set(key, {
    kind: "move", cardId, title: doc.state.titles.get(cardId) ?? "", fromColumn, toColumn, by: writerOf(doc), status: "pending",
  });
  return key;
}

/** One line describing a proposal. */
export function describe(proposal: Proposal): string {
  return proposal.kind === "replace"
    ? `Replace “${proposal.original}” with “${proposal.replacement}”`
    : `Move “${proposal.title}” from ${COLUMN_NAMES[proposal.fromColumn]} to ${COLUMN_NAMES[proposal.toColumn]}`;
}

/** What approval answered. */
export type Approval = { readonly ok: true; readonly proposal: Proposal } | { readonly ok: false; readonly error: string; readonly proposal?: Proposal };

/** Asks the server to approve a proposal. Safe to retry: approving an applied proposal again changes nothing. */
export async function approve(documentId: string, key: string, fetcher: typeof fetch = fetch, base = location.origin): Promise<Approval> {
  const response = await fetcher(new URL(`/review/${encodeURIComponent(documentId)}/approve`, base), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }),
  });
  const body: unknown = await response.json().catch(() => ({}));
  const proposal = typeof body === "object" && body !== null && "proposal" in body ? body.proposal as Proposal : undefined; // oxlint-disable-line typescript/no-unsafe-type-assertion -- The server's own answer.
  if (response.ok && proposal !== undefined) return { ok: true, proposal };
  const error = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
    ? body.error : proposal?.status === "conflict" ? proposal.reason : `Approval failed (${response.status}).`;
  return { ok: false, error, ...(proposal === undefined ? {} : { proposal }) };
}
