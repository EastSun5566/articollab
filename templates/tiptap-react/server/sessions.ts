import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

/*
 * Who is writing. This starter gives each browser an anonymous identity in a signed cookie, so the
 * server can tell writers apart. Replace sessionOf() and issue() with your own sign-in, and keep
 * the checks in server.ts: a request that names a writer session must come from whoever opened it.
 */

const COOKIE = "session";
const YEAR = 365 * 24 * 60 * 60;

/** The value of the session cookie in a Cookie header. */
function cookieValue(header: string | null | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=");
  }
  return undefined;
}

/** The key that signs sessions: SESSION_SECRET, or one made once and kept in `file`. */
async function secret(file: string): Promise<Buffer> {
  if (process.env.SESSION_SECRET !== undefined && process.env.SESSION_SECRET !== "") return Buffer.from(process.env.SESSION_SECRET);
  try { return Buffer.from(await readFile(file, "utf8"), "base64url"); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  const made = randomBytes(32);
  await mkdir(dirname(file), { recursive: true });
  // "wx": if another server made one at the same moment, use that one.
  try { await writeFile(file, made.toString("base64url"), { flag: "wx", mode: 0o600 }); }
  catch { return Buffer.from(await readFile(file, "utf8"), "base64url"); }
  return made;
}

/** Signed anonymous sessions: `<id>.<HMAC-SHA256>` in an HttpOnly cookie. */
export async function openSessions(secretFile: string) {
  const key = await secret(secretFile);
  const sign = (id: string) => createHmac("sha256", key).update(id).digest("base64url");
  const verify = (value: string | undefined): string | undefined => {
    const [id, mac, ...rest] = value?.split(".") ?? [];
    if (id === undefined || mac === undefined || rest.length > 0 || !/^[\w-]{1,64}$/.test(id)) return undefined;
    const expected = Buffer.from(sign(id)), given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given) ? id : undefined;
  };
  return {
    /** The session of a sync request (HTTP or a WebSocket upgrade), if it has a valid one. */
    sessionOf: (request: Request) => verify(cookieValue(request.headers.get("cookie"))),
    /** Gives a browser a session when the page loads, unless it already has a valid one. */
    issue(incoming: IncomingMessage, outgoing: ServerResponse): void {
      if (verify(cookieValue(incoming.headers.cookie)) !== undefined) return;
      const id = randomUUID();
      outgoing.setHeader("Set-Cookie", `${COOKIE}=${id}.${sign(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${YEAR}`);
    },
  };
}

/**
 * Which session opened each writer session, by document, kept in `file` so writers keep their
 * sessions across restarts. A real application keeps this next to its users.
 */
export async function openWriters(file: string) {
  const owners = new Map<string, string>();
  try {
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof saved === "object" && saved !== null) {
      for (const [key, owner] of Object.entries(saved)) if (typeof owner === "string") owners.set(key, owner);
    }
  } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  let saving = Promise.resolve();
  return {
    ownerOf: (document: string, clientId: string) => owners.get(`${document}/${clientId}`),
    /** Records the owner and resolves once the file holds it. */
    record(document: string, clientId: string, session: string): Promise<void> {
      owners.set(`${document}/${clientId}`, session);
      const snapshot = JSON.stringify(Object.fromEntries(owners));
      // One write at a time, each replacing the file whole.
      const write = saving.then(async () => {
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeFile(temporary, snapshot);
        await rename(temporary, file);
      });
      saving = write.catch(() => {});
      return write;
    },
  };
}
