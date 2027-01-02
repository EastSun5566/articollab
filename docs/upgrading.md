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

If you see `newer_format`, `older_format`, `protocol_version` or a [schema mismatch](recovery.md#deploying-a-new-schema), stop and keep the original data. Recover or export drafts with a matching reader before replacing any checkpoint. A server can [treat a removed action as a plain edit](actions.md#offline-and-deploys). If an edit [settles as `unknown`](recovery.md#coming-back-after-a-long-time-offline), check whether it took effect before repeating it.

## Restore the previous deployment

Stop writes and isolate the candidate's data, including pending drafts. Restore the previous app, schema and matching backup together. Keep candidate clients away from the restored server. Verify the document with a fresh reader.

The backup excludes later edits. Compare the two copies and reconcile those edits before reopening writes. If you cannot account for them, keep both copies and pause recovery.

## Upgrading from 0.26 to 0.27

Server checkpoints, server logs and client drafts have a new format. 0.27 refuses those of 0.26 with `WireDecodeError` and `code: "older_format"`, and leaves them where they are. Snapshots, such as [saved versions](sync.md#versions-and-restore), still open. Deploy clients and servers together: the [sync protocol](#sync-protocol-5-after-026) is new too.

**Before the deploy**, let open pages send their edits. A draft that is still unsent stays on the device, but only a 0.26 build can open it.

**Carry each document over.** Stop its server and back up its data. Then run this once with 0.26.1, with the schema and store you use:

```js
import { openServer } from "@articollab/sync";
import { openFileServerStore } from "@articollab/sync/node";

const store = await openFileServerStore("data/board");
const { server, close } = await openServer(Board, store);
const { snapshot, lastClientNumber } = server.checkpoint();
await store.compact({ format: 4, snapshot, lastClientNumber, clients: [], history: [] });
await close();
```

The document keeps its content and element IDs, so saved cursors and comments still point at the same place. It starts without open sessions or history: every page has to connect as a new writer. Keep `lastClientNumber`. Without it, new writers would reuse the IDs of earlier ones.

If you handle checkpoints yourself, `historyBaseSeqs`, `historyCopies` and `historyMapBefore` are gone. Each `history` entry is now [`{ commit, baseSeq, copies?, mapBefore? }`](reference.md#server-checkpoints).

`openServer()` closes its store when it rejects, as `connectSync()` does. To try again, open the store again.

### Sync protocol 5 after 0.26

HTTP requests and WebSocket upgrades must name protocol 5. A 0.26 client and a 0.27 server refuse each other with `409 protocol_version`, and the client stops with its pending edits intact. The built-in transports set `articollab-protocol=5`.

- A batch can have no operations. Process it like any other.
- WebSocket `submit` messages can have `since`, as `POST batches?since=n` has. Send the last server sequence the writer applied. The handler refuses a batch whose writer has a gap in the history with `409 history_gap`, and the writer resumes before sending it again.
- If you wrap a `SyncTransport`, pass the second argument of `submit` on.

If you read server log entries yourself, there is a new type, [`clean`](reference.md#server-log).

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

## Earlier releases

See the [0.26.1 upgrade notes](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md) for 0.9 to 0.25.

[Previous: Core reference](reference.md) · [Next: Performance](performance.md)
