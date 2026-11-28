import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createClient, type ServerDocument } from "@articollab/core";
import { Board, cardsIn, COLUMNS, moveCard, type Column, type Shape } from "./board.js";

const MAX_BODY = 16 * 1024;
const DOING_LIMIT = 2;

interface Move {
  readonly cardId: string;
  readonly fromColumn: Column;
  readonly toColumn: Column;
}

type MoveProposal = Move & { readonly id: string; readonly title: string } & (
  { readonly status: "pending" | "applied" } |
  { readonly status: "conflict"; readonly currentColumn: Column | null; readonly reason: string }
);

function isColumn(value: unknown): value is Column {
  return COLUMNS.some((column) => column === value);
}

function readMove(input: object): Move | undefined {
  if (Object.keys(input).some((key) => !["documentId", "cardId", "fromColumn", "toColumn", "replaces"].includes(key)) ||
      !("cardId" in input) || typeof input.cardId !== "string" || input.cardId.length === 0 || input.cardId.length > 100 ||
      !("fromColumn" in input) || !isColumn(input.fromColumn) || !("toColumn" in input) || !isColumn(input.toColumn) ||
      input.fromColumn === input.toColumn) return undefined;
  return { cardId: input.cardId, fromColumn: input.fromColumn, toColumn: input.toColumn };
}

async function readJsonBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (reader === undefined) throw new SyntaxError("Expected a JSON request body.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) {
        void reader.cancel().catch(() => {});
        throw new RangeError("Proposal request is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return input;
}

/** One in-memory proposal per demo host. */
export function createMoveProposalHandler(
  server: ServerDocument<Shape>, documentId: string, notify: () => Promise<void>,
) {
  let proposal: MoveProposal | null = null;
  function reply(status: number, result = proposal, error?: string): Response {
    return Response.json({ proposal: result, ...(error === undefined ? {} : { error }) },
      { status, headers: { "Cache-Control": "no-store" } });
  }

  async function approve(id: string): Promise<Response> {
    if (proposal === null || proposal.id !== id) return reply(409, proposal, "This proposal has changed.");
    const selected = proposal;
    if (selected.status === "applied") return reply(200, selected);
    if (selected.status === "conflict") return reply(409, selected, "Revise this proposal before approving it.");

    // Read and apply synchronously so another writer cannot change the board between these steps.
    const snapshot = server.snapshot();
    const { order, columns } = snapshot.data;
    const currentColumn = order.values.includes(selected.cardId) ? columns[selected.cardId] ?? null : null;
    const destinationCount = order.values.filter((cardId) => columns[cardId] === selected.toColumn).length;
    const reason = currentColumn === null ? "The card is no longer on the board."
      : currentColumn !== selected.fromColumn ? "The card has moved to another column."
      : selected.toColumn === "doing" && destinationCount >= DOING_LIMIT ? "Doing already has two or more cards."
      : undefined;
    if (reason !== undefined) {
      proposal = { ...selected, status: "conflict", currentColumn, reason };
      return reply(409);
    }

    const clientId = server.openClient();
    try {
      const writer = createClient(Board, { clientId, snapshot, onBatch() {} });
      const { batch } = writer.track(() => moveCard(writer, selected.cardId, selected.toColumn,
        cardsIn(writer, selected.toColumn).length));
      if (batch === undefined) throw new Error("The move produced no batch.");
      const { commit } = server.receive(batch);
      proposal = isDeepStrictEqual(commit.operations, batch.operations)
        ? { ...selected, status: "applied" }
        : { ...selected, status: "conflict", currentColumn: null, reason: "The board policy did not accept the move as proposed." };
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
    if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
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
      if (Object.keys(input).some((key) => key !== "documentId" && key !== "id") ||
          !("id" in input) || typeof input.id !== "string" || input.id.length === 0) {
        return reply(400, proposal, "Expected a proposal ID.");
      }
      try { return await approve(input.id); }
      catch { return reply(500, proposal, "Could not complete approval. Check the current proposal before retrying."); }
    }

    const move = readMove(input);
    if (move === undefined) return reply(400, proposal, "Select a card and a different destination column.");
    if ("replaces" in input) {
      if (typeof input.replaces !== "string" || input.replaces.length === 0) {
        return reply(400, proposal, "Expected the proposal ID to revise.");
      }
      if (proposal?.status !== "conflict" || proposal.id !== input.replaces) {
        return reply(409, proposal, "This proposal has changed.");
      }
    } else if (proposal !== null && proposal.status !== "applied") {
      return reply(409, proposal, "Finish reviewing the current proposal first.");
    }

    const { order, columns, titles } = server.snapshot().data;
    if (!order.values.includes(move.cardId) || columns[move.cardId] !== move.fromColumn) {
      return reply(409, proposal, "Select a card in its current column.");
    }
    proposal = { ...move, id: randomUUID(), title: titles[move.cardId] ?? "", status: "pending" };
    return reply(201);
  };
}
