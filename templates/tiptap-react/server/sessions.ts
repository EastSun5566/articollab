import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  const configured = process.env.SESSION_SECRET;
  if (configured !== undefined) {
    const key = Buffer.from(configured);
    if (key.byteLength < 32) throw new Error("SESSION_SECRET must be at least 32 bytes. Generate it with openssl rand -base64 32.");
    return key;
  }
  async function load(): Promise<Buffer> {
    const key = Buffer.from(await readFile(file, "utf8"), "base64url");
    if (key.byteLength < 32) throw new Error(`Session key file must contain at least 32 decoded bytes: ${file}`);
    return key;
  }
  try { return await load(); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  const made = randomBytes(32);
  const parent = dirname(file);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".session-secret-"));
  const temporary = join(staging, "key");
  let failed = false;
  try {
    await writeFile(temporary, made.toString("base64url"), { flag: "wx", mode: 0o600 });
    // Publish the finished file without replacing another server's key.
    try { await link(temporary, file); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      return await load();
    }
    return made;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { await rm(staging, { recursive: true, force: true }); }
    catch (error) { if (!failed) throw error; }
  }
}

/** Signed anonymous sessions: `<id>.<HMAC-SHA256>` in an HttpOnly cookie. */
export async function openSessions(secretFile: string) {
  const cookieMode = process.env.SESSION_COOKIE_SECURE;
  if (cookieMode !== undefined && cookieMode !== "true" && cookieMode !== "false") {
    throw new Error("SESSION_COOKIE_SECURE must be true or false.");
  }
  const secure = cookieMode === "true";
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
    /** Gives a browser a session or refreshes its cookie when Secure is enabled. */
    issue(incoming: IncomingMessage, outgoing: ServerResponse): void {
      const session = verify(cookieValue(incoming.headers.cookie));
      if (session !== undefined && !secure) return;
      // Reissue with Secure on HTTPS deployments so existing browsers keep their writer sessions.
      const id = session ?? randomUUID();
      const attributes = secure ? "; Secure" : "";
      outgoing.setHeader("Set-Cookie", `${COOKIE}=${id}.${sign(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${YEAR}${attributes}`);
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
