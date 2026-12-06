import { isDeepStrictEqual } from "node:util";
import { createClient, type ClientDocument, type DocumentSnapshot, type ServerDocument, type ServerResolver } from "@articollab/core";
import type { SyncHost } from "@articollab/sync";
import { cardsIn, moveCard } from "../src/board.ts";
import { DOING_LIMIT, MAX_REPLACEMENT, Review, type Proposal, type Shape } from "../src/schema.ts";

const MAX_BODY = 16 * 1024;
const ROUTE = /^\/review\/([A-Za-z0-9_~-][A-Za-z0-9._~-]{0,199})\/approve$/;

/** What approval needs from each open document: the writers it trusts, and the rule every batch passes. */
export interface ReviewedDocument {
  readonly trusted: Set<string>;
  readonly resolve: ServerResolver<Shape>;
}

export interface ReviewOptions {
  readonly host: SyncHost<Shape>;
  /** The trusted writers and the policy of a document `host` has open. */
  readonly reviewed: (document: string) => ReviewedDocument | undefined;
  /** The session a request carries, if any. */
  readonly sessionOf: (request: Request) => string | undefined;
  /** The session that opened a writer of a document. */
  readonly ownerOf: (document: string, clientId: string) => string | undefined;
}

type Outcome = { readonly status: number; readonly proposal?: Proposal; readonly error?: string };

/**
 * `POST /review/<document>/approve` with `{ "key": "<proposal key>" }`. Someone other than the writer that
 * proposed it checks the proposal against the document as it is now and, in one batch, applies it and
 * marks it applied. Otherwise the proposal is marked in conflict, with the reason and what is there now,
 * so its author can revise it. Approving an applied proposal again changes nothing and answers 200, so a
 * client that lost the response can retry.
 */
export function createReviewHandler({ host, reviewed, sessionOf, ownerOf }: ReviewOptions) {
  return async function handleReview(request: Request): Promise<Response> {
    const reply = ({ status, proposal, error }: Outcome) =>
      Response.json({ ...(proposal === undefined ? {} : { proposal }), ...(error === undefined ? {} : { error }) },
        { status, headers: { "Cache-Control": "no-store" } });
    const document = ROUTE.exec(new URL(request.url).pathname)?.[1];
    if (document === undefined) return reply({ status: 404, error: "Not found." });
    if (request.method !== "POST") return reply({ status: 405, error: "Use POST to approve." });
    const session = sessionOf(request);
    if (session === undefined) return reply({ status: 401, error: "Load the page first to get a session." });
    let key: string;
    try { key = await readKey(request); }
    catch (error) {
      return reply({ status: error instanceof RangeError ? 413 : 400, error: error instanceof Error ? error.message : "Bad request." });
    }

    try {
      return reply(await host.use(document, (server) => {
        const review = reviewed(document);
        if (review === undefined) throw new Error("The host opened a document without its review policy.");
        const snapshot = server.snapshot();
        const { proposals } = snapshot.data;
        const proposal = Object.hasOwn(proposals, key) ? proposals[key] : undefined;
        if (proposal === undefined) return { status: 404, error: "There is no such proposal." };
        // Fail closed: without a record of who opened the proposing writer, its author could approve it.
        const author = ownerOf(document, proposal.by);
        if (author === undefined) {
          return { status: 409, proposal, error: "The server cannot tell who made this proposal. Propose it again." };
        }
        if (author === session) return { status: 403, proposal, error: "Someone else must approve your proposal." };
        return approve(server, snapshot, review, key, proposal);
      }));
    } catch {
      return reply({ status: 500, error: "Could not complete approval. Check the proposal before retrying." });
    }
  };
}

/** Runs synchronously, in the document's write queue, so no other batch lands between the check and the write. */
function approve(
  server: ServerDocument<Shape>, snapshot: DocumentSnapshot<Shape>, review: ReviewedDocument, key: string, proposal: Proposal,
): Outcome {
  if (proposal.status === "applied") return { status: 200, proposal };
  if (proposal.status === "conflict") return { status: 409, proposal, error: "Revise this proposal before approving it." };

  const clientId = server.openClient();
  review.trusted.add(clientId);
  try {
    const writer = createClient(Review, { clientId, snapshot, onBatch() {} });
    const check = proposal.kind === "replace" ? checkReplace(writer, proposal) : checkMove(writer, proposal);
    const result: Proposal = "apply" in check
      ? { ...proposal, status: "applied" }
      : { ...proposal, status: "conflict", ...check };
    // The change and the proposal's new status share one batch: both land, or neither.
    const { batch } = writer.track(() => {
      if ("apply" in check) check.apply();
      writer.state.proposals.set(key, result);
    });
    if (batch === undefined) throw new Error("Approval produced no batch.");
    // The policy checks this batch as it checks every writer's. It would only change it if the
    // checks above missed a rule, so refuse rather than apply part of the change.
    if (!isDeepStrictEqual(review.resolve({ batch, snapshot }), batch.operations)) {
      return { status: 409, proposal, error: "The document's rules do not allow this change." };
    }
    server.receive(batch);
    return { status: result.status === "applied" ? 200 : 409, proposal: result };
  } finally {
    review.trusted.delete(clientId);
    server.closeClient(clientId);
  }
}

type Check = { readonly apply: () => void } | { readonly reason: string; readonly current: string | null };
type Replace = Extract<Proposal, { kind: "replace" }>;
type Move = Extract<Proposal, { kind: "move" }>;

/** Whether the proposal's range still holds exactly the original plain text. */
function checkReplace(writer: ClientDocument<Shape>, { start, end, original, replacement }: Replace): Check {
  const body = writer.state.body;
  const from = body.cursorIndex(start), to = body.cursorIndex(end);
  // A cursor on a deleted character resolves to a nearby gap: do not substitute that range.
  if (from === undefined || to === undefined || from >= to ||
      !isDeepStrictEqual(body.cursorAt(from, "right"), start) || !isDeepStrictEqual(body.cursorAt(to, "left"), end)) {
    return { reason: "The selected text was deleted.", current: null };
  }
  const length = to - from;
  const runs = body.toDelta(from, Math.min(length, MAX_REPLACEMENT));
  // An image would show as U+FFFC, which typed text can also hold: a range with one never matches.
  const current = runs.map(({ insert }) => (typeof insert === "string" ? insert : "\uFFFC")).join("") +
    (length > MAX_REPLACEMENT ? "…" : "");
  if (current !== original || runs.some(({ insert }) => typeof insert !== "string")) {
    return { reason: "The selected text changed.", current };
  }
  if (runs.some(({ attributes }) => attributes !== undefined && Object.keys(attributes).length > 0)) {
    return { reason: "The selected text now has formatting.", current };
  }
  return { apply: () => { body.delete(from, length); body.insert(from, replacement); } };
}

/** Whether the card is still where the proposal saw it, and its new column has room. */
function checkMove(writer: ClientDocument<Shape>, { cardId, fromColumn, toColumn }: Move): Check {
  const current = writer.state.order.toArray().includes(cardId) ? writer.state.columns.get(cardId) ?? null : null;
  if (current === null) return { reason: "The card is no longer on the board.", current };
  if (current !== fromColumn) return { reason: "The card has moved to another column.", current };
  if (toColumn === "doing" && cardsIn(writer, "doing").length >= DOING_LIMIT) {
    return { reason: `Doing already has ${DOING_LIMIT} cards.`, current };
  }
  return { apply: () => { moveCard(writer, cardId, toColumn); } };
}

async function readKey(request: Request): Promise<string> {
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new TypeError("Expected a JSON request body.");
  }
  const reader = request.body?.getReader();
  if (reader === undefined) throw new TypeError("Expected a JSON request body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => {});
        throw new RangeError("The request is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let input: unknown;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new TypeError("Expected a JSON request body."); }
  if (typeof input !== "object" || input === null || !("key" in input) || typeof input.key !== "string" ||
      input.key.length === 0 || input.key.length > 100) {
    throw new TypeError("Expected { key }, the proposal's key.");
  }
  return input.key;
}
