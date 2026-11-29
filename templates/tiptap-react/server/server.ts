import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { createSyncHost, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";
import { Note } from "../src/schema.ts";
import { presenceSchema } from "../src/presence.ts";
import { keepSafeLinks } from "./policy.ts";
import { toNodeListener } from "./node-fetch.ts";

const root = join(import.meta.dirname, "..");

export interface StartOptions {
  /** 0 picks a free port. */
  readonly port?: number;
  /** Where each document keeps its own directory of saved changes. */
  readonly data?: string;
  /** Serve the app through Vite, with hot reload, instead of from dist/. */
  readonly dev?: boolean;
}

/**
 * One Node.js server for the whole app:
 * - `/sync/<document>/…`: Articollab's HTTP routes, and `/sync/<document>/socket` for WebSocket;
 * - everything else: the app, from Vite in development or from dist/ after `npm run build`.
 */
export async function start({ port = 5173, data = join(root, "data"), dev = false }: StartOptions = {}) {
  // Every document of the Note schema, each opened from its own directory on first use.
  const host = createSyncHost(Note, {
    open: async (id) => openServer(Note, await openFileServerStore(join(data, id)), { resolve: keepSafeLinks }),
    presence: { schema: presenceSchema },
    // Add authorizeDocument and authorize here to check who may open and write each document.
  });
  const sync = toNodeListener(host);

  const http = createServer();
  const app = dev ? await viteApp(http) : { listener: distApp(), close: async () => {} };
  http.on("request", (request, response) => {
    if ((request.url ?? "/").startsWith("/sync/")) sync(request, response);
    else app.listener(request, response);
  });

  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (incoming, socket, head) => {
    if (!/^\/sync\/[^/]+\/socket(\?|$)/.test(incoming.url ?? "")) {
      if (!dev) socket.destroy(); // In development, Vite's hot reload takes its own upgrades.
      return;
    }
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      const connection = host.accept(ws, new Request(new URL(incoming.url ?? "/", "http://localhost")));
      ws.on("message", (message) => { connection.message(Array.isArray(message) ? Buffer.concat(message) : message); });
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
