import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSyncHost, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";
import { createBrowserAssetHandler } from "../shared/assets.ts";
import { toNodeListener } from "../shared/fetch-bridge.ts";
import { editingSchema, Todos } from "./schema.js";

/**
 * Example-only localhost host: every list is its own document at /sync/<list>/, saved in its own
 * directory under `directory` and unloaded after `idleTimeout` without writers. GET /lists says
 * which lists are loaded now. The page's assets are served too.
 */
export async function startTodoServer(options: { directory?: string; idleTimeout?: number } = {}) {
  const data = options.directory ?? await mkdtemp(join(tmpdir(), "articollab-todo-"));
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
    idleTimeout: options.idleTimeout ?? 10_000,
    onError: (error, list) => { console.error(`List ${list}:`, error); },
  });
  const sync = toNodeListener(host);
  const http = createHttpServer((request, response) => {
    const path = (request.url ?? "/").split("?", 1)[0]!;
    if (path.startsWith("/sync/")) { sync(request, response); return; }
    if (path === "/lists" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ loaded: host.documents.toSorted() }));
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
  const host = await startTodoServer();
  console.log("Open " + host.url + " in your browser. Lists are saved in " + host.directory + ". Press Ctrl+C to close.");
  function stop(): void {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void host.close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
