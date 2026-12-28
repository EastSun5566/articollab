import { createClient, type DocumentSnapshot, type ServerDocument } from "@articollab/core";
import type { SyncHandler } from "@articollab/sync";
import { readJsonBody } from "./proposal.ts";
import { Note, tables } from "./schema.js";

const MAX_NAME = 80;
const MAX_VERSIONS = 50;

interface Version {
  readonly number: number;
  readonly name: string;
  readonly serverSeq: number;
  readonly savedAt: string;
  /** What `server.snapshot()` returned. A real application stores it as JSON in its database. */
  readonly snapshot: DocumentSnapshot<typeof Note.definition>;
}

/** The version without its snapshot, as the page lists it. */
const summary = ({ number, name, serverSeq, savedAt }: Version) => ({ number, name, serverSeq, savedAt });

/** A version's text for a preview: its tables row by row, and each image and rule as a placeholder. */
function previewText(snapshot: DocumentSnapshot<typeof Note.definition>): string {
  const version = createClient(Note, { clientId: "preview", snapshot, onBatch() {} });
  return version.state.body.toDelta().map(({ insert }) => {
    if (typeof insert === "string") return insert;
    if ("image" in insert) return "[image]";
    if (!("table" in insert)) return "[rule]";
    const { table } = insert; // `{ id }`, which the editor wrote; a modified page can send anything.
    const id = typeof table === "object" && table !== null && "id" in table && typeof table.id === "string" ? table.id : "";
    const rows = tables.read(version.state, id).toArray();
    return rows.map((cells) => cells.map((cell) => cell.replaceAll("\n", " ").replaceAll("\uFFFC", "[image]")).join(" | ")).join("\n");
  }).join("");
}

function reply(status: number, body: object): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
const failure = (status: number, error: string) => reply(status, { error });

/**
 * Demo-only versions, kept in memory: a new host starts with none. Saving a version keeps what
 * `server.snapshot()` returns; restoring one is `handle.restore(snapshot)`, a new commit that every
 * writer receives.
 */
export function createVersionHandler(server: ServerDocument<typeof Note.definition>, handle: SyncHandler, documentId: string) {
  const versions: Version[] = [];

  /** Reads `{ documentId, ...fields }`, or answers why not. */
  async function readInput(request: Request): Promise<Record<string, unknown> | Response> {
    if (request.headers.get("Content-Type")?.split(";", 1)[0] !== "application/json") return failure(400, "Expected a JSON request body.");
    let input: unknown;
    try { input = await readJsonBody(request); }
    catch (error) { return failure(error instanceof RangeError ? 413 : 400, "Expected a JSON request body."); }
    if (typeof input !== "object" || input === null || !("documentId" in input) || typeof input.documentId !== "string") {
      return failure(400, "Expected a document ID.");
    }
    if (input.documentId !== documentId) return failure(409, "The host has started a new document.");
    return { ...input };
  }

  return async function handleVersions(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/versions") {
      if (request.method === "GET") return reply(200, { versions: versions.map(summary) });
      if (request.method !== "POST") return failure(405, "Use GET or POST.");
      const input = await readInput(request);
      if (input instanceof Response) return input;
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name === "" || /[\r\n\u2028\u2029]/u.test(name) || Array.from(name).length > MAX_NAME) {
        return failure(400, `Enter a single-line name of at most ${MAX_NAME} characters.`);
      }
      if (versions.length >= MAX_VERSIONS) return failure(409, `This demo keeps at most ${MAX_VERSIONS} versions.`);
      const snapshot = server.snapshot();
      const version: Version = {
        number: versions.length + 1, name, serverSeq: snapshot.serverSeq, savedAt: new Date().toISOString(), snapshot,
      };
      versions.push(version);
      return reply(201, { version: summary(version) });
    }

    const match = /^\/versions\/(\d{1,4})(\/restore)?$/.exec(path);
    const version = match === null ? undefined : versions[Number(match[1]) - 1];
    if (version === undefined) return failure(404, "Unknown version.");
    if (match?.[2] === undefined) {
      if (request.method !== "GET") return failure(405, "Use GET.");
      return reply(200, { version: summary(version), text: previewText(version.snapshot) });
    }
    if (request.method !== "POST") return failure(405, "Use POST.");
    const input = await readInput(request);
    if (input instanceof Response) return input;
    try {
      const restored = await handle.restore(version.snapshot);
      return reply(200, { version: summary(version), serverSeq: restored?.commit.serverSeq ?? null });
    } catch {
      return failure(500, "Could not restore this version.");
    }
  };
}
