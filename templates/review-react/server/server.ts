import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { createSyncHost, openServer } from "@articollab/sync";
import { openFileServerStore, toFetchRequest, toNodeListener } from "@articollab/sync/node";
import { Review } from "../src/schema.ts";
import { presenceSchema } from "../src/presence.ts";
import { reviewPolicy } from "./policy.ts";
import { createReviewHandler, type ReviewedDocument } from "./review.ts";
import { openSessions, openWriters } from "./sessions.ts";

const root = join(import.meta.dirname, "..");

export interface StartOptions {
  /** 0 picks a free port. */
  readonly port?: number;
  /** Where each document keeps its own directory of saved changes, next to the session files `.session-secret` and `.writers.json`. */
  readonly data?: string;
  /** Serve the app through Vite, with hot reload, instead of from dist/. */
  readonly dev?: boolean;
}

/**
 * One Node.js server for the whole app:
 * - `/sync/<document>/…`: Articollab's HTTP routes, and `/sync/<document>/socket` for WebSocket;
 * - `/review/<document>/approve`: approves a proposal, see review.ts;
 * - everything else: the app, from Vite in development or from dist/ after `npm run build`.
 */
export async function start({ port = 5173, data = join(root, "data"), dev = false }: StartOptions = {}) {
  const sessions = await openSessions(join(data, ".session-secret"));
  const writers = await openWriters(join(data, ".writers.json"));
  // The writers each open document trusts (approval's own), and its policy.
  const reviewed = new Map<string, ReviewedDocument>();
  // Every document of the Review schema, each opened from its own directory on first use.
  const host = createSyncHost(Review, {
    open: async (id) => {
      const trusted = new Set<string>();
      const resolve = reviewPolicy(trusted);
      const opened = await openServer(Review, await openFileServerStore(join(data, id)), { resolve });
      const entry = { trusted, resolve };
      reviewed.set(id, entry);
      return {
        server: opened.server,
        flush: () => opened.flush(),
        async close() {
          if (reviewed.get(id) === entry) reviewed.delete(id);
          await opened.close();
        },
      };
    },
    presence: { schema: presenceSchema },
    // Anyone with a session may open any note; names starting with "." are the session files.
    // Check here who may open which note.
    authorizeDocument: (request, id) => sessions.sessionOf(request) !== undefined && !id.startsWith("."),
    // Who opened each writer session: later requests that name it must come from the same session.
    registered: async (request, { document, clientId }) => {
      const session = sessions.sessionOf(request);
      if (session === undefined) throw new Error("authorizeDocument admitted only requests with a session");
      await writers.record(document, clientId, session);
    },
    authorize: (request, { document, action, clientId }) => {
      const session = sessions.sessionOf(request);
      if (session === undefined) return false;
      if (action === "register" || action === "catchUp") return true;
      // Submissions, rejections and presence name a writer session: only its owner may use it.
      return clientId !== undefined && writers.ownerOf(document, clientId) === session;
    },
  });
  const sync = toNodeListener(host);
  const review = toNodeListener(createReviewHandler({
    host,
    reviewed: (id) => reviewed.get(id),
    sessionOf: (request) => sessions.sessionOf(request),
    ownerOf: (document, clientId) => writers.ownerOf(document, clientId),
  }));

  const http = createServer();
  const app = dev ? await viteApp(http) : { listener: distApp(), close: async () => {} };
  http.on("request", (request, response) => {
    if ((request.url ?? "/").startsWith("/sync/")) { sync(request, response); return; }
    if ((request.url ?? "/").startsWith("/review/")) { review(request, response); return; }
    // The page gets the session cookie its sync requests then carry.
    sessions.issue(request, response);
    app.listener(request, response);
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on("upgrade", (incoming, socket, head) => {
    if (!/^\/sync\/[^/]+\/socket(\?|$)/.test(incoming.url ?? "")) {
      if (!dev) socket.destroy(); // In development, Vite's hot reload takes its own upgrades.
      return;
    }
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      // With the upgrade request's headers, so authorize sees the session cookie for every message.
      const connection = host.accept(ws, toFetchRequest(incoming));
      ws.on("message", (message) => { connection.message(Array.isArray(message) ? Buffer.concat(message) : message); });
      ws.on("error", () => { connection.close(); });
      ws.on("close", () => { connection.close(); });
    });
  });

  await new Promise<void>((resolve) => { http.listen(port, "127.0.0.1", resolve); });
  const address = http.address();
  const url = `http://localhost:${typeof address === "object" && address !== null ? address.port : port}`;
  return {
    url,
    async close(): Promise<void> {
      for (const ws of sockets.clients) ws.terminate();
      await app.close(); // Vite's hot reload sockets would keep the server open.
      await host.close();
      await new Promise<void>((resolve) => { http.close(() => { resolve(); }); http.closeAllConnections(); });
    },
  };
}

type Listener = (request: IncomingMessage, response: ServerResponse) => void;

/** Vite as middleware, sharing this server for its hot reload socket. */
async function viteApp(http: ReturnType<typeof createServer>): Promise<{ listener: Listener; close(): Promise<void> }> {
  const { createServer: createVite } = await import("vite");
  const vite = await createVite({ root, server: { middlewareMode: true, hmr: { server: http } }, appType: "spa" });
  return { listener: (request, response) => { vite.middlewares(request, response); }, close: () => vite.close() };
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
};

/** The built app from dist/, with index.html for every other path, so /notes/<id> links work. */
function distApp(): Listener {
  const dist = join(root, "dist");
  return (request, response) => {
    let path: string;
    try {
      path = normalize(decodeURIComponent((request.url ?? "/").split("?", 1)[0]!)).replace(/^(\.\.[/\\])+/, "");
    } catch {
      response.writeHead(400).end("Bad path"); // A malformed escape such as %E0.
      return;
    }
    const file = join(dist, path);
    const send = (target: string) => readFile(target).then((body) => {
      response.writeHead(200, { "Content-Type": types[extname(target)] ?? "application/octet-stream" });
      response.end(body);
    });
    (file.startsWith(dist) && extname(file) !== "" ? send(file) : Promise.reject(new Error("Not a file")))
      .catch(() => send(join(dist, "index.html")))
      .catch(() => { response.writeHead(404).end("Run `npm run build` first, or `npm run dev`."); });
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await start({ port: Number(process.env.PORT ?? 5173), dev: process.argv.includes("--dev") });
  console.log(`Open ${server.url} in two windows. Press Ctrl+C to stop.`);
  const stop = () => { void server.close().then(() => process.exit(0)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
