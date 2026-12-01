import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createClient, decodeCursor, type Cursor, type ServerDocument } from "@articollab/core";
import { Note } from "./schema.js";

const MAX_TEXT = 512;
const MAX_BODY = 16 * 1024;

interface Replacement {
  readonly start: Cursor;
  readonly end: Cursor;
  readonly original: string;
  readonly replacement: string;
}

type TextProposal = Replacement & { readonly id: string } & (
  { readonly status: "pending" | "applied" } |
  { readonly status: "conflict"; readonly current: string | null; readonly reason: string }
);

function isSingleLine(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    !/[\r\n\u2028\u2029]/u.test(value) && Array.from(value).length <= MAX_TEXT;
}

function readReplacement(input: object): Replacement {
  if (!("start" in input) || !("end" in input) ||
      !("original" in input) || !isSingleLine(input.original) ||
      !("replacement" in input) || !isSingleLine(input.replacement)) {
    throw new TypeError("Select and enter nonempty single-line text of at most 512 characters.");
  }
  const start = decodeCursor(input.start);
  const end = decodeCursor(input.end);
  if (start.bind !== "right" || start.anchor === null || end.bind !== "left" || end.anchor === null) {
    throw new TypeError("Expected cursors bound to the first and last selected characters.");
  }
  return { start, end, original: input.original, replacement: input.replacement };
}

/** Reads a JSON body of at most 16 KiB; RangeError when it is larger, SyntaxError when it is not JSON. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (reader === undefined) throw new SyntaxError("Expected a JSON request body.");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => {});
        throw new RangeError("Proposal request is too large.");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const input: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  return input;
}

function checkTarget(
  body: ReturnType<typeof createClient<typeof Note.definition>>["state"]["body"], proposal: Replacement,
): { from: number; to: number } | { current: string | null; reason: string } {
  const { start, end, original } = proposal;
  const from = body.cursorIndex(start), to = body.cursorIndex(end);
  // A cursor on a deleted element can resolve to a nearby gap. Do not substitute that range.
  if (from === undefined || to === undefined || from >= to ||
      !isDeepStrictEqual(body.cursorAt(from, "right"), start) ||
      !isDeepStrictEqual(body.cursorAt(to, "left"), end)) {
    return { current: null, reason: "The original range is no longer available." };
  }
  const length = to - from;
  const runs = body.toDelta(from, Math.min(length, MAX_TEXT));
  // An image shows as U+FFFC, which typed text can also hold: a range with one never matches.
  const current = runs.map(({ insert }) => (typeof insert === "string" ? insert : "\uFFFC")).join("") + (length > MAX_TEXT ? "…" : "");
  if (length > MAX_TEXT || current !== original || runs.some(({ insert }) => typeof insert !== "string")) {
    return { current, reason: "The selected text changed." };
  }
  if (runs.some(({ attributes }) => attributes !== undefined && Object.keys(attributes).length > 0)) {
    return { current, reason: "The selected text now has formatting." };
  }
  return { from, to };
}

/** Demo-only proposal state. A new host starts with an empty proposal. */
export function createProposalHandler(
  server: ServerDocument<typeof Note.definition>, documentId: string, notify: () => Promise<void>,
) {
  let proposal: TextProposal | null = null;
  function reply(status: number, result = proposal, error?: string): Response {
    return Response.json({ proposal: result, ...(error === undefined ? {} : { error }) },
      { status, headers: { "Cache-Control": "no-store" } });
  }

  async function approve(id: unknown): Promise<Response> {
    if (proposal === null || proposal.id !== id) return reply(409, proposal, "This proposal has changed.");
    const selected = proposal;
    if (selected.status === "applied") return reply(200, selected);
    if (selected.status === "conflict") return reply(409, selected, "Revise this proposal before approving it.");

    // Validation and submission use the same snapshot and run without yielding to another writer.
    const snapshot = server.snapshot();
    const preview = createClient(Note, { clientId: "proposal-preview", snapshot, onBatch() {} });
    const target = checkTarget(preview.state.body, selected);
    if ("reason" in target) {
      proposal = { ...selected, ...target, status: "conflict" };
      return reply(409);
    }

    const clientId = server.openClient();
    try {
      const writer = createClient(Note, { clientId, snapshot, onBatch() {} });
      const { batch } = writer.track(() => {
        writer.state.body.delete(target.from, target.to - target.from);
        writer.state.body.insert(target.from, selected.replacement);
      });
      if (batch === undefined) throw new Error("The replacement produced no batch.");
      const { commit } = server.receive(batch);
      proposal = isDeepStrictEqual(commit.operations, batch.operations)
        ? { ...selected, status: "applied" }
        : { ...selected, status: "conflict", current: null, reason: "The document policy did not accept the replacement as proposed." };
    } finally {
      server.closeClient(clientId);
    }
    const result = proposal;
    await notify();
    return reply(result.status === "applied" ? 200 : 409, result);
  }

  return async function handleProposal(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/proposal" && request.method === "GET") return reply(200);
    if (request.method !== "POST") return reply(405, proposal, "Use POST for proposal actions.");
    if (request.headers.get("Content-Type")?.split(";", 1)[0] !== "application/json") {
      return reply(400, proposal, "Expected a JSON request body.");
    }

    let input: unknown;
    try { input = await readJsonBody(request); }
    catch (error) {
      return error instanceof RangeError
        ? reply(413, proposal, error.message)
        : reply(400, proposal, "Expected a JSON request body.");
    }
    if (typeof input !== "object" || input === null || !("documentId" in input) || typeof input.documentId !== "string") {
      return reply(400, proposal, "Expected a document ID.");
    }
    if (input.documentId !== documentId) return reply(409, proposal, "The host has started a new document.");

    if (path === "/proposal/approve") {
      if (!("id" in input) || typeof input.id !== "string") return reply(400, proposal, "Expected a proposal ID.");
      try { return await approve(input.id); }
      catch { return reply(500, proposal, "Could not complete approval. Check the current proposal before retrying."); }
    }

    let replacement: Replacement;
    try { replacement = readReplacement(input); }
    catch (error) { return reply(400, proposal, error instanceof Error ? error.message : "Invalid proposal."); }
    if ("replaces" in input) {
      if (typeof input.replaces !== "string") return reply(400, proposal, "Expected the proposal ID to revise.");
      if (proposal?.status !== "conflict" || proposal.id !== input.replaces) {
        return reply(409, proposal, "This proposal has changed.");
      }
    } else if (proposal !== null && proposal.status !== "applied") {
      return reply(409, proposal, "Finish reviewing the current proposal first.");
    }
    proposal = { ...replacement, id: randomUUID(), status: "pending" };
    return reply(201);
  };
}
