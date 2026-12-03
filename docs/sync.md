# Sync adapter

Use `@articollab/sync` to submit edits and receive ordered commits over HTTP or a WebSocket. The client catches up before resubmitting and waits for each batch's acknowledgement before sending the next.

## Install

Install the core and sync packages:

```sh
pnpm add @articollab/core @articollab/sync
```

Articollab 0.13 added `toNodeListener`, `toFetchRequest`, and the `registered` hook. If you use 0.12, follow the [0.12.0 Sync guide](https://github.com/EastSun5566/articollab/blob/v0.12.0/docs/sync.md).

## Serve the routes

Mount `createSyncHandler` under a path such as `/sync/` in your HTTP host. It takes a Fetch API `Request` and returns a `Response`, so frameworks such as Hono accept it directly.

Supply your application's `authorizeWriter` and `saveServerCheckpoint` functions.

```ts
import { createServer, defineDocument, list } from "@articollab/core";
import { createSyncHandler } from "@articollab/sync";

const Board = defineDocument({ items: list<string>() });
const server = createServer(Board);

export const handleSync = createSyncHandler(Board, server, {
  authorize: (request, action) => authorizeWriter(request, action),
  saveCheckpoint: (checkpoint) => saveServerCheckpoint(checkpoint),
});
```

| Route | Method | Purpose |
| --- | --- | --- |
| `clients` | POST `{}` | Open a writer session; `201 { clientId, snapshot }` |
| `batches` | POST batch | Submit the next batch. The commit confirms it when delivered. |
| `commits?since=n` | GET | Every commit after watermark `n`, or `null` when history no longer covers it |
| `events?since=n` | GET | A `text/event-stream` of the commits after `n`, then each new commit; see [Live updates](#live-updates) |
| `rejections` | POST batch | Confirm cancellation when `allowRejections: true`. |
| `presence` | POST `{ clientId, state }` | Share this writer's [presence](#share-presence) when `presence` is enabled. |

Authenticate callers and authorize each request, including the requested `clientId` on submissions and rejections. The handler waits for `saveCheckpoint` before serving a commit. If saving fails, restore the last saved checkpoint and recreate the handler.

`saveCheckpoint` receives the whole server checkpoint after every change, so each save grows with the document and its history. To save only what changed, [persist the server](#persist-the-server) instead.

Use `toNodeListener` from `"@articollab/sync/node"` to serve the handler with Node's `http` module. It streams responses and aborts the request's `signal` when the client disconnects:

```ts
import { createServer as createHttpServer } from "node:http";
import { toNodeListener } from "@articollab/sync/node";

const sync = toNodeListener(handleSync);
createHttpServer((request, response) => {
  if (request.url?.startsWith("/sync/")) sync(request, response);
  else response.writeHead(404).end();
}).listen(8080);
```

## Persist the server

The server store examples require Articollab 0.11 or later. If you are switching an existing server to a store, see [Upgrading from 0.10 to 0.11](upgrading.md#upgrading-from-010-to-011).

A server store appends each change, a few hundred bytes. It writes a full checkpoint only every `compactEvery` changes (1,000 by default) or `compactBytes` of them (16 MiB by default), whichever comes first. With a file store:

```ts
import { defineDocument, list } from "@articollab/core";
import { createSyncHandler, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";

const Board = defineDocument({ items: list<string>() });
const persisted = await openServer(Board, await openFileServerStore("data/board"));

export const handleSync = createSyncHandler(Board, persisted.server, {
  persist: persisted,
  authorize: (request, action) => authorizeWriter(request, action),
});
```

`openServer` restores the server from the store: its latest checkpoint, then every change saved after it. An empty store starts a new server. It takes the same options as `createServer`, such as `resolve` and `maxHistory`, except `checkpoint`. With `persist`, the handler saves at the same points as with `saveCheckpoint`: before it answers a write and before it pushes a commit. A failed save also answers 503 until you open the server again from the store.

In the next release, writes that arrive while a save is running share the next save: the handler applies them all, saves once, then answers each. Many writers sending at once then wait for a few disk flushes instead of one each.

For Postgres, pass a pool:

```ts
import pg from "pg";
import { openPostgresServerStore } from "@articollab/sync/postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const persisted = await openServer(Board, await openPostgresServerStore({ pool, document: "board-1" }));
```

The store creates the tables `articollab_checkpoints`, `articollab_entries` and `articollab_leases` when they are missing; `table` changes that prefix. Any client with a `query(text, values)` method that returns `{ rows }`, such as [PGlite](https://pglite.dev), works.

Only one server may write a document. Opening a second store for it throws `CheckpointLockedError`: from any host for Postgres. For files, before the next release, only within the process.

In the next release, a file store also takes a lock file, `lock` in its directory, so a second process is refused as well. The holder refreshes it every 10 seconds and removes it on close. If a process stops without closing its store, another takes the lock over:

- **On the same machine**, as soon as that process has exited.
- **Elsewhere**, such as a container replaced by a new one, once the lock goes 30 seconds without a refresh.

Close stores when your process gets `SIGTERM` to release the lock immediately. If a crash leaves `lock.guard` (or `<path>.lock.guard` for a client file store), stop every process using that store before removing the empty guard with `rmdir`. Keep the lock file and saved data. The next open follows the normal takeover rules.

Use the same lock protocol on every host. A shared filesystem must support exclusive directory creation and atomic replacement by rename in the same directory. If it cannot provide both, give each machine its own directory.

With `pool`, the store holds a lease on the document, renewed every third of `leaseTtl` (30 seconds by default). Each write checks the lease in the same statement. If a host stops renewing, for example because it crashed or stalled, another host can open the document once the lease expires. From then on, the first host's writes throw `CheckpointLockedError` instead of landing.

Instead of a pool, you can pass `client`, one dedicated connection per open document. The store then holds an advisory lock on that connection's session. Do not open one document with both: a lease does not see an advisory lock. Stop every server that opens a document with `client` before you open it with `pool`.

When you change the server outside the handler, call `await handleSync.notify()` to push any new commits. With `persist`, this flushes the store before broadcasting. With `saveCheckpoint`, save the checkpoint yourself before calling `notify()`.

Without the handler, call `await persisted.flush()` after each change and before you tell anyone about it. Call `await persisted.close()` when the server stops. It finishes pending writes and waits for the store to release its lock. You can then reopen that document.

With a dedicated Postgres connection, close it after the store finishes closing. Use `finally` so a failed unlock also discards the connection.

```ts
try {
  await persisted.close();
} finally {
  await client.end();
}
```

To keep the log somewhere else, implement a [`ServerStore`](reference.md#server-persistence).

## Serve many documents

`createSyncHost` serves every document of one schema from one handler. It opens a document when a request first needs it and unloads it when no one uses it:

```ts
import { join } from "node:path";
import { createSyncHost, openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";

export const host = createSyncHost(Board, {
  open: async (id) => openServer(Board, await openFileServerStore(join("data", id))),
  authorizeDocument: (request, id) => canOpenBoard(request, id),
  authorize: (request, { document, action, clientId }) => canWrite(request, document, action, clientId),
});
```

Mount the host under `/sync/`. Each writer connects to its document's path; nothing else changes on the client:

```ts
const sync = await connectSync(Board, { transport: createHttpTransport({ url: "https://example.com/sync/board-1/" }) });
// WebSocket: createWebSocketTransport({ url: "wss://example.com/sync/board-1/socket" }), with host.accept(socket, request)
```

- **Routing.** The document ID is the path segment before the route: `board-1` in `/sync/board-1/batches`. It must match `^[A-Za-z0-9._~-]{1,200}$`, or the host answers 404. To read it from somewhere else, pass `documentId(request)`.
- **Authorization.** `authorizeDocument` runs before the document is opened, so a refused request can neither load nor create a document. `authorize` works as for one handler, with the `document` added.
- **Opening.** `open(id)` runs once, even when requests arrive together. Return `undefined` for a document that does not exist, and the host answers 404. Any document `open` returns becomes available, so an `open` that creates a new store for every ID lets writers create documents.
- **Unloading.** A document with no request, event stream or socket for `idleTimeout` (60 seconds by default) is unloaded: the host closes its handler, then calls `close()`, which saves the rest and releases its lock. The next request opens it again.
- **Capacity.** At most `maxDocuments` documents are loaded at once (1,000 by default), counting those still closing. At the limit, opening another waits for a closing one, or first unloads the least recently used idle one. When every document is in use, the host answers 503 with `Retry-After`.
- **Failures.** When a document's storage fails, the host unloads it at once. The next request opens it again from its store, and writers resubmit what was not saved. Errors from `open`, from closing and from storage go to `onError(error, id)`.
- **Server-side changes.** `await host.use(id, (server) => …)` runs a change in the document's write queue, then saves it and pushes it to writers. `host.restore(id, snapshot)` restores a [version](#versions-and-restore).

`host.documents` lists the open documents. `host.close()` unloads them all.

With Postgres, give every document's store the same [pool](#persist-the-server). A few connections then serve however many documents are open, and a host that stalls past its lease stops writing documents another host has taken over. To run several hosts, see [Run several servers](#run-several-servers).

## Run several servers

In the next release, several hosts can share the documents of one database. With Postgres stores on a [pool](#persist-the-server), one host at a time holds each document's lease and serves it. Send each document's requests to that host.

### Route by document

The simplest way is to route by document ID at the load balancer, so all of a document's requests reach the same host. For example, with nginx, hash the ID in `/sync/<id>/…`:

```nginx
map $uri $articollab_document { ~^/sync/(?<id>[^/]+)/ $id; default ""; }
map $http_upgrade $connection_upgrade { default upgrade; "" close; }

upstream sync {
  hash $articollab_document consistent;
  server 10.0.0.5:3000;
  server 10.0.0.6:3000;
}

server {
  location /sync/ {
    proxy_pass http://sync;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off; # Event streams.
    proxy_read_timeout 1h;
  }
}
```

Consistent hashing moves only a few documents when a host joins or leaves. A moved document's new host cannot open it until the old one releases it, so also forward, as below.

### Forward to the holder

Give each store the address other hosts reach this one at, and let the host forward requests for documents another host holds:

```ts
import { createSyncHost, forwardRequest, openServer } from "@articollab/sync";
import { forwardUpgrade, toFetchRequest, toNodeListener } from "@articollab/sync/node";
import { openPostgresServerStore } from "@articollab/sync/postgres";

const address = "http://10.0.0.5:3000"; // This host, as other hosts reach it.

export const host = createSyncHost(Board, {
  open: async (id) => openServer(Board, await openPostgresServerStore({ pool, document: id, address })),
  forward: forwardRequest,
});

http.on("request", toNodeListener(host));
http.on("upgrade", async (incoming, socket, head) => {
  const holder = await host.holderOf(toFetchRequest(incoming));
  if (holder !== undefined) { forwardUpgrade(incoming, socket, head, holder); return; }
  sockets.handleUpgrade(incoming, socket, head, (ws) => { /* host.accept(ws, toFetchRequest(incoming)) as before */ });
});
```

- **What is forwarded.** When `open` fails because another host holds the document, the store's `CheckpointLockedError` names that host as `holder`. The host forwards the request there with every header, event streams included, and the holder authorizes it again. Let that error out of your `open`.
- **Without `forward`.** The host answers 421 with `{ error, holder }`, for your own proxy to act on.
- **Use an internal address.** Make `address` one that other hosts can reach, not a public one. Clients can read it too, in a 421 answer or the close reason of a socket the host refuses, so forward requests and upgrades when it should stay private.
- **No forwarding loops.** A request another host forwarded is never forwarded again: it gets 503.
- **Unreachable holder.** Such a request gets 502, as does a socket whose holder sends nothing back within `forwardUpgrade`'s `timeout`, 10 seconds by default. Clients retry either way.

### When the holder changes

- **A host stops with `host.close()`.** It saves and releases its leases at once, and the next request opens each document on another host.
- **A host crashes.** Its leases expire after `leaseTtl`, 30 seconds by default. Until then, requests for its documents get 502 or 503, and clients retry.
- **Writers carry on.** Writer sessions are saved with the document, so writers keep their sessions and resubmit what was not saved.
- **Presence and pushes.** These live on the holder. Forwarded event streams and sockets end when it stops, and clients reconnect.

The [several servers example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#several-servers) runs two hosts behind a front that knows nothing about documents.

## Versions and restore

A version is a snapshot of the document: save what `server.snapshot()` returns, as JSON, wherever your application keeps its data. In the next release, `handler.restore(snapshot)` brings the document back to it:

```ts
// Save a version, for example when a user names one.
await db.versions.insert({ document: "board-1", name, snapshot: JSON.stringify(server.snapshot()) });

// Restore it later.
const version = await db.versions.find(id);
const restored = await handleSync.restore(JSON.parse(version.snapshot));
// restored?.commit.serverSeq is the new commit; undefined means nothing differed.
```

With a host, call `host.restore(id, snapshot)` for a document.

- **A new commit.** The restore does not rewrite history. It is one commit that changes only what differs, and every writer receives it as any other change. To undo a restore, save a version first and restore that one.
- **Checked by `resolve`.** The server's policy checks the restore like any writer's batch, so a policy that drops or rewrites operations applies to it too.
- **Concurrent edits merge.** It runs in the write queue. Edits that writers send meanwhile, or that an offline writer sends later, merge with it.
- **Identity.** Text and List elements that both the document and the version hold keep their identity, so cursors and selections in unchanged text stay in place. Elements deleted since the version are inserted again as new elements.
- **Same schema.** A snapshot of another schema rejects with `WireDecodeError`. Restore a version with the schema it was saved with.

To restore from a client instead, call [`restoreSnapshot(doc, snapshot)`](reference.md#restore-a-snapshot): it makes the same edits as one batch of that writer. The [rich text example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#save-and-restore-versions) saves, previews and restores versions.

## Authenticate writers

Authenticate every request, then check that a request naming a writer session comes from whoever opened it. Writer IDs are not secrets: they are numbered in order (`client-1`, `client-2`, …), and other writers see them in presence and commits.

Use `registered` to record who opened each session. The handler passes in the registration request after saving the new session and before answering. Check the recorded owner in `authorize`:

```ts
export const handleSync = createSyncHandler(Board, server, {
  // Save the owner with your users, next to the server's store: writers keep their sessions across restarts.
  registered: (request, { clientId }) => writers.save(clientId, userOf(request)),
  authorize: (request, { action, clientId }) => {
    const user = userOf(request); // For example, from a signed session cookie.
    if (user === undefined) return false;
    if (action === "register" || action === "catchUp") return true;
    // Submissions, rejections, presence and resuming name a session: only its owner may use it.
    return clientId !== undefined && writers.owner(clientId) === user.id &&
      (action === "presence" || action === "resume" || user.canEdit);
  },
});
```

- If `registered` throws or rejects, the handler closes the session and answers 500, so no session without an owner can be used.
- It runs outside the write queue: a slow database delays only that registration.
- A host's `registered` also receives the `document`, as its `authorize` does.
- Over WebSocket, `authorize` sees the upgrade request for every message on the socket. Browsers cannot set headers on a WebSocket, so rely on a cookie, and pass the upgrade request with [`toFetchRequest`](#use-websocket) to keep it.

The [React todo example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#react-todo-list) signs in writers this way, with a read-only user and private lists.

## Connect a client

```ts
import { createHttpTransport, connectSync } from "@articollab/sync";

const transport = createHttpTransport({
  url: "https://example.com/sync/",
  headers: () => ({ authorization: `Bearer ${token}` }),
});
const sync = await connectSync(Board, { transport });

sync.doc.state.items.push("Sent automatically");
sync.on("status", (status) => console.log(status));
```

`connectSync` opens a writer session and schedules submissions as you edit. Call `await sync.sync()` to run a pass now. It resolves `true` once all pending batches are acknowledged. When the app comes back online, call it to catch up immediately.

## Persist checkpoints

To keep unsent edits across reloads, pass a `store` when you call `connectSync`. Built-in stores require Articollab 0.8 or later. Use the same `Board` and `transport` as above.

```ts
import { connectSync, openIndexedDbStore } from "@articollab/sync";

const store = await openIndexedDbStore({ database: "my-app", key: `${documentId}:writer` });
const sync = await connectSync(Board, { transport, store });
```

The store restores the same writer and pending edits after a reload. If another tab holds the store's Web Lock, opening it throws `CheckpointLockedError`. Call `sync.close()` when the writer is done to release the store.

### Open the same key in several tabs

`slots` requires [Articollab 0.10 or later](reference.md#compatibility).

One stored writer belongs to one tab at a time. To let several tabs edit, give the key `slots`:

```ts
const store = await openIndexedDbStore({ database: "my-app", key: `${documentId}:writer`, slots: 8 });
console.log(store.slot); // 0 in the first tab, 1 in the second, …
```

Each tab takes a free slot and is its own writer, with its own session, pending edits, undo history and presence. Tabs see each other's edits through the server, as other devices do, so not while offline.

- When a tab closes, the browser releases its lock, and the next tab that opens takes that slot over, including edits the closed tab had not sent yet.
- Free slots with pending edits are taken first, then slots with a saved checkpoint, then the lowest.
- Opening throws `CheckpointLockedError` only when every slot is held, so at most `slots` writers of a key are open at once in one browser profile.
- Each slot keeps its session across reloads. A session is registered only when a tab takes an empty slot, as without `slots`.
- Slot 0 is the key itself, so a writer saved without `slots` is kept.

Include the document's identity in the storage key, and verify that it matches the server document before calling `connectSync`. The same rule applies to file paths. The lock coordinates access to one stored writer; your application binds that writer's checkpoint to its [document lineage](recovery.md#persistence-and-lineage).

For a Node.js client, open a file store.

```ts
import { openFileStore } from "@articollab/sync/node";

const sync = await connectSync(Board, { transport, store: await openFileStore("writer.checkpoint.json") });
```

The default file lock uses [`navigator.locks`](https://nodejs.org/download/release/latest-v24.x/docs/api/globals.html#navigatorlocks), which is available from Node.js 24.5. On an earlier Node.js 24 release, pass a lock manager in `openFileStore(path, { locks })`.

Before the next release, give each process its own checkpoint file; in the next release, the store takes the lock file `<path>.lock` as server file stores do, so a second process is refused. If the stored checkpoint cannot be decoded, `connectSync` rejects. Inspect the data before clearing it.

For application-managed storage, pass a checkpoint decoded with `decodeClientCheckpoint` and a `save` callback instead. Local edits queue a save even when a network request is pending.

## Live updates

The client opens a server-sent events (SSE) stream after catching up. It pauses polling while the stream is open. On EOF or a retryable error, it catches up and reconnects. If your host lacks SSE support, pass `push: false` to poll instead.

```ts
sync.on("push", (state) => setLiveIndicator(state === "open")); // "off" | "connecting" | "open"
```

If you use `EventSource` directly, fetch and apply `GET /commits` from the last applied sequence before reconnecting after an unexpected end. Apply that catch-up before opening another stream, especially after [the stream queue fills](reference.md#sync-adapter).

## Use WebSocket

WebSocket requires [Articollab 0.10 or later](reference.md#compatibility).

Over a WebSocket, a writer's requests and pushes share one connection. That suits frequent presence updates, such as carets, and hosts built around sockets. HTTP with SSE stays the simpler default: it passes through proxies and CDNs that stream responses, and headers carry authorization.

The same handler serves both. Give `accept` each socket with its upgrade request: `authorize` sees that request for every message on the socket. With Node.js and the [`ws`](https://github.com/websockets/ws) package, `toFetchRequest` turns the upgrade request into a `Request` with all its headers, including cookies and `Authorization`:

```ts
import { WebSocketServer } from "ws";
import { toFetchRequest } from "@articollab/sync/node";

const sockets = new WebSocketServer({ noServer: true });
httpServer.on("upgrade", (incoming, socket, head) => {
  sockets.handleUpgrade(incoming, socket, head, (ws) => {
    const connection = handleSync.accept(ws, toFetchRequest(incoming));
    ws.on("message", (data) => connection.message(Array.isArray(data) ? Buffer.concat(data) : data));
    ws.on("close", () => connection.close());
  });
});
```

Deno, Bun and Cloudflare Workers sockets also have `send` and `close`. In Deno:

```ts
Deno.serve((request) => {
  if (request.headers.get("upgrade") !== "websocket") return handleSync(request);
  const { socket, response } = Deno.upgradeWebSocket(request);
  const connection = handleSync.accept(socket, request);
  socket.onmessage = (event) => connection.message(event.data);
  socket.onclose = () => connection.close();
  return response;
});
```

On the client, swap the transport:

```ts
import { connectSync, createWebSocketTransport } from "@articollab/sync";

const transport = createWebSocketTransport({ url: () => `wss://example.com/sync/socket?token=${token}` });
const sync = await connectSync(Board, { transport });
```

Browsers cannot set headers on a WebSocket, so authenticate with a cookie or a token in the URL; a function `url` is read before each connection. `authorize` receives the upgrade request for every message. The socket opens on first use and reopens after it drops, and `sync.close()` closes it. Errors use the same statuses as HTTP, as `SyncRequestError`.

## Share presence

Presence requires [Articollab 0.10 or later](reference.md#compatibility).

Presence is what each writer wants the others to see right now, such as a name and a selection, but that is not part of the document. Enable it on the handler and the client, and it travels over the same push channel:

```ts
const handleSync = createSyncHandler(Board, server, { presence: {} });
const transport = createHttpTransport({ url: "https://example.test/sync/" });
const sync = await connectSync(Board, { transport, presence: {} });

sync.presence.set({ name: "Ann", editing: "items" });
sync.presence.on("change", (peers) => {
  for (const [clientId, state] of peers) console.log(clientId, state);
});
```

`peers` holds every other writer's latest state, never your own. A state is any JSON value; pass a `schema` to either side to validate it, as with [payloads](collections.md#validate-payloads).

The client sends its state again every 10 seconds, and the handler drops a state it has not received for 30 seconds, so a closed tab disappears on its own. `set(null)` or `sync.close()` removes it at once, and so does a WebSocket closing or `server.closeClient()`. To share a text selection, send [cursors](collections.md#stable-positions-with-cursors) and resolve them with `decodeCursor()` and `cursorIndex()` on arrival.

Presence lives only in the handler's memory: it is not saved, not part of checkpoints or history, and not shared between server instances. Delivery is best-effort, and while the push channel is down `peers` is empty.

## Status and failures

| Status | Meaning | What happens next |
| --- | --- | --- |
| `idle` | Caught up and nothing pending | Waits for pushed commits, or polls |
| `syncing` | A pass is running | — |
| `retrying` | A network request failed | Catches up before retrying |
| `blocked` | Pending work cannot replay (`doc.replayConflict`) | Receives commits while waiting for the conflict to clear |
| `gap` | History no longer covers this writer's watermark, and it could not resume | Stops; pending work and the checkpoint are kept |
| `failed` | An unrecoverable error | Stops syncing. Inspect `sync.error`. |
| `closed` | `close()` was called | Later responses are ignored |

If you choose to discard blocked work, call `rejectPending()`. It cancels batches pending when you call it and catches up first to confirm any edits the server already accepted. Each cancelled batch is reported by the document's [`transform`](server-wire.md#accept-transform-or-reject) event, so ignore those events while your own call runs.

When the server's history no longer reaches a writer, for example after a long time offline, the next release resumes it.

1. It asks the handler for the current snapshot and how far the server got with this writer's session.
2. It [rebases](recovery.md#coming-back-after-a-long-time-offline) the document onto that snapshot.
3. It sends the edits the server has not processed, in the same session.

Editors update in place. To tell the user, listen for it:

```ts
sync.doc.on("change", (event) => {
  if (event.origin === "rebase") notify("Caught up with the latest version; your unsent edits were kept.");
});
```

The client stops in `gap` instead in four cases:

- with `resume: false`;
- with a transport without `resume`;
- for a session the server closed;
- when `authorize` refuses the `"resume"` action.

Then preserve the checkpoint if pending work remains. With an empty pending queue, call `restartFromSnapshot()` and use the returned client. Close the old session on the server if your application manages sessions.

If `sync.error` is a `SyncRequestError` with `code: "watermark_ahead"`, the client has already seen a sequence newer than the server's. For example, the client may be at sequence 12 after the server was restored to sequence 8. Preserve the client checkpoint and check the server's document identity and saved history. If the server was rolled back, restore the authoritative checkpoint and log before reconnecting. To start over with a different document, use a fresh checkpoint key and writer session.

See the [reference](reference.md#sync-adapter) for exact retry, persistence and shutdown behavior.

[Previous: Recovery](recovery.md) · [Next: React](react.md)
