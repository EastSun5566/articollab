# Sync adapter

Connect a writer to a server over HTTP or WebSocket. The sync client sends edits, receives commits in order and catches up after a disconnect.

## Install

Use the same version on both ends. This guide uses protocol 5 and the `clean` option, introduced in 0.27.0.

```sh
pnpm add --save-exact @articollab/core@0.26.1 @articollab/sync@0.26.1
```

For npm 0.25.0, follow the [0.25.0 sync guide](https://github.com/EastSun5566/articollab/blob/v0.25.0/docs/sync.md). Its clients use protocols 2 and 3 and have no `flushLocal()` method.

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

The built-in transports add `articollab-protocol=5` to every request and WebSocket upgrade. The table omits it for readability. For example, a raw HTTP client can send `GET /sync/commits?since=42&articollab-protocol=5`.

| Route | Method | Purpose |
| --- | --- | --- |
| `clients` | POST `{}` | Open a writer session; `201 { clientId, snapshot }`, with `readOnly: true` for one that may only read |
| `batches` | POST batch | Submit the next batch and receive 204. The commit confirms it when delivered. |
| `batches?since=n` | POST batch | Submit and ask for every saved commit after `n`, including this batch’s result. If the server no longer has those commits, it does not process the batch and answers `409 history_gap`: resume first. |
| `commits?since=n` | GET | `{ commits, readOnly }` with every commit after `n`, or `commits: null` for a gap |
| `events?since=n` | GET | An `access` event followed by saved commits after `n`. See [Live updates](#live-updates). |
| `resume` | POST `{ clientId }` | Get a fresh snapshot and the last batch processed for this writer |
| `rejections` | POST batch | Confirm cancellation when `allowRejections: true`. |
| `presence` | POST `{ clientId, state }` | Share this writer's [presence](#share-presence) when `presence` is enabled. |

The HTTP client sends its last applied server sequence with each batch. For example, if you have seen commit 42, a peer writes 43 and your edit becomes 44, the POST can return both 43 and 44 in order. The handler asks `authorize` for `submit` and then for `catchUp` on the same request. If the read is refused, it returns 204 without any commits and the client makes a separate GET.

[Authenticate writers](#authenticate-writers) before they submit or receive changes. The handler waits for `saveCheckpoint` before serving a commit. If a save fails, restore the last saved checkpoint and recreate the handler.

`saveCheckpoint` saves the whole checkpoint. To append changes and take checkpoints periodically, [use a server store](#persist-the-server).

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

Use a server store to save changes to files or Postgres.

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

`openServer` restores the latest checkpoint and any changes saved after it. An empty store starts a new document. Pass your usual `createServer` options, such as `resolve` or `maxHistory`. The store supplies the checkpoint.

With `persist`, the handler saves before it answers writes or pushes commits. Writes that arrive during a save can share the next save.

For Postgres, pass a pool:

```ts
import pg from "pg";
import { openPostgresServerStore } from "@articollab/sync/postgres";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 10_000,
  query_timeout: 15_000,
});
const persisted = await openServer(Board, await openPostgresServerStore({ pool, document: "board-1" }));
```

Set timeouts on the pool or dedicated client. The example limits cover getting a connection, executing a statement in Postgres, and waiting for a query in the driver. Choose values that allow normal saves and restores. Shutdown waits for queries to finish or fail. See the [node-postgres connection options](https://node-postgres.com/apis/client#new-client).

Each document has one active server. A second store throws `CheckpointLockedError`. With a Postgres pool, another host can open the document after the first host's lease expires. Once it takes over, the old host cannot write.

If you pass a dedicated Postgres `client`, the store takes an advisory lock on that connection. Stop every server using a dedicated connection for a document before switching it to a pool.

File stores coordinate processes on one host using a local filesystem. Close the store during shutdown. For crash recovery, see [File locks](reference.md#lock-files).

When you change the server outside the handler, call `await handleSync.notify()` to push any new commits. With `persist`, this flushes the store before broadcasting. With `saveCheckpoint`, save the checkpoint yourself before calling `notify()`.

Without the handler, call `await persisted.flush()` after each change and before you tell anyone about it. Call `await persisted.close()` when the server stops. It finishes pending writes and waits for the store to release its lock. You can then reopen that document.

If releasing a pool lease times out, `persisted.close()` rejects. The lease may remain held until it expires. With a Sync Host, handle document close failures through `onError(error, id)`. Close a pool you own with `await pool.end()` after the host and any other users of the pool have finished.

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
- **Server-side changes.** `await host.use(id, (server) => …)` runs a change in the document's write queue, such as [an action](actions.md#run-one-on-the-server). It saves and pushes any commits even if the callback later throws. If saving fails, the call rejects with a storage error and the host unloads the document. `host.restore(id, snapshot)` restores a [version](#versions-and-restore).

`host.documents` lists the open documents. `host.close()` unloads them all.

With Postgres, give every document's store the same [pool](#persist-the-server). A few connections then serve however many documents are open, and a host that stalls past its lease stops writing documents another host has taken over. To run several hosts, see [Run several servers](#run-several-servers).

### Clean documents edited for years

A List or Text keeps the ID of every deleted element, so that an edit made offline still finds its place. Over years of editing, those IDs can outgrow the content. With `clean: true`, the host drops them before it unloads an idle document:

```ts
createSyncHost(Board, { open, clean: true });
```

It does so once at least 1,000 separate ranges of deleted IDs would go, which make up about 85 KB of a checkpoint. Most documents never get there.

Someone who was offline meanwhile keeps their edits. Say the text is `ABC`. Ann goes offline and types `x` after `B`, Bo deletes `B`, and the server drops its ID. When Ann returns, her page no longer finds `B`, so it puts `x` right before `C`, the next character that is still there: `AxC`.

Know this before you turn it on:

- **Comments.** The host keeps the IDs of cursors and ranges stored in the document, such as [comment ranges](comments.md#start-a-thread) in a Map. It cannot see those in your own database. Return them from a function, or they stop resolving:

  ```ts
  createSyncHost(Board, { open, clean: (id) => database.commentRanges(id) });
  ```

- **Undo.** A page that was open before the cleaning cannot undo deletions from before it. Its other steps still work.
- **Long offline edits.** Text lands next to what is left around it. If several people edited the same place, its order can differ from what it would be without the cleaning. If someone moved or joined the same paragraphs meanwhile, the text can appear twice, as after any gap in the history.
- **Edits without an answer.** If a page lost the connection before it heard what became of an edit, that edit settles as [`unknown`](recovery.md#coming-back-after-a-long-time-offline).

Without a host, call [`server.clean()`](reference.md#cleaning) yourself, then `handler.notify()`. Pages that are connected download the document again.

## Run several servers

Several hosts can share a Postgres database. One host holds the lease for each document. Route requests for that document to the host that holds it.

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
- **Body limit.** `forwardRequest` checks the front host's `maxBodySize` before sending the request. An oversized body gets 413. If you supply a custom forwarding function, it receives the limit as its third argument.
- **Without `forward`.** The host answers 421 with `{ error, holder }`, for your own proxy to act on.
- **Use an internal address.** Make `address` one that other hosts can reach, not a public one. Clients can read it too, in a 421 answer or the close reason of a socket the host refuses, so forward requests and upgrades when it should stay private.
- **No forwarding loops.** A request another host forwarded is never forwarded again: it gets 503.
- **Unreachable holder.** Such a request gets 502, as does a socket whose holder sends nothing back within `forwardUpgrade`'s `timeout`, 10 seconds by default. Clients retry either way.

### When the holder changes

- **A host stops with `host.close()`.** It finishes saves and attempts to release its leases. Another host can open a document as soon as its lease is released. A failed release goes to `onError`, and the next host may have to wait for the lease to expire.
- **A host crashes.** Its leases expire after `leaseTtl`, 30 seconds by default. Until then, requests for its documents get 502 or 503, and clients retry.
- **Writers carry on.** Writer sessions are saved with the document, so writers keep their sessions and resubmit what was not saved.
- **Presence and pushes.** These live on the holder. Forwarded event streams and sockets end when it stops, and clients reconnect.

The [several servers example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#several-servers) runs two hosts behind a front that knows nothing about documents.

## Versions and restore

Save the result of `server.snapshot()` as JSON wherever your app keeps versions. Use `handler.restore(snapshot)` to apply a saved version as a new commit.

```ts
// Save a version, for example when a user names one.
await db.versions.insert({ document: "board-1", name, snapshot: JSON.stringify(server.snapshot()) });

// Restore it later.
const version = await db.versions.find(id);
const restored = await handleSync.restore(JSON.parse(version.snapshot));
// restored?.commit.serverSeq is the new commit; undefined means nothing differed.
```

With a host, call `host.restore(id, snapshot)` for a document. If the document [declares a user](#tell-the-rules-who-the-user-is), add who restores it: `restore(snapshot, { user })`.

- **A new commit.** The restore does not rewrite history. It is one commit that changes only what differs, and every writer receives it as any other change. To undo a restore, save a version first and restore that one.
- **Checked by `resolve`.** The server's policy checks the restore like any writer's batch, so a policy that drops or rewrites operations applies to it too.
- **Concurrent edits merge.** It runs in the write queue. Edits that writers send meanwhile, or that an offline writer sends later, merge with it.
- **Identity.** Text and List elements that both the document and the version hold keep their identity, so cursors and selections in unchanged text stay in place. Elements deleted since the version are inserted again as new elements.
- **Same schema.** A snapshot of another schema rejects with `WireDecodeError`. One from before you [added a collection](recovery.md#add-a-collection) restores the rest and leaves that collection as it is.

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
    return clientId !== undefined && writers.owner(clientId) === user.id;
  },
});
```

- If `registered` throws or rejects, the handler closes the session and answers 500, so no session without an owner can be used.
- It runs outside the write queue: a slow database delays only that registration.
- A host's `registered` also receives the `document`, as its `authorize` does.
- Over WebSocket, `authorize` sees the upgrade request for every message on the socket. Browsers cannot set headers on a WebSocket, so rely on a cookie, and pass the upgrade request with [`toFetchRequest`](#use-websocket) to keep it. An edit on a socket whose token has expired is refused with 403, which stops the client, so name a session you can look up rather than a token that lives for minutes.

### Tell the rules who the user is

If your `resolve`, checks or actions depend on the person, [declare a `user`](server-wire.md#check-who-the-user-is) with the document and return it from `authorize` instead of `true`:

```ts
const Board = defineDocument({ items: list<string>() }, { user: z.object({ id: z.string() }) });

export const handleSync = createSyncHandler(Board, server, {
  registered: (request, { clientId }) => writers.save(clientId, userOf(request)),
  authorize: (request, { clientId }) => {
    const user = userOf(request);
    if (user === undefined || (clientId !== undefined && writers.owner(clientId) !== user.id)) return false;
    return { user: { id: user.id } };
  },
});
```

- `authorize` can be async, for example to read a role from your database. It finishes before the batch waits for its turn, so a slow lookup delays only that writer.
- Returning `true`, or leaving `authorize` out, does not say who the user is: the first does not compile, and the second throws from `createSyncHandler()`.
- If `authorize` still returns no valid user, such as `{ user: undefined }`, the handler answers 500 to that request, reads included, and changes nothing. The client keeps its edits and tries again. A host reports the error to `onError`.
- Keep checking that the writer session belongs to the user, as above. After someone else signs in on the same page, connect again as a new writer.
- On the page, pass `user` to `connectSync()` if it runs [actions](actions.md#know-the-user) that read it.

### Let some people only read

Return `readOnly: true` for a user who may open the document but not edit it:

```ts
export const handleSync = createSyncHandler(Board, server, {
  registered: (request, { clientId }) => writers.save(clientId, userOf(request)),
  authorize: async (request, { clientId }) => {
    const user = userOf(request);
    if (user === undefined || (clientId !== undefined && writers.owner(clientId) !== user.id)) return false;
    const role = await db.roles.find("board-1", user.id); // "editor", "viewer" or undefined.
    return role !== undefined && { readOnly: role === "viewer" };
  },
});
```

With a [declared user](#tell-the-rules-who-the-user-is), return both: `{ user, readOnly }`. The server refuses a viewer's edits, and the page knows it without a flag of your own:

```ts
sync.readOnly; // true
sync.doc.state.items.push("Milk"); // Throws: "This writer may only read the document"
sync.on("readOnly", (readOnly) => { addButton.disabled = readOnly; });
```

Commits still arrive, and presence still works. The editor extensions refuse typing by themselves; make the editor look read-only too, for example with `editor.setEditable(!readOnly)` in Tiptap. In React, [`useSyncStatus()`](react.md#show-sync-status-presence-and-undo) returns `readOnly`.

A role can change while someone is typing:

- **An editor becomes a viewer.** Edits that were not sent yet stay in the document, and the status is `read-only`. They are sent if the person may edit again. To drop them, call `sync.rejectPending()`; the handler needs `allowRejections`.
- **A viewer becomes an editor.** The page can edit at once, without a reload.
- **A viewer is removed.** The server closes the connection, and the client stops in `failed` with a `SyncRequestError` of status 403. What the page already received stays on it.

A page restored from a checkpoint does not know its role until it reaches the server. Edits made before that are kept as above.

### When permissions change

The handler asks `authorize` for every request. An open event stream or socket subscription has no more requests, so the handler asks again every 5 minutes, with the request that opened it. To apply a change at once, call `reauthorize()` after saving it:

```ts
await db.roles.delete("board-1", "vic");
await handler.reauthorize();       // createSyncHandler()
await host.reauthorize("board-1"); // createSyncHost(); without an ID, every open document
```

- **Look the role up, do not read it from the request.** The question comes with the original request, so a role written in its token never changes.
- **A session that expired is refused too.** The client then connects again, with the headers or URL it has now.
- **If `authorize` throws**, for example because the database is down, the connection stays open and is asked again next time. `reauthorize()` rejects, and a host reports errors of its own rounds to `onError`.
- **With [several servers](#run-several-servers)**, each asks only about its own connections. Tell every one of them, or let the 5 minutes pass.
- `reauthorizeInterval` sets the time; `0` leaves it to your calls.

### Which rule goes where

| Question | Where |
| --- | --- |
| Who may open the document? | `authorize`, or a host's `authorizeDocument`: return `false` |
| Who may edit it? | `authorize`: return `readOnly` |
| Who may make this edit? | A [check](server-wire.md#check-who-the-user-is) or an [action](actions.md#know-the-user) that reads `user` |
| Who may see this part? | A document of its own |

For example, people who may comment but not change the text are editors to the handler, and a check looks after the text:

```ts
const Page = defineDocument(
  { body: text(), comments: map<{ by: string; text: string }>() },
  { user: z.object({ id: z.string(), role: z.enum(["editor", "commenter"]) }) },
);

const server = createServer(Page, {
  checks: {
    editorsOnly: {
      paths: ["body"],
      test({ user, reject }) { if (user.role !== "editor") reject(); },
    },
  },
});
```

Everyone who can open a document receives all of it, history since their last visit included. Hiding a field on the page does not protect it: put private notes in another document, and refuse that one.

The [React todo example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#react-todo-list) signs in writers this way, with a [read-only user](#let-some-people-only-read) and private lists.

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

Pass a `store` to `connectSync` to keep unsent edits across reloads. Reuse the `Board` and `transport` from the previous example.

```ts
import { connectSync, openIndexedDbStore } from "@articollab/sync";

const store = await openIndexedDbStore({ database: "my-app", key: `${documentId}:writer` });
const sync = await connectSync(Board, { transport, store });
```

The store restores the same writer and pending edits after a reload. If another tab holds the store's Web Lock, opening it throws `CheckpointLockedError`. Call `sync.close()` when the writer is done to release the store.

### Switch documents without losing the last edit

Stop accepting edits while you switch. With a `store` or `save` configured, wait for the latest local checkpoint before closing the old document. This works offline, even while a network request is waiting.

```ts
await sync.flushLocal();
sync.close();
```

If the save fails, the first line rejects. Keep the page open and offer to download `JSON.stringify(sync.doc.checkpoint())` for manual recovery. It includes the document, writer session and pending edits. Treat the file as private. A browser can end the page before an asynchronous save finishes, so do this before navigating away.

If the page is already leaving, `sync.close()` still tries to save the latest local edits. For example, if a second edit arrives while the first is being saved, the client keeps the store open to save the second edit after the first. `close()` returns immediately, so use `flushLocal()` first whenever you need confirmation or plan to reopen the same store.

### Open the same key in several tabs

One stored writer belongs to one tab at a time. Set `slots` to give each tab its own writer and pending edits.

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

The store locks the checkpoint file while the writer is open. If `connectSync` cannot decode the checkpoint, it rejects. Keep the file so you can inspect it.

For application-managed storage, pass a checkpoint decoded with `decodeClientCheckpoint` and a `save` callback instead. Local edits queue a save even when a network request is pending.

## Live updates

The client opens a server-sent events (SSE) stream after catching up. It pauses polling while the stream is open. On EOF, a retryable error, or a timeout opening the stream or hearing from it, the client catches up and reconnects. If your host lacks SSE support, pass `push: false` to use polling.

```ts
sync.on("push", (state) => setLiveIndicator(state === "open")); // "off" | "connecting" | "open"
```

If you use `EventSource` directly, fetch and apply `GET /commits` from the last applied sequence before reconnecting after an unexpected end. Apply that catch-up before opening another stream, especially after [the stream queue fills](reference.md#sync-adapter).

## Use WebSocket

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
| `read-only` | There are unsent edits, and this writer may [only read](#let-some-people-only-read) now | Receives commits, and sends the edits once it may edit again |
| `gap` | History no longer covers this writer's watermark, and it could not resume | Stops; pending work and the checkpoint are kept |
| `failed` | An unrecoverable error | Stops syncing and saving. Disable editing and offer a [draft download](#switch-documents-without-losing-the-last-edit). Inspect `sync.error`. |
| `closed` | `close()` was called | Later responses are ignored |

A client is `blocked` when the server refused an edit and a later one builds on it. Say a writer adds a List item offline, edits that item and types in a note. If the server refuses the new item, the edit of it can never apply. Call one of these to go on; both need a handler with [`allowRejections`](reference.md#http-handler):

| Call | Cancels |
| --- | --- |
| `rejectConflicting()` | Only the batches that cannot apply: the edit of the item. The note is submitted. |
| `rejectPending()` | Every pending batch, the note included. |

`rejectConflicting()` loses the least, so most apps can call it whenever the client is blocked, and tell the writer what was undone:

```ts
sync.doc.on("transform", ({ commit }) => {
  if (commit.operations.length === 0) console.log("An edit was undone");
});
sync.on("status", (status) => {
  if (status === "blocked") void sync.rejectConflicting().catch(console.error);
});
```

It cancels whole batches: when one operation of a transaction cannot apply, the rest of that transaction goes too. It does not look at meaning. A Map `set()` for a card whose List entry was refused can still apply, so [check the result](server-wire.md#check-the-result) if that matters. After a network error it goes on when the client reconnects; after a reload, call it again.

`rejectPending()` cancels the batches pending when you call it and catches up first to confirm any edits the server already accepted. The document's [`transform`](server-wire.md#accept-transform-or-reject) event reports every batch either call cancels, so ignore those events during `rejectPending()` if your app asked for it.

If a temporary network error interrupts `rejectPending()`, the call rejects and the client keeps receiving updates. It stays blocked while a replay conflict remains. Calling `rejectPending()` again catches up before sending any further cancellations.

After a long disconnect, the server may no longer have the commits the writer missed. The sync client tries to resume the same session.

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

Preserve the checkpoint if pending work remains. In that case, `restartFromSnapshot()` rejects and the original writer keeps saving local edits through its configured store or `save` callback. After closing the page, you can recover edits whose checkpoint save completed.

With an empty pending queue, call `restartFromSnapshot()` and use the returned client. Close the old session on the server if your application manages sessions.

If `sync.error` is a `SyncRequestError` with `code: "watermark_ahead"`, the client has already seen a sequence newer than the server's. For example, the client may be at sequence 12 after the server was restored to sequence 8. Preserve the client checkpoint and check the server's document identity and saved history. If the server was rolled back, restore the authoritative checkpoint and log before reconnecting. To start over with a different document, use a fresh checkpoint key and writer session.

If `sync.error` is a `SyncRequestError` with `code: "schema_version"`, this writer's code is on another [schema version](reference.md#schema-versions) than the server's. Ask the user to reload; see [Deploying a new schema](recovery.md#deploying-a-new-schema).

If `sync.error` is a `SyncRequestError` with `code: "protocol_version"`, check that both ends use [protocol 5](upgrading.md#sync-protocol-5-after-026) and that proxies preserve `articollab-protocol=5`. An unsupported or missing version stops sync and keeps pending work. Reopen the saved checkpoint with matching builds. A new client gets the error from `connectSync()` itself.

A checkpoint saved by a release with another format, in `store` or `checkpoint`, makes `connectSync()` reject with `WireDecodeError` before it contacts the server. It leaves the checkpoint in the store. With `code: "newer_format"`, ask the user to reload once the app is updated. With `code: "older_format"`, keep the draft for the release that saved it. See [Saved-data formats](reference.md#saved-data-formats).

See the [reference](reference.md#sync-adapter) for exact retry, persistence and shutdown behavior.

[Previous: Recovery](recovery.md) · [Next: React](react.md)
