import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { SyncAction } from "@articollab/sync";

/**
 * The example's users. Anyone can sign in as any of them: a real application checks a password or
 * an identity provider first, then issues the same kind of session.
 */
export const USERS = {
  ana: { name: "Ana", canEdit: true },
  ben: { name: "Ben", canEdit: true },
  cy: { name: "Cy", canEdit: false },
} as const;
export type User = keyof typeof USERS;

export function isUser(input: unknown): input is User {
  return typeof input === "string" && Object.hasOwn(USERS, input);
}

/** The value of `name` in the request's Cookie header. */
function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/**
 * Signed sessions: `<payload>.<HMAC-SHA256>`, where the payload is `{ user, exp }` in base64url. The
 * key is random for each server unless given, so a restart signs everyone out.
 */
export function createSessions(secret: Uint8Array = randomBytes(32), ttl = 12 * 60 * 60 * 1000) {
  const sign = (payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    issue(user: User): string {
      const payload = Buffer.from(JSON.stringify({ user, exp: Date.now() + ttl })).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    /** The signed-in user: a Bearer token, or the same token in the `session` cookie. */
    userOf(request: Request): User | undefined {
      const header = request.headers.get("authorization");
      const token = header?.startsWith("Bearer ") === true ? header.slice(7) : cookie(request, "session");
      const [payload, mac, ...rest] = token?.split(".") ?? [];
      if (payload === undefined || mac === undefined || rest.length > 0) return undefined;
      const expected = Buffer.from(sign(payload)), given = Buffer.from(mac);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
      let claims: unknown;
      try { claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return undefined; }
      if (typeof claims !== "object" || claims === null || !("user" in claims) || !("exp" in claims)) return undefined;
      return isUser(claims.user) && typeof claims.exp === "number" && claims.exp > Date.now() ? claims.user : undefined;
    },
  };
}
export type Sessions = ReturnType<typeof createSessions>;

/**
 * Which user opened each writer session, by list, saved in `file` so that writers keep their
 * sessions across restarts. A real application keeps this next to its users, in its own database.
 */
export async function openWriters(file: string) {
  const owners = new Map<string, User>();
  let text: string | undefined;
  try { text = await readFile(file, "utf8"); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  if (text !== undefined) {
    const saved: unknown = JSON.parse(text);
    if (typeof saved !== "object" || saved === null) throw new Error(`Not a writers file: ${file}`);
    for (const [key, user] of Object.entries(saved)) if (isUser(user)) owners.set(key, user);
  }
  let saving = Promise.resolve();
  return {
    ownerOf: (list: string, clientId: string) => owners.get(`${list}/${clientId}`),
    /** Records the owner and resolves once the file holds it. */
    record(list: string, clientId: string, user: User): Promise<void> {
      owners.set(`${list}/${clientId}`, user);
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

/** List names the page creates; `private-<user>-…` lists are for that user alone. */
export function canOpen(user: User | undefined, list: string): boolean {
  if (user === undefined || !/^[a-z0-9_-]{1,40}$/.test(list)) return false;
  return !list.startsWith("private-") || list.startsWith(`private-${user}-`);
}

/**
 * Whether `user` may perform `action`. A request that names a writer session must come from the
 * user who opened it, and only users who can edit may submit or cancel changes. Resuming a session
 * after a history gap only reads, so its owner may.
 */
export function canDo(user: User | undefined, action: SyncAction, owner: User | undefined, clientId: string | undefined): boolean {
  if (user === undefined) return false;
  if (action === "register" || action === "catchUp") return true;
  if (clientId === undefined || owner !== user) return false;
  return action === "presence" || action === "resume" || USERS[user].canEdit;
}
