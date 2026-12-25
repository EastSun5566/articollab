import { isDeepStrictEqual } from "node:util";
import { defineActions, type ActionContext, type DocumentState, type JsonValue, type ServerDocument } from "@articollab/core";
import type { SyncHost } from "@articollab/sync";
import { boardActions } from "../src/board.ts";
import {
  DOING_LIMIT, MAX_REPLACEMENT, Review, hasExactly, isProposalRevision, standardSchema, type Proposal, type Shape,
} from "../src/schema.ts";

const MAX_BODY = 16 * 1024;
const ROUTE = /^\/review\/([A-Za-z0-9_~-][A-Za-z0-9._~-]{0,199})\/approve$/;

export interface ReviewOptions {
  readonly host: SyncHost<Shape>;
  /** The session a request carries, if any. */
  readonly sessionOf: (request: Request) => string | undefined;
  /** The session that opened a writer of a document. */
  readonly ownerOf: (document: string, clientId: string) => string | undefined;
}

type Outcome = { readonly status: number; readonly proposal?: Proposal; readonly error?: string };
type ApprovalRequest = { readonly key: string; readonly revision: string | null };

/**
 * `POST /review/<document>/approve` with the proposal key and the revision the reviewer saw.
 * A different writer may approve that revision. The server applies the change and marks the proposal
 * applied in one batch, or records a conflict when the change can no longer be made.
 */
export function createReviewHandler({ host, sessionOf, ownerOf }: ReviewOptions) {
  return async function handleReview(request: Request): Promise<Response> {
    const reply = ({ status, proposal, error }: Outcome) =>
      Response.json({ ...(proposal === undefined ? {} : { proposal }), ...(error === undefined ? {} : { error }) },
        { status, headers: { "Cache-Control": "no-store" } });
    const document = ROUTE.exec(new URL(request.url).pathname)?.[1];
    if (document === undefined) return reply({ status: 404, error: "Not found." });
    if (request.method !== "POST") return reply({ status: 405, error: "Use POST to approve." });
    const session = sessionOf(request);
    if (session === undefined) return reply({ status: 401, error: "Load the page first to get a session." });
    let asked: ApprovalRequest;
    try { asked = await readApproval(request); }
    catch (error) {
      return reply({ status: error instanceof RangeError ? 413 : 400, error: error instanceof Error ? error.message : "Bad request." });
    }

    try {
      const { key, revision } = asked;
      return reply(await host.use(document, (server) => {
        const { proposals } = server.snapshot().data;
        const proposal = Object.hasOwn(proposals, key) ? proposals[key] : undefined;
        if (proposal === undefined) return { status: 404, error: "There is no such proposal." };
        // Fail closed: without a record of who opened the proposing writer, its author could approve it.
        const author = ownerOf(document, proposal.by);
        if (author === undefined) {
          return { status: 409, proposal, error: "The server cannot tell who made this proposal. Propose it again." };
        }
        if (author === session) return { status: 403, proposal, error: "Someone else must approve your proposal." };
        if ((proposal.revision ?? null) !== revision) {
          return { status: 409, proposal, error: "This proposal has changed. Review the current version before approving." };
        }
        return approve(server, key, proposal);
      }));
    } catch {
      return reply({ status: 500, error: "Could not complete approval. Check the proposal before retrying." });
    }
  };
}

/**
 * Runs synchronously, in the document's write queue, so no other batch lands between these steps.
 * The change and the proposal's new status share one commit: both land, or neither.
 */
function approve(server: ServerDocument<Shape>, key: string, proposal: Proposal): Outcome {
  if (proposal.status === "applied") return { status: 200, proposal };
  if (proposal.status === "conflict") return { status: 409, proposal, error: "Revise this proposal before approving it." };

  const { reason } = server.act(approval.apply, { key });
  if (reason === undefined) return { status: 200, proposal: { ...proposal, status: "applied" } };
  // Nothing was committed. Keep the proposal, with why it can no longer be made and what is there now.
  const { current = null } = (reason.detail ?? {}) as { readonly current?: string | null };
  const conflict: Proposal = { ...proposal, status: "conflict", reason: CONFLICTS.get(reason.code) ?? "It can no longer be made.", current };
  server.write((state) => { state.proposals.set(key, conflict); });
  return { status: 409, proposal: conflict };
}

/** One text for each code that approval refuses with. */
const CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["textDeleted", "The selected text was deleted."],
  ["textChanged", "The selected text changed."],
  ["textFormatted", "The selected text now has formatting."],
  ["cardGone", "The card is no longer on the board."],
  ["cardMoved", "The card has moved to another column."],
  ["doingLimit", `Doing already has ${DOING_LIMIT} cards.`],
]);

type Refuse = (code: string, detail?: JsonValue) => never;
type Replace = Extract<Proposal, { kind: "replace" }>;
type Move = Extract<Proposal, { kind: "move" }>;

/** The server's own actions. They are not in the server's `actions`, so no writer can have them run. */
const approval = defineActions(Review, {
  /** Makes the change a proposal asks for, and marks the proposal applied. */
  apply: {
    args: standardSchema((input): input is { readonly key: string } => typeof input === "object" && input !== null &&
      hasExactly(input, ["key"]) && "key" in input && typeof input.key === "string", "Not a proposal's key"),
    run(state, { key }, context) {
      const proposal = state.proposals.get(key) ?? context.refuse("proposalGone");
      if (proposal.kind === "replace") replaceText(state, proposal, context.refuse);
      else moveProposed(state, proposal, context);
      state.proposals.set(key, { ...proposal, status: "applied" });
    },
  },
});

/** Replaces the proposal's range, if it still holds exactly the original plain text. */
function replaceText(state: DocumentState<Shape>, { start, end, original, replacement }: Replace, refuse: Refuse): void {
  const body = state.body;
  const from = body.cursorIndex(start), to = body.cursorIndex(end);
  // A cursor on a deleted character resolves to a nearby gap: do not substitute that range.
  if (from === undefined || to === undefined || from >= to ||
      !isDeepStrictEqual(body.cursorAt(from, "right"), start) || !isDeepStrictEqual(body.cursorAt(to, "left"), end)) {
    return refuse("textDeleted");
  }
  const length = to - from;
  const runs = body.toDelta(from, Math.min(length, MAX_REPLACEMENT));
  // An image would show as U+FFFC, which typed text can also hold: a range with one never matches.
  const current = runs.map(({ insert }) => (typeof insert === "string" ? insert : "\uFFFC")).join("") +
    (length > MAX_REPLACEMENT ? "…" : "");
  if (current !== original || runs.some(({ insert }) => typeof insert !== "string")) refuse("textChanged", { current });
  if (runs.some(({ attributes }) => attributes !== undefined && Object.keys(attributes).length > 0)) {
    refuse("textFormatted", { current });
  }
  body.delete(from, length);
  body.insert(from, replacement);
}

/** Moves the card as the page does, if it is still where the proposal saw it. */
function moveProposed(state: DocumentState<Shape>, { cardId, fromColumn, toColumn }: Move, context: ActionContext<undefined>): void {
  const current = state.order.toArray().includes(cardId) ? state.cards.get(cardId)?.column : undefined;
  if (current === undefined) return context.refuse("cardGone");
  if (current !== fromColumn) context.refuse("cardMoved", { current });
  // `moveCard` also refuses when Doing is full.
  boardActions.moveCard.run(state, { cardId, toColumn }, { ...context, refuse: (code) => context.refuse(code, { current }) });
}

async function readApproval(request: Request): Promise<ApprovalRequest> {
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
  if (typeof input !== "object" || input === null || Object.keys(input).length !== 2 ||
      !("key" in input) || typeof input.key !== "string" || input.key.length === 0 || input.key.length > 100 ||
      !("revision" in input) || (input.revision !== null && !isProposalRevision(input.revision))) {
    throw new TypeError("Expected { key, revision } for the proposal. Reload the page if you are using an older version.");
  }
  return { key: input.key, revision: input.revision };
}
