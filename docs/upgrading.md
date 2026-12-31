# Upgrading

## Compatibility before 1.0

Before 1.0, any release can change the public API and types, the sync protocol or saved data formats. This includes patch releases and release candidates. We do not guarantee backward compatibility, interoperability between different client and server versions, or an upgrade or downgrade path. Breaking changes can ship without deprecation periods, migration tools or instructions.

Pin all Articollab packages to the same exact version across clients and servers. Check your app against that build. The release notes below and tests of specific versions describe individual cases only.

## Rehearse a release candidate

Keep a backup of the previous deployment. Use an isolated copy of your app and its data. Record the exact app and Articollab builds, schema version, transport and store so another team can repeat the trial.

- [ ] Build and typecheck the app. Restore a copy of the server checkpoint and log. Confirm that a fresh reader sees the expected document.
- [ ] Take one writer offline, make an edit and reload after the draft is saved. Make an independent edit from another writer. Reconnect the first writer with its original ID and pending batches. Check that both edits appear exactly once after a server restart.
- [ ] Trigger a server refusal. For example, let two writers compete for the last slot in a column. Check that the refused move disappears on both clients and that the next valid edit succeeds.
- [ ] [Restore the previous deployment](#restore-the-previous-deployment) in isolation. Verify the original document with a fresh reader and make another edit.

Record any lost, duplicated or unexpected edits. Stop the rollout if a check fails. A successful trial covers only the builds, data and workflows you tested.

[Share a trial report](https://github.com/EastSun5566/articollab/issues/new?template=release-trial.yml) to help plan the [1.0 release](https://github.com/EastSun5566/articollab/issues/89). Include the results of the steps you tried, even if you stopped early. Use invented examples in public reports. Keep checkpoints, logs, session IDs and private data out of the issue. [Report suspected vulnerabilities privately](https://github.com/EastSun5566/articollab/security/advisories/new).

## Enabling new operations

Deploy the tested build before using a new operation. An older reader can reject it even in a pending batch, retry record or history.

1. Pause writes. Let pending edits settle or preserve each offline draft for recovery. Back up the matching server checkpoint, log, client checkpoints and writer ownership records. Keep the previous app builds and schema with the backup.
2. Deploy the tested build to every server, client and reader. Keep stale tabs and offline clients from writing until they can run that build and safely open their drafts.
3. Restore each writer with its original session, operations and sequence numbers. Verify the shared document before enabling writes that use new operations.

If you see `newer_format`, `protocol_version` or a [schema mismatch](recovery.md#deploying-a-new-schema), stop and keep the original data. Recover or export drafts with a matching reader before replacing any checkpoint. A server can [treat a removed action as a plain edit](actions.md#offline-and-deploys). If an edit [settles as `unknown`](recovery.md#coming-back-after-a-long-time-offline), check whether it took effect before repeating it.

## Restore the previous deployment

Stop writes and isolate the candidate's data, including pending drafts. Restore the previous app, schema and matching backup together. Keep candidate clients away from the restored server. Verify the document with a fresh reader.

The backup excludes later edits. Compare the two copies and reconcile those edits before reopening writes. If you cannot account for them, keep both copies and pause recovery.

## Upgrading from 0.25 to 0.26

### Client batches after 0.25

`ClientBatch.baseSeq` is required. `createClient()` already supplies it. A custom writer must send the last server sequence it had applied when it made the edit (`0` if none) and keep it on retries. A missing value fails decoding, including in pending edits, server replay entries and logs. Keep the original data for recovery with the build that wrote it. Guessing a value can change which edits count as concurrent.

### Sync protocol 4 after 0.25

Deploy matching clients and servers together. HTTP requests and WebSocket upgrades must name protocol 4, including requests for plain edits. A 0.25 client and a current server refuse each other at registration, as do a current client and a 0.25 server. An existing writer that receives `409 protocol_version` stops with pending edits intact. Preserve the draft and reopen it with a matching build.

The built-in transports set `articollab-protocol=4`. If you send [requests](reference.md#requests) yourself, preserve that parameter through proxies. For example, `GET commits?since=0&articollab-protocol=4` returns `{ commits, readOnly }`. Subscriptions always start with an `access` event. Send actions as `submit` on WebSocket. This change leaves checkpoint formats and schema versions alone.

### HTTP catch-up after 0.25

The HTTP transport sends `POST batches?since=n` to get saved commits in the same response. The handler returns 204 for a POST without `since` or when the writer needs a separate GET for read access.

If your app inspects URLs, match the route by pathname and preserve the query when forwarding. A single POST can now ask `authorize` for both `submit` and `catchUp`. If your wrapper promises `Promise<void>`, await the result or widen the return type. Custom transports that return `Promise<void>` from `submit` still work. If you wrap the method, forward the optional watermark and return its result to save the extra request.

### Creating documents after 0.25

Create schemas with `defineDocument(definition, { version, user })`. Import `DocumentSchema` as a type. Direct construction and `instanceof DocumentSchema` are no longer available from the package.

Use `createClient(schema, options)` and `createServer(schema, options)` in place of `new ClientDocument(...)` and `new ServerDocument(...)`. The two document names remain available through `import type`. Code that subclasses these classes or uses them with `instanceof` loses the runtime exports.

## Upgrading from 0.24 to 0.25

The protocol, commits and saved data are unchanged. Existing code needs no change.

If your server's `resolve` uses [`concurrent.followMoves()`](concurrency.md#keep-typing-in-a-moved-paragraph), upgrade the server soon. Before, it lost text typed in a paragraph that the same transaction then moved. The fixes are all in the server, so open pages need no update for them:

- A page that stopped in `failed` because a transaction moved a paragraph and also edited another collection can send that edit after a reload, if it [saves its unsent edits](recovery.md).
- A transaction that moves the same paragraphs more than once, or paragraphs to the top and others to or from it, now has all its moves taken back when another writer changed the Text meanwhile. Before, that could lose text or join paragraphs. Make each move its own transaction to keep them.

To test your own rules for gaps, see [`testRules()`](server-wire.md#look-for-gaps-in-the-rules).

## Upgrading from 0.23 to 0.24

The protocol, commits and saved data are unchanged.

**Open connections are asked about again.** A handler with `authorize`, or a host with `authorizeDocument`, now asks it every 5 minutes about each open event stream and socket, with the request that opened it, and closes those it refuses. Before, someone whose access you removed kept receiving changes until the connection ended. Three things to check:

- A token in that request can have expired by then. The client reconnects by itself, so give it a fresh one: `headers` and the WebSocket `url` can be functions.
- `authorize` is called more often. `reauthorizeInterval` changes the time, and `0` turns it off.
- Over WebSocket, a page that a host's `authorizeDocument` refuses now stops in `failed` with status 403, as over HTTP. Before, it tried to connect again for ever.

If you refuse the edits of people who may only read, return [`readOnly: true`](sync.md#let-some-people-only-read) instead of `false`. The page then knows it, and unsent edits are kept when a role changes:

```ts
// Before: an edit of a viewer stops the client in "failed".
return action === "catchUp" || action === "register" || user.canEdit;
// After
return { readOnly: !user.canEdit };
```

A page that still runs 0.23 stops in `failed` after a viewer's edit, as before.

Some changes only affect code that lists every value or builds these objects by hand, most often in tests:

- `SyncStatus` has a new value, `"read-only"`: there are unsent edits, and the writer may only read. A `switch` over every status needs it. One with a `default` that says the page has stopped should not say so here: the page still receives changes. You only meet it once your `authorize` returns `readOnly`.
- An object of type `SyncClient` that you write yourself needs `readOnly`; a `SyncHandler` or `SyncHost` needs `reauthorize()`.
- Catch-up, event stream and socket URLs have a new parameter, `articollab-access=1`. A proxy or a test that matches whole URLs needs it.

## Upgrading from 0.22 to 0.23

The protocol, commits and saved data are unchanged. Existing code needs no change.

If a job, an agent or an approval changes documents with `server.write()` and repeats your rules there, it can now [run an action](actions.md#run-one-on-the-server) with `server.act()` instead. When you move one over:

- Your [checks](server-wire.md#check-the-result) now see its changes. One that compares `batch.clientId` with a writer sees an ID that belongs to no page.
- If the document [declares a user](actions.md#know-the-user), pass one. Your rules may need to allow a user that stands for a job.
- Read `reason`: a refusal is returned, not thrown.

## Upgrading from 0.21 to 0.22

The protocol, commits and saved data are unchanged.

You can group and order the Maps you already have: an [index](collections.md#group-and-order-the-keys) is not saved or sent, so stored data needs no migration. A [rank](collections.md#let-people-order-a-group) is a string field in your own records. To let people order records that have none, first give each one a rank with `rankBetween()`. [Boards and file trees](boards-and-trees.md) puts both together.

Two changes only affect code that builds Articollab's own objects by hand, most often in tests:

- **A test that calls a [check](server-wire.md#check-the-result) directly** must pass [`changedKeys`](server-wire.md#check-only-what-changed) too, such as `changedKeys: () => new Set(["card-1"])`.
- **An object of type `MapCollection`** that you write yourself, such as a test double, needs `group()` and `rankIn()`.

## Upgrading from 0.20 to 0.21

Clients that send no [actions](actions.md) speak the same protocol and save the same formats as before.

Before pages call `doc.act()`, deploy a server that has the actions:

- **Server first:** a batch with an action needs sync protocol 3. A 0.20 server refuses it with `code: "protocol_version"`, and the client stops in `failed` with the action kept.
- **Pages of 0.20:** they can stay open. They receive what the server's run did as ordinary commits.
- **Rolling back pages:** a client checkpoint with a pending action is saved as format 3, which 0.20 refuses with `code: "newer_format"`. Without a pending action, it stays readable.
- **Rolling back the server:** its checkpoints and log do not hold actions, so 0.20 restores them. Pages with actions then stop until you upgrade it again.

`SYNC_PROTOCOL` is now 3. A custom transport that names it in every request is refused by servers of 0.19 and 0.20. Name 3 only when you submit a batch with an `action`, and 2 otherwise. A test or proxy that checks the version in request URLs still sees 2 for everything else.

A document can now [declare its user](server-wire.md#check-who-the-user-is). Nothing changes until yours does: `authorize` may still return a boolean. If you declare one, change `authorize`, and `restore()` calls, in the same deploy. Pages, saved data and the protocol are not affected.

Code that calls an action's `run` or a resolver directly, such as a unit test, must pass `user` too: `run(state, args, { user: undefined, refuse })`.

## Upgrading from 0.19 to 0.20

Request, commit and saved-data formats are unchanged.

A `blocked` sync client has a new way to go on: [`rejectConflicting()`](sync.md#status-and-failures) cancels only the edits that can no longer apply. It uses the same requests as `rejectPending()`, so it also works with a 0.19 server that has `allowRejections`. If your code or tests build their own object of type `SyncClient`, such as a test double, add the method.

## Upgrading from 0.18 to 0.19

### Sync protocol versions

The sync transports now name the sync protocol they speak, `SYNC_PROTOCOL`, in an `articollab-protocol` parameter of every request URL and of the socket URL. A query parameter needs no change to CORS settings, and browsers cannot set headers on a WebSocket. A handler refuses a protocol it does not serve with 409 and `code: "protocol_version"`, and the client stops in `failed` with its pending work kept. See [Status and failures](sync.md#status-and-failures). `SyncErrorCode` includes the new code, so a `switch` that must handle every case needs one for it.

0.19 speaks protocol 2, which adds an optional [`reason`](server-wire.md#say-why) to commits. Upgrade in either order: a request without a version counts as protocol 1, which 0.18 speaks and 0.19 servers still serve, leaving reasons out, and 0.18 servers ignore the parameter. With your own transport instead, upgrade clients before your server gives reasons: `decodeServerCommit` in 0.18 refuses a commit that has one.

Code that matches request URLs as whole strings must match the path instead, as the examples do, or the new parameter stops it from matching. That covers a server that routes requests or WebSocket upgrades by URL, and a `fetch` you pass to `createHttpTransport` that checks the URL:

```ts
// 0.18: matched "https://example.com/sync/batches"
url.endsWith("/batches");
// 0.19 sends "https://example.com/sync/batches?articollab-protocol=2"
new URL(url).pathname.endsWith("/batches");
```

### Saved-data formats

Snapshots, checkpoints and server log entries can now name their format in a `format` field. A release writes it only when the data needs a newer reader. 0.19 does so, as format 2, for server checkpoints and log entries that hold a commit with a [reason](server-wire.md#say-why). If your server gives no reasons, data saved by 0.19 stays readable by 0.18. Once it does, 0.18 cannot restore the server's data: roll back from your backups. If several hosts share a Postgres store, upgrade all of them before your server gives reasons: a 0.18 host that takes over such a document cannot open it. From 0.19 on, data in a newer format throws `WireDecodeError` with `code: "newer_format"`, so an app can ask the user to update instead of treating it as corrupt. See [saved-data formats](reference.md#saved-data-formats).

### Resolver tests

A resolver's context has a new [`explain`](server-wire.md#say-why) function. Resolvers need no change. A test that calls a resolver with a context it builds itself needs one more field to type-check:

```ts
policy({ batch, snapshot, state, concurrent: null, explain() {} });
```

## Upgrading from 0.17 to 0.18

The Articollab wire and saved formats stay the same. Existing writers can restore their checkpoints and replay pending work.

### Removing fields from Map values

With TypeScript's `exactOptionalPropertyTypes` enabled, [`map.update()`](collections.md#change-some-fields) accepts `undefined` only for optional fields. For a required field, supply a value of the declared type. If your schema allows that field to be absent, declare it optional. An `undefined` field in `expect` still checks for absence.

The Review starter now sends the proposal revision with an approval. Deploy its server and page together, then reload open tabs. Existing Review checkpoints remain readable.

## Upgrading from 0.16 to 0.17

### Moving paragraphs

[`moveBlocks()`](collections.md#move-paragraphs) sends `text/insert` and `text/embed` operations with a new `copyOf` field, so follow the order above: a 0.16 server refuses such a batch as invalid. Other batches are unchanged, and commits never carry the field, so 0.16 clients that do not move paragraphs keep working with a 0.17 server. The 0.17 [ProseMirror](prosemirror.md#move-paragraphs), Tiptap and [CodeMirror](codemirror.md#move-lines) bindings call it when a writer drags paragraphs or moves lines, so upgrade the server before them too.

Server checkpoints gain `historyCopies`, and log entries `copies`, once history holds a commit with copies. A 0.16 server cannot restore them: roll back from your backups.

### Merging Map values

Server checkpoints gain `historyMapBefore` once history holds a commit that set, updated or deleted a Map key: the value each key had before it, for [`mergeMapSets()`](concurrency.md#merge-map-values-set-at-the-same-time). A 0.16 server cannot restore such a checkpoint: roll back from your backups. Log entries do not change. A 0.17 server restored from a 0.16 checkpoint leaves sets of the history before it as they are.

## Upgrading from 0.15 to 0.16

### Calling a resolver yourself

A resolver's context now has [`state`](server-wire.md#read-the-document-in-a-resolver) and [`concurrent`](server-wire.md#see-what-the-writer-had-not-seen) as well as `batch` and `snapshot`. The server passes them for you. If your own code or tests call a resolver directly, also pass the document before the batch as `state`, and `concurrent: null` unless the test is about concurrent edits, or TypeScript reports them missing:

```ts
const state = createClient(Schema, { clientId: "reader", snapshot, onBatch() {} }).state;
resolve({ batch, snapshot, state, concurrent: null });
```

### Batches carry `baseSeq`

Every batch now carries `baseSeq`, the last commit its writer had seen, so follow the order above: an older server refuses a batch that has it as invalid. Checkpoints, logs and history hold it too. A newer server accepts batches without it, from older writers; their `concurrent` is `null`.

Server checkpoints gain `historyBaseSeqs`, the `baseSeq` of retained commits, once history holds a batch that carried one. A 0.15 server cannot restore such a checkpoint: roll back from your backups. A 0.16 server restores 0.15 checkpoints; for their history it takes each commit to have seen everything before it.

The conflict-aware edits in [Concurrent edits](concurrency.md#conflict-aware-edits) no longer tag batches with intents: the server finds what was typed inside a deletion, and a replacement that lost, from `concurrent`. Intent tags still work as before if you use them.

### Using Map field updates

[`map.update()`](collections.md#change-some-fields) sends a new operation, `map/update`, so follow the order above: an older server refuses a batch that has one as invalid. Snapshots and checkpoints keep the same format, but logs, history and pending work can then hold the new operation.

`DocumentOperation` now includes `MapUpdateOperation`. Check every resolver before upgrading the server:

- A resolver that checks `map/set` and lets other operations through would let a client change a checked field with `map/update`, unchecked. Check updates too, by the value they leave with [`applyMapUpdate()`](reference.md#resolvers), or drop them.
- A resolver that lets only some operation types through does not let `map/update` through until you add it.
- Code that switches on `operation.type` and must handle every case needs a `"map/update"` case. TypeScript reports a resolver that reads `operation.value` after ruling out only `map/delete`.

## Upgrading from 0.14 to 0.15

### Upgrading file store locks

Stop every process using the same files before switching from a release that could take over a lock after 30 seconds. Upgrade them together. With the new [file locks](reference.md#lock-files), crash takeover requires evidence that the local owner has exited. If an old lock remains after shutdown, follow the manual recovery steps there. Checkpoint and log formats stay the same.

### Using task lists

Saved data and wire formats stay the same. The ProseMirror and Tiptap bindings can map task lists to `list: "task"` lines with a `checked` attribute. Mappings without `lists.task`, including `basicMapping` and `starterKitMapping`, are unchanged. An editor whose mapping has none shows those lines as paragraphs, and removes their `list` once it writes them. Upgrade every editor before using task lists, and add `checked` to the Text's `blocks`.

### Unknown outcomes after a rebase

After a history gap, the batches the server had already processed now settle with `status: "unknown"` instead of staying pending. `BatchOutcome` is now `KnownBatchOutcome | UnknownBatchOutcome`; an unknown outcome has `commit: undefined`. Add an `"unknown"` case where you switch on `status`, and check `status` before reading `commit`.

### Using schema versions

Saved data and wire formats stay the same until a schema has a version. Then every batch carries it, and older servers refuse those batches as invalid. Upgrade the server first, then give the schema a version. A writer whose pending batches have no version is refused too once the server's schema has one: see [Deploying a new schema](recovery.md#deploying-a-new-schema).

## Upgrading from 0.14.0 to 0.14.1

Saved data and wire formats stay the same. Check the new [WebSocket capacity](reference.md#websocket) and [SSE input limits](reference.md#client-receive-limit) if you serve many sockets per document or use a custom SSE server.

## Upgrading from 0.13 to 0.14

Operation, snapshot and checkpoint formats stay the same. Readers on 0.13 and 0.14 can share a document.

- **Resuming after a history gap.** `connectSync` now resumes a writer the server's history no longer reaches, instead of stopping in `"gap"`. It uses a new `POST resume` route and socket message.
  - Upgrade the server before the clients. An older server answers 404, and the client stops in `"gap"` as before.
  - Allow the `"resume"` action in `authorize` for the session's owner. An `authorize` that refuses actions it does not know keeps clients stopping in `"gap"`.
  - Pass `resume: false` to keep the old behavior.
- **`change` events.** They can now have `origin: "rebase"`. Handle it where you switch on `origin`.
- **`SyncAction`.** It now includes `"resume"`.
- **`Cursor` and `CursorRange`.** They are object types, so `Value`, `Map` and `List` payloads can hold them. Their fields are unchanged.
- **Compaction by size.** A server store now also compacts once the entries after its checkpoint reach `compactBytes`, 16 MiB by default, so a log of large changes compacts sooner than before. Pass a larger `compactBytes` to keep the old behavior.
- **File store lock files.** `openFileStore` and `openFileServerStore` now coordinate across processes. Stop all processes using the same files before upgrading, since older versions do not participate in the same lock protocol. See [File locks](reference.md#lock-files) for current recovery steps.
- **Postgres lease table.** The lease table of Postgres stores on a pool gains an `address` column the first time a store opens. Hosts of both versions can share a database. A lease an older host holds reports no holder, or the address of a newer host that held it before and did not release it. A request for its document then gets 502 or 503, as before, and clients retry. Upgrade every host to forward reliably.

## Upgrading from 0.12 to 0.13

Wire and saved data formats stay the same. Use [`registered` and `authorize`](sync.md#authenticate-writers) to record and check who owns each writer session.

## Upgrading from 0.11 to 0.12

The 0.12 release uses scoped packages. Install the packages you import.

| 0.11 import | 0.12 import |
| --- | --- |
| `articollab` | `@articollab/core` |
| `articollab/sync` | `@articollab/sync` |
| `articollab/sync/node` | `@articollab/sync/node` |
| `articollab/sync/postgres` | `@articollab/sync/postgres` |
| `articollab/react` | `@articollab/react` |

0.12 adds a [ProseMirror plugin](prosemirror.md) at `"@articollab/prosemirror"`, a [Tiptap extension](tiptap.md) at `"@articollab/tiptap"`, and `index` and `count` arguments to Text `toDelta()` and `blocks()`. You can restore 0.11 snapshots, checkpoints and pending work with the same schema and document lineage. Writers on 0.11 and 0.12 can share a document while it uses only 0.11 operations and snapshot fields.

Text embeds use two new operations, `text/embed` and `text/set`, and an `embeds` field in Text snapshots. Upgrade every reader from 0.11 or 0.12.0-beta.0 before writing embeds. A Text without embeds keeps writing the earlier format, and its `toDelta()` inserts stay strings. In JSDoc, write `Text<M, B, {}>` when the Text has no embeds so its delta inserts remain typed as strings.

Inline and block embeds use the same [Text format](collections.md#embed-objects-in-text). A 0.12.0-beta.1 core reader can restore block embeds when the schema declares the embed keys. Update the ProseMirror or Tiptap binding to render them as block nodes such as horizontal rules.

0.12 also adds [`createSyncHost`](sync.md#serve-many-documents), which serves many documents from one handler, and Postgres stores on a `pool`. A pool store keeps a lease in a new `<table>_leases` table instead of an advisory lock. The two do not see each other, so stop every server that opens a document with `client` before you open it with `pool`. The checkpoint and entry tables stay the same.

If you built your own ProseMirror binding from the rich text example, replace it with `textSync`. It stores marks and paragraph attributes with the same keys, so existing Texts show unchanged. A Text that Tiptap writes can also hold `strike` and `underline` marks and a language as the value of `code`; editors using `basicMapping` show such a code block and keep its language.

## Upgrading from 0.10 to 0.11

0.11 adds [React hooks](react.md) and [incremental server stores](sync.md#persist-the-server). Existing import paths still work. Operation, snapshot and checkpoint formats stay the same. Keep your schema and document lineage, and restore clients with their original writer IDs so their pending edits can catch up.

You can keep saving server checkpoints the way you did in 0.10. To switch to a file or Postgres store, stop the old writers and take a final server checkpoint. Write that checkpoint to a new, empty store with `await store.compact(checkpoint)`, then pass the store to `openServer()`. Keep your original backup until you have verified recovery.

A 0.11 store may contain changes saved after its latest checkpoint. Before returning to 0.10, flush the 0.11 server and export a current `server.checkpoint()` while writes are stopped. Restore that checkpoint using your 0.10 setup. Reading the store's earlier checkpoint alone can miss saved changes.

## Upgrading from 0.9 to 0.10

0.10 adds [Counters](collections.md#counter-additions-that-all-count), [Text marks](collections.md#format-text) and [paragraph attributes](collections.md#format-paragraphs). A 0.9 reader rejects `counter/add`, `counterMap/add`, `counterMap/delete`, `text/mark` and `text/block`, and it rejects Text snapshots that have a `marks` or `blocks` field. So finish the steps above before adding a `counter()` or `counterMap()` path or calling `format()` or `formatBlocks()`.

Replacing `value()` with `counter()` is a schema migration. A snapshot value that meets the Counter's safe-integer rules can seed the new Counter. Any `value/set` for that path fails to decode under the new schema, whether it appears in a client's pending batches or in the server's retry records or retained history. Even with empty pending queues and no retained history, the server can still have the last `value/set` in a retry record.

Resolve pending writes while the old schema is active and back up the matching checkpoints. Plan the data migration from a snapshot of that schema. If you initialize a new document from the migrated data, give its writers fresh sessions and keep old client checkpoints with the original document.

Adding `marks` or `blocks` to an existing `text()` also changes the schema, but not the saved data: snapshots and pending batches restore unchanged. Removing a key that saved data uses makes that data fail to decode.

0.10 also renames some APIs so that they follow one style:

| 0.9 | 0.10 |
| --- | --- |
| `createServer(schema, { historyLimit })` | `createServer(schema, { maxHistory })` |
| `createSyncHandler(schema, server, { bodyLimit })` | `createSyncHandler(schema, server, { maxBodySize })` |
| `SyncHttpError` | `SyncRequestError`, with the same `status` and `retryable` |
| `sync.stop()` and status `"stopped"` | `sync.close()` and status `"closed"` |

Errors now follow one rule. A non-number option, index or count throws `TypeError`. A number that is out of range or not an integer throws `RangeError`. Before, some threw `TypeError` and others a plain `Error`.

## Upgrading from 0.8 to 0.9

0.9 adds [List moves](collections.md#move-an-element). A 0.8 reader rejects `list/move`, and it rejects the `moves` field in snapshots that contain moved elements. Finish the steps above before calling `List.move()`.

If you keep a List view in sync with `observe()`, handle the new `move` change and apply changes in the order given. See the [List view example](transactions.md#update-a-list-view-incrementally).

Do not try to make moved data readable by an older runtime by removing the `moves` field or turning a move into a delete and an insert: that loses positions or element identity.

0.9 also adds the [`transform` event](reference.md#mutations-transactions-and-events). It is a local notification and adds no fields to batches or commits.

Guides for older releases are in the [repository history](https://github.com/EastSun5566/articollab/blob/v0.9.0/docs/recovery.md).

[Previous: Core reference](reference.md) · [Next: Performance](performance.md)
