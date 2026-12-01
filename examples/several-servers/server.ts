import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createSyncHost, forwardRequest, openServer } from "@articollab/sync";
import { toNodeListener } from "@articollab/sync/node";
import { openPostgresServerStore } from "@articollab/sync/postgres";
import { createBrowserAssetHandler } from "../shared/assets.ts";
import { Notes } from "./schema.js";

/** The one document this example serves. */
const DOCUMENT = "notes";

async function listen(http: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => { http.off("error", reject); resolve(); });
  });
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A TCP listener.
}

/**
 * One sync host on its own port, as on its own machine, with its own pool of the shared database.
 * It records its address with each lease it takes, and forwards requests for a document another
 * host holds to that host.
 */
async function startHost(name: string, database: PGlite, leaseTtl: number) {
  const pool = { query: database.query.bind(database) };
  const http = createHttpServer();
  const address = await listen(http);
  const host = createSyncHost(Notes, {
    open: async (id) => id !== DOCUMENT ? undefined
      : openServer(Notes, await openPostgresServerStore({ pool, document: id, address, leaseTtl })),
    forward: forwardRequest,
  });
  http.on("request", toNodeListener(host));
  const state = { name, address, host, running: true, requests: 0 };
  return Object.assign(state, {
    /** Stops the host as a deploy would: it saves, releases its leases and stops answering. */
    async stop(): Promise<void> {
      if (!state.running) return;
      state.running = false;
      await host.close();
      http.closeAllConnections();
      await new Promise((resolve) => { http.close(resolve); });
    },
  });
}

/** Headers that belong to one connection, not to the request or response. */
const HOP_BY_HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-encoding", "content-length"];

/**
 * Two hosts sharing one PGlite database, behind a front that hands each sync request to the next
 * running host in turn, as a load balancer that knows nothing about documents would. A host that
 * does not hold the document forwards the request to the one that does. `leaseTtl` is how long a
 * stopped host's lease outlives it if it does not release it.
 */
export async function startSeveralServers(options: { leaseTtl?: number } = {}) {
  const database = new PGlite();
  const leaseTtl = options.leaseTtl ?? 5000;
  const hosts = [await startHost("A", database, leaseTtl), await startHost("B", database, leaseTtl)];
  const directory = import.meta.dirname;
  const javascript = "text/javascript; charset=utf-8";
  const assets = createBrowserAssetHandler(new Map([
    ["/", { file: join(directory, "index.html"), type: "text/html; charset=utf-8" }],
    ["/shared/sync-ui.js", { file: join(directory, "../shared/sync-ui.js"), type: javascript }],
    ...["page", "schema"].map((name) => [`/several-servers/${name}.js`, { file: join(directory, `${name}.js`), type: javascript }] as const),
  ]));

  /** The name of the host whose lease is current, if any. */
  async function holder(): Promise<string | null> {
    try {
      const { rows } = await database.query<{ address: string | null }>(
        "SELECT address FROM articollab_leases WHERE document = $1 AND owner IS NOT NULL AND expires_at > now()", [DOCUMENT]);
      return hosts.find((each) => each.address === rows[0]?.address)?.name ?? null;
    } catch { return null; } // No lease table before the first open.
  }

  let next = 0;
  /** Passes a sync request to the next running host, without telling it which host holds what. */
  async function balance(request: Request): Promise<Response> {
    const running = hosts.filter((each) => each.running);
    if (running.length === 0) return Response.json({ error: "No host is running" }, { status: 503 });
    const target = running[next++ % running.length]!;
    target.requests++;
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    try {
      const response = await fetch(new URL(url.pathname + url.search, target.address), {
        method: request.method, headers, signal: request.signal, ...(body === undefined ? {} : { body }),
      });
      const passed = new Headers(response.headers);
      for (const name of HOP_BY_HOP) passed.delete(name);
      return new Response(response.body, { status: response.status, headers: passed });
    } catch {
      return Response.json({ error: `Host ${target.name} could not be reached` }, { status: 502, headers: { "Retry-After": "1" } });
    }
  }

  async function control(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/status" && request.method === "GET") {
      return Response.json({
        holder: await holder(),
        hosts: hosts.map(({ name, running, requests }) => ({ name, running, requests })),
      }, { headers: { "Cache-Control": "no-store" } });
    }
    const stop = /^\/hosts\/([AB])\/stop$/.exec(path);
    if (stop !== null && request.method === "POST") {
      await hosts.find((each) => each.name === stop[1])!.stop();
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "Unknown route" }, { status: 404 });
  }

  const sync = toNodeListener(balance), controls = toNodeListener(control);
  const front = createHttpServer((request, response) => {
    const path = (request.url ?? "/").split("?", 1)[0]!;
    if (path.startsWith("/sync/")) { sync(request, response); return; }
    if (assets(request, response)) return;
    controls(request, response);
  });
  const url = await listen(front);
  let closing: Promise<void> | undefined;
  return {
    url, hosts, holder,
    close(): Promise<void> {
      return closing ??= (async () => {
        front.closeAllConnections();
        await new Promise((resolve) => { front.close(resolve); });
        for (const each of hosts) await each.stop();
        await database.close();
      })();
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const servers = await startSeveralServers();
  console.log("Open " + servers.url + " in your browser. Press Ctrl+C to close.");
  function stop(): void {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void servers.close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
