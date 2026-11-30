import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSyncHost, openServer } from "@articollab/sync";
import { openFileServerStore, toNodeListener } from "@articollab/sync/node";
import { createBrowserAssetHandler } from "../shared/assets.ts";
import { canDo, canOpen, createSessions, isUser, openWriters, USERS, type Sessions } from "./auth.ts";
import { editingSchema, Todos } from "./schema.js";

/** The request body as JSON, or `undefined` when it is not JSON or larger than 1 KiB. */
async function readJson(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > 1024) return undefined;
  }
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Example-only localhost host: every list is its own document at /sync/<list>/, saved in its own
 * directory under `directory` and unloaded after `idleTimeout` without writers. POST /login signs a
 * writer in as one of the example's users; every sync request must carry that session, and a
 * request that names a writer session must come from the user who opened it. GET /lists says which
 * shared lists are loaded now. The page's assets are served too.
 */
export async function startTodoServer(options: { directory?: string; idleTimeout?: number; sessions?: Sessions } = {}) {
  const data = options.directory ?? await mkdtemp(join(tmpdir(), "articollab-todo-"));
  const sessions = options.sessions ?? createSessions();
  // Not a list name the page allows, so no list's directory can be this file.
  const writers = await openWriters(join(data, "writers.json"));
  const directory = import.meta.dirname;
  const javascript = "text/javascript; charset=utf-8";
  const assets = createBrowserAssetHandler(new Map([
    ["/", { file: join(directory, "index.html"), type: "text/html; charset=utf-8" }],
    ["/shared/sync-ui.js", { file: join(directory, "../shared/sync-ui.js"), type: javascript }],
    ...["page", "app", "schema"].map((name) => [`/react-todo/${name}.js`, { file: join(directory, `${name}.js`), type: javascript }] as const),
  ]));
  const host = createSyncHost(Todos, {
    // Any list name the URL allows: a new name starts an empty list.
    open: async (list) => openServer(Todos, await openFileServerStore(join(data, list))),
    presence: { schema: editingSchema },
    // Signed in, and the list is shared or the user's own private list.
    authorizeDocument: (request, list) => canOpen(sessions.userOf(request), list),
    // Who opened each writer session: later requests that name it must come from the same user.
    registered: async (request, { document, clientId }) => {
      const user = sessions.userOf(request);
      assert.ok(user !== undefined, "authorizeDocument admitted only signed-in users");
      await writers.record(document, clientId, user);
    },
    authorize: (request, { document, action, clientId }) =>
      canDo(sessions.userOf(request), action, clientId === undefined ? undefined : writers.ownerOf(document, clientId), clientId),
    idleTimeout: options.idleTimeout ?? 10_000,
    onError: (error, list) => { console.error(`List ${list}:`, error); },
  });
  const sync = toNodeListener(host);
  const http = createHttpServer((request, response) => {
    const path = (request.url ?? "/").split("?", 1)[0]!;
    if (path.startsWith("/sync/")) { sync(request, response); return; }
    if (path === "/login" && request.method === "POST") {
      void readJson(request).then((body) => {
        const user = typeof body === "object" && body !== null && "user" in body ? body.user : undefined;
        if (!isUser(user)) {
          response.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          response.end(JSON.stringify({ error: "Unknown user" }));
          return;
        }
        // The page sends the token as a header, so two writers in one page can be different users.
        // A page with one user can rely on the cookie alone.
        const token = sessions.issue(user);
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
          "Set-Cookie": `session=${token}; HttpOnly; SameSite=Strict; Path=/`,
        });
        response.end(JSON.stringify({ token, user, ...USERS[user] }));
      }, () => { response.destroy(); }); // The client went away mid-body.
      return;
    }
    if (path === "/lists" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ loaded: host.documents.filter((list) => !list.startsWith("private-")).toSorted() }));
      return;
    }
    if (assets(request, response)) return;
    request.resume();
    response.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ error: "Unknown route" }));
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => { http.off("error", reject); resolve(); });
  });
  const address = http.address();
  assert.ok(address !== null && typeof address !== "string");
  let closing: Promise<void> | undefined;
  return {
    url: "http://127.0.0.1:" + address.port,
    host,
    directory: data,
    close(): Promise<void> {
      return closing ??= (async () => {
        const stopped = new Promise<void>((resolve, reject) => {
          http.close((error) => { if (error) reject(error); else resolve(); });
          http.closeAllConnections(); // Event streams never end on their own.
        });
        await host.close();
        await stopped;
      })();
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // SESSION_SECRET keeps sessions valid across restarts; otherwise each start signs everyone out.
  const secret = process.env.SESSION_SECRET;
  const host = await startTodoServer(secret === undefined ? {} : { sessions: createSessions(Buffer.from(secret)) });
  console.log("Open " + host.url + " in your browser. Lists are saved in " + host.directory + ". Press Ctrl+C to close.");
  function stop(): void {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void host.close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
