# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## [0.26.1](https://github.com/EastSun5566/articollab/compare/v0.26.0...v0.26.1) (2026-12-31)

### Bug Fixes

* **Tables** — Joining paragraphs now keeps text in the right cell when two writers fill the same empty cell and a third fills another. Update all writers. This fix cannot restore text that already moved ([#262](https://github.com/EastSun5566/articollab/pull/262)).
* **Tables** — `setText()` keeps independent edits to other paragraphs in the same cell. Joining paragraphs preserves inline formatting and images in the text that remains ([#265](https://github.com/EastSun5566/articollab/pull/265)).
* **Undo** — Undoing several paragraph moves in one step restores the original paragraph breaks. Undo also reverts formatting and image edits grouped with a move while keeping later changes by other writers ([#264](https://github.com/EastSun5566/articollab/pull/264), [#268](https://github.com/EastSun5566/articollab/pull/268)).
* **React** — The default selector comparison now detects new `Set`, `Map`, `Date` and class instances by reference. It also checks symbol keys and the length of sparse arrays ([#266](https://github.com/EastSun5566/articollab/pull/266)).

## [0.26.0](https://github.com/EastSun5566/articollab/compare/v0.25.0...v0.26.0) (2026-12-30)

### ⚠ BREAKING CHANGES

* Deploy clients and servers together. HTTP requests and WebSocket upgrades require [sync protocol 4](docs/upgrading.md#sync-protocol-4-after-025). Version 0.25 cannot connect to 0.26. A protocol mismatch stops sync and leaves pending edits intact ([#256](https://github.com/EastSun5566/articollab/pull/256)).
* Create schemas and documents with `defineDocument()`, `createClient()` and `createServer()`. Their return types are now type-only exports. Direct construction, subclassing and `instanceof` checks through the package exports no longer work ([#254](https://github.com/EastSun5566/articollab/pull/254), [#258](https://github.com/EastSun5566/articollab/pull/258)).
* Custom writers must supply `ClientBatch.baseSeq`, the last server sequence applied when creating the batch. The built-in client already does this. Pending edits, replay entries and log entries without it fail decoding. Keep the original data for recovery with its original build ([#259](https://github.com/EastSun5566/articollab/pull/259)).
* `SyncTransport.submit` can return catch-up data. Wrappers typed to return `Promise<void>` can await the result or widen their return type ([#247](https://github.com/EastSun5566/articollab/pull/247)).

### Features

* Edit [tables](docs/tables.md) collaboratively with `defineTables()` from `@articollab/core/tables`, including in ProseMirror and Tiptap.
* Call [`flushLocal()`](docs/sync.md) to wait for local saves before switching documents, even while offline ([#237](https://github.com/EastSun5566/articollab/pull/237)).
* HTTP submissions can return missing commits in the same response, saving a round trip during offline catch-up ([#247](https://github.com/EastSun5566/articollab/pull/247)).

### Bug Fixes

* Undo and redo preserve paragraph boundaries and typing alongside moved paragraphs, including empty paragraphs and moves at the start of the document ([#230](https://github.com/EastSun5566/articollab/pull/230), [#249](https://github.com/EastSun5566/articollab/pull/249), [#250](https://github.com/EastSun5566/articollab/pull/250)).
* Counter undo accounts for the changes the server kept. Offline undo and redo count each change once ([#232](https://github.com/EastSun5566/articollab/pull/232)). Redo of pending actions uses the submitted arguments ([#238](https://github.com/EastSun5566/articollab/pull/238)).
* Closing a sync client preserves queued local edits. Retries that share a failed server save now report that failure ([#234](https://github.com/EastSun5566/articollab/pull/234), [#237](https://github.com/EastSun5566/articollab/pull/237)).

## [0.25.0](https://github.com/EastSun5566/articollab/compare/v0.24.0...v0.25.0) (2026-12-26)

### Upgrading from 0.24

* The protocol, commits and saved data are unchanged, so clients and servers can upgrade in either order and roll back. Existing code needs no change. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-024-to-025).
* If your server's `resolve` uses `concurrent.followMoves()`, upgrade the server soon: it could lose text. All the fixes below are in the server.
* A transaction that moves the same paragraphs more than once, or paragraphs to the top and others to or from it, now has all its moves taken back when another writer changed the Text meanwhile. Before, that could lose text or join paragraphs.

### Features

* **core:** Look for gaps in your rules with `testRules()`, from the new entry point `@articollab/core/testing`. Random writers edit a real server, sometimes offline, and the test fails with the shortest steps that break a rule. See [Look for gaps in the rules](docs/server-wire.md#look-for-gaps-in-the-rules) ([#222](https://github.com/EastSun5566/articollab/pull/222)).

### Bug Fixes

All in `concurrent.followMoves()`:

* **core:** Text or an embed typed in a paragraph that the same transaction then moves is no longer lost. It was, even with one writer ([#223](https://github.com/EastSun5566/articollab/pull/223)).
* **core:** A transaction that moves a paragraph and also edits another collection no longer makes the server throw. The page stopped in `failed` ([#222](https://github.com/EastSun5566/articollab/pull/222)).
* **core:** Pressing Enter in a paragraph that is moved, by the same writer or another, no longer joins it to the paragraph next to it ([#224](https://github.com/EastSun5566/articollab/pull/224)).
* **core:** When the server takes a move back, what its writer typed in the moved paragraph, or at the start of one, stays in that paragraph ([#218](https://github.com/EastSun5566/articollab/pull/218), [#221](https://github.com/EastSun5566/articollab/pull/221)).
* **core:** Two moves in one transaction no longer lose text or join paragraphs when another commit arrives first ([#218](https://github.com/EastSun5566/articollab/pull/218)).
* **core:** Moves with empty paragraphs, and moves next to line breaks that the same transaction typed or deleted, no longer have no effect. One limit is left when another writer changed the Text meanwhile: see [Keep typing in a moved paragraph](docs/concurrency.md#keep-typing-in-a-moved-paragraph) ([#223](https://github.com/EastSun5566/articollab/pull/223), [#224](https://github.com/EastSun5566/articollab/pull/224)).

## [0.24.0](https://github.com/EastSun5566/articollab/compare/v0.23.0...v0.24.0) (2026-12-25)

### Upgrading from 0.23

* The protocol, commits and saved data are unchanged, so clients and servers can upgrade in either order and roll back. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-023-to-024).
* `authorize`, and a host's `authorizeDocument`, are now asked again every 5 minutes about each open event stream and socket, with the request that opened it. If its token has expired by then, the client connects again, so give it a fresh one. `reauthorizeInterval` changes the time, and `0` turns it off.
* `SyncStatus` has a new value, `"read-only"`, so a `switch` over every status needs it. You only meet it once your `authorize` returns `readOnly`.
* A `SyncClient`, `SyncHandler` or `SyncHost` you write yourself, such as a test double, needs the new members. Catch-up, event stream and socket URLs have a new parameter, `articollab-access=1`.

### Features

* **sync:** Let some people only read. Return `readOnly: true` from `authorize`: the server refuses their edits, and the page knows it through `sync.readOnly`, `doc.readOnly` and React's `useSyncStatus()`. Editing throws, and the CodeMirror, ProseMirror and Tiptap extensions refuse typing. When an editor becomes a viewer, unsent edits are kept, and sent if they may edit again. See [Let some people only read](docs/sync.md#let-some-people-only-read) ([#214](https://github.com/EastSun5566/articollab/pull/214)).
* **sync:** Apply a change of permissions to open pages at once with `handler.reauthorize()` or `host.reauthorize(id)`. See [When permissions change](docs/sync.md#when-permissions-change) ([#214](https://github.com/EastSun5566/articollab/pull/214)).

### Bug Fixes

* **sync:** Someone whose access was removed no longer keeps receiving changes for as long as their page stays connected. Open connections are asked about again every 5 minutes, and those refused are closed ([#214](https://github.com/EastSun5566/articollab/pull/214)).
* **sync:** Over WebSocket, a page that a host's `authorizeDocument` refuses now stops in `failed` with status 403, as over HTTP. Before, it tried to connect again for ever ([#215](https://github.com/EastSun5566/articollab/pull/215)).

### Documentation

* Which rule goes where: who may open a document, edit it, make one kind of edit, or see a part of it. See [Which rule goes where](docs/sync.md#which-rule-goes-where) ([#214](https://github.com/EastSun5566/articollab/pull/214)).

## [0.23.0](https://github.com/EastSun5566/articollab/compare/v0.22.0...v0.23.0) (2026-12-25)

### Upgrading from 0.22

* Existing code needs no change. The protocol, commits and saved data are unchanged, so clients and servers can upgrade in either order and roll back. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-022-to-023) before moving a job or an approval from `server.write()` to `server.act()`.

### Features

* **core:** Run an action on the server with `server.act()`, for a scheduled job, an AI agent or an approval. The document's checks apply, as for a page, so the rules need not be repeated. A refusal commits nothing and returns the reason. An action that is not in the server's `actions` can only be run this way. See [Run one on the server](docs/actions.md#run-one-on-the-server) ([#209](https://github.com/EastSun5566/articollab/pull/209)).

## [0.22.0](https://github.com/EastSun5566/articollab/compare/v0.21.0...v0.22.0) (2026-12-25)

### Upgrading from 0.21

* The protocol, commits and saved data are unchanged, so clients and servers can upgrade in either order and roll back. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-021-to-022).
* A test that calls a check directly needs the new `changedKeys` field. An object you write yourself for the `MapCollection` type, such as a test double, needs `group()` and `rankIn()`.

### Features

* **core:** List the cards of a column or the files of a folder without going through the whole Map: `defineIndex()` says what to group and order by, and `map.group()` returns the keys. It also works in actions, resolvers and checks. See [Group and order the keys](docs/collections.md#group-and-order-the-keys) ([#201](https://github.com/EastSun5566/articollab/pull/201)).
* **core:** Let people order a group by hand. `map.rankIn()` makes a rank that puts a record right before another, so a move writes only the record that moved, and `rankBetween()` makes ranks for an import. See [Let people order a group](docs/collections.md#let-people-order-a-group) ([#203](https://github.com/EastSun5566/articollab/pull/203)).
* **core:** A check can look only at what a batch changed: `changedKeys()` returns the keys of a Map or `counterMap()` that it added, removed or gave another value. Such a rule stays fast in a large document ([#202](https://github.com/EastSun5566/articollab/pull/202)).

### Documentation

* A guide for [boards and file trees](docs/boards-and-trees.md): one Map of records, moves as actions, and checks that keep a tree free of cycles. The Kanban and folder tree examples now work this way ([#204](https://github.com/EastSun5566/articollab/pull/204)).

## [0.21.0](https://github.com/EastSun5566/articollab/compare/v0.20.0...v0.21.0) (2026-12-24)

### Upgrading from 0.20

* Clients that send no actions speak the same protocol and save the same formats, so clients and servers can upgrade in either order and roll back. Deploy a server that has the actions before pages call `doc.act()`. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-020-to-021).
* `SYNC_PROTOCOL` is now 3. A custom transport must name 3 only to submit a batch with an `action`, and 2 otherwise, for servers of 0.19 and 0.20 to serve it.
* A test that calls a resolver directly needs the new `user` field to type-check.

### Features

* **core, sync:** Name an edit with `defineActions()` and run it with `doc.act()`: at once on the page, and again on the server, on the document as it is by then. Two writers who each add "the next ticket" offline get two tickets. An action can refuse with a reason, waits offline like any edit, and is one undo step that reverts what the server committed. See [Actions](docs/actions.md) ([#192](https://github.com/EastSun5566/articollab/pull/192)).
* **core, sync:** Tell the server's rules who the user is. Declare a `user` with the document and return `{ user }` from `authorize`: `resolve`, checks and actions then get it, and a request without a valid user is refused. It is never sent to other writers or saved ([#193](https://github.com/EastSun5566/articollab/pull/193)).

### Bug Fixes

* **core:** Map observers now hear about every key that disappears when another writer's change stops a pending batch from applying. Before, a key the batch had set stayed in views built from the events ([#192](https://github.com/EastSun5566/articollab/pull/192)).
* **core:** A resolver that puts text in another order no longer stops a writer who had formatted across it. The server drops a mark that would end before it starts, instead of throwing ([#192](https://github.com/EastSun5566/articollab/pull/192)).
* **sync:** Unexpected errors while serving a WebSocket message now reach a host's `onError`, as those of HTTP requests do ([#193](https://github.com/EastSun5566/articollab/pull/193)).
* When the board refuses an edit, the Review starter undoes only the edits that depend on it and says how many. Before, going on meant discarding every unsaved edit, text included ([#195](https://github.com/EastSun5566/articollab/pull/195)).

## [0.20.0](https://github.com/EastSun5566/articollab/compare/v0.19.0...v0.20.0) (2026-12-24)

### Upgrading from 0.19

* Request, commit and saved-data formats are unchanged, so clients and servers can upgrade in either order and roll back. An object you write yourself for the `SyncClient` type, such as a test double, needs the new `rejectConflicting()`. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-019-to-020).

### Features

* **sync:** Cancel only the edits a refusal affects: `rejectConflicting()` cancels the pending batches that can no longer apply and submits the others. `rejectPending()` still cancels all of them ([#190](https://github.com/EastSun5566/articollab/pull/190)).

### Bug Fixes

* **core:** `undo()` no longer throws `Unknown text mark anchor` after text was refused and a mark on it cancelled ([#190](https://github.com/EastSun5566/articollab/pull/190)).
* The Review starter checks the board each batch leaves, so no operation can put a third card in Doing or list a card twice, and the page says why an edit was undone ([#188](https://github.com/EastSun5566/articollab/pull/188)).
* A writer of the Review starter whose later edits depend on a refused one can go on editing. Before, the page stayed blocked, also after a reload ([#189](https://github.com/EastSun5566/articollab/pull/189)).

## [0.19.0](https://github.com/EastSun5566/articollab/compare/v0.18.0...v0.19.0) (2026-12-23)

### Upgrading from 0.18

* Request URLs now carry an `articollab-protocol` parameter. Code that compares whole request URLs must compare the path instead.
* Saved data stays readable by 0.18 until your server gives reasons for changed or refused batches. After that, rolling back needs a backup. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-018-to-019).
* A test that builds a resolver's context itself needs the new `explain` function to type-check.

### Features

* **core:** Check the state a batch leaves with named rules: the `checks` option of `createServer` and `openServer`. A check that calls `reject()` refuses the whole batch, whichever operations led there ([#183](https://github.com/EastSun5566/articollab/pull/183)).
* **core, sync:** Tell writers why the server changed or refused a batch, with `reject(detail)` in a check and `explain(code, detail)` in a resolver. The reason is in the `transform` event and the `settled` outcome, also after a reload ([#184](https://github.com/EastSun5566/articollab/pull/184)).
* **sync:** Name the sync protocol version on every request. A client the server cannot serve stops with `code: "protocol_version"` and keeps its pending work ([#179](https://github.com/EastSun5566/articollab/pull/179)).
* **core:** Name the format of saved data that needs a newer reader. Reading data from a newer release throws `WireDecodeError` with `code: "newer_format"` ([#181](https://github.com/EastSun5566/articollab/pull/181)).

## [0.18.0](https://github.com/EastSun5566/articollab/compare/v0.17.1...v0.18.0) (2026-12-19)

### Upgrading from 0.17

* With TypeScript's `exactOptionalPropertyTypes`, `Map.update()` now accepts `undefined` to remove optional fields only. The wire and saved formats are unchanged. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-017-to-018).

### Performance

* Deliver observed List moves directly when a local batch or eligible remote commit contains a single operation on that List. Other collections can change in the same transaction.
* Reuse already decoded client and server checkpoints on restore, and validate allocation counters without parsing every saved bunch ID as JSON.

### Bug Fixes

* Keep formatting and embeds when dragging text within CodeMirror lines. Read only a run's own marks and embeds in ProseMirror.
* Preserve marks at the start and end of text when a concurrent paragraph move changes which paragraph sits at that edge.

### Examples

* Both React starters keep incompatible offline drafts available for download until the user chooses to discard them.
* Review requires approval of the revision the reviewer saw, leaves cards in place when the destination is full, and checks conflicting text by code point.
* File-tree conflict renames stay within the name length limit, including names with long extensions.

## [0.17.1](https://github.com/EastSun5566/articollab/compare/v0.17.0...v0.17.1) (2026-12-15)

### Upgrading from 0.17.0

* The wire, snapshot and checkpoint formats are unchanged. Existing writers can keep their saved checkpoints and pending edits.

### Bug Fixes

* Save offline edits when a restart request is refused. Reopening a saved checkpoint restores the same writer and its pending work.
* Time out stalled push handshakes and reconnect with backoff. A failed cancellation keeps the client blocked while its replay conflict remains, and it continues to receive updates.
* Reject Map updates that both set and remove a field, or expect the same field to be both present and missing, before changing state or recording a batch.
* Preserve marks over typing moved with a paragraph. Keep CodeMirror moves distinct from in-place rewrites of identical text, and keep ProseMirror compositions at their intended positions after a move.

### Examples

* Both React starters now use Articollab 0.17 and follow moved paragraphs before applying their other server policies.

## [0.17.0](https://github.com/EastSun5566/articollab/compare/v0.16.0...v0.17.0) (2026-12-13)

### Upgrading from 0.16

* Back up checkpoints and upgrade the server before the editor bindings. Paragraph moves send a new `copyOf` field that 0.16 servers reject.
* Servers can save `historyCopies` and `historyMapBefore` in checkpoints and `copies` in log entries. A 0.16 server cannot read data with these fields. Keep the original backups for rollback. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-016-to-017).

### Features

* [Move paragraphs](docs/collections.md#move-paragraphs) through `Text.moveBlocks()` or from ProseMirror, Tiptap and CodeMirror. Use [`followMoves()`](docs/concurrency.md#keep-typing-in-a-moved-paragraph) in a resolver to keep concurrent typing and its formatting with the moved paragraph.
* Use [`mergeMapSets()`](docs/concurrency.md#merge-map-values-set-at-the-same-time) in a resolver to combine concurrent changes to different fields of the same Map value.

### Bug Fixes

* Restore and undo Text marks and block attributes whose names match inherited JavaScript properties. Counter and CounterMap restore, undo and redo can cross zero even when the total change needs two safe integer operations.
* Keep sync resources with the active client during restart and close them when closing the connection. Close and restart handle overlapping work without reopening a closed connection.
* Keep validated saved ID ranges when decoding snapshots.

### Performance

* Decode saved ID ranges faster and avoid repeating ID list validation during snapshot restore. Store Text payloads in chunks per bunch.

### Examples

* Publish the initial session signing key atomically in both React starter templates so concurrent first starts use the same complete key.

## [0.16.0](https://github.com/EastSun5566/articollab/compare/v0.15.0...v0.16.0) (2026-12-08)

### Upgrading from 0.15

* Back up matching client and server checkpoints and upgrade the server and clients together. New batches carry `baseSeq`, and server checkpoints can now include `historyBaseSeqs`. A 0.15 runtime rejects those batch and checkpoint formats.
* Update direct calls to resolvers to pass the new `state` and `concurrent` fields. Check policies that inspect Map writes before allowing `map/update`. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-015-to-016) for compatibility and rollback details.

### Features

* Use [Map field updates](docs/collections.md#change-some-fields) to change selected fields and optionally require expected values. Undo restores only the fields the edit changed.
* Read authoritative state and concurrent commits from a [resolver](docs/server-wire.md#read-the-document-in-a-resolver). Use the [concurrent edit helpers](docs/concurrency.md#conflict-aware-edits) to delete text typed into a deleted range or keep a replacement that lost as a proposal.
* Use [`server.write()`](docs/server-wire.md#write-from-the-server) for trusted server edits and `doc.clientId` to identify a writer. Run server edits through `host.use()` to save and broadcast their commits.

### Examples

* Try the [Review React template](templates/review-react/README.md) for text replacement and card move proposals that are checked again on approval.

## [0.15.0](https://github.com/EastSun5566/articollab/compare/v0.14.1...v0.15.0) (2026-12-07)

### Upgrading from 0.14

* Handle `status: "unknown"` before reading a `BatchOutcome`'s commit. A batch the server already processed now settles after a history-gap rebase, even when its original commit is unavailable.
* Upgrade the server before enabling a schema version. Preserve pending work from older writers before moving them to the new version.
* Stop all processes that use the same file store and upgrade them together. The checkpoint and log formats stay the same. See [Upgrading](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-014-to-015).

### Features

* Set a [schema version](docs/reference.md#schema-versions) to refuse edits from writers using a different schema version. With no version configured, batch encoding stays the same.
* Collaborate on [task lists](docs/tiptap.md#task-lists) with ProseMirror and Tiptap. Enable the task list mapping when your schema supports checked items.

### Bug Fixes

* Keep a file-store lock while its owner can still write. Automatic takeover requires confirmation that the owning process exited.
* Limit HTTP bodies before forwarding and bound messages queued while WebSockets wait for a document. A Node HTTP response that arrives before the request body finishes closes that connection after sending the response.
* Report errors from writer allocation and batch application to the Sync Host's `onError`, while keeping the existing HTTP and WebSocket replies.

### Examples

* Try task lists in the rich editors. The Tiptap example shares one copy of ProseMirror.
* The Tiptap starter rejects short session signing keys and can set Secure cookies for HTTPS deployments.

## [0.14.1](https://github.com/EastSun5566/articollab/compare/v0.14.0...v0.14.1) (2026-12-05)

### Upgrading from 0.14.0

* Wire, snapshot and checkpoint formats are unchanged.
* Sync handlers now allow 1,000 open WebSockets by default, including sockets without a subscription. A sync host applies the limit per loaded document. If your deployment needs more, set [`maxSockets`](docs/reference.md#websocket) explicitly.
* The HTTP transport now [limits SSE input](docs/reference.md#client-receive-limit) to 4 MiB of UTF-8 per line or event. The sync client catches up over HTTP when the stream exceeds the limit.

### Bug Fixes

* Resolve `track().settled` even when a server change listener throws. The listener's error still propagates from `receive()`.
* Keep receiving commits when pending replay is still blocked after cancellation.
* Close the store and transport if `connectSync()` fails during startup.
* Prevent in-flight requests from reopening documents once a sync host starts closing. Pass original request, registration and storage errors to the host's `onError` callback.
* Read a Postgres checkpoint and its log from the same database snapshot across lease changes. A failed lease release reports the error and allows the same pool to reopen the document once the lease is free.

## [0.14.0](https://github.com/EastSun5566/articollab/compare/v0.13.0...v0.14.0) (2026-12-04)

### Upgrading from 0.13

* Existing operations, snapshots and checkpoints keep their format. Upgrade sync servers before enabling history-gap recovery, allow the `resume` action in `authorize`, and handle `origin: "rebase"` when inspecting change events.
* Stop every process that shares file-store data before upgrading. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-013-to-014) for lock recovery and mixed-version Postgres hosts.

### Features

* Resume an offline writer after a history gap by adopting the server's current snapshot, keeping unsent edits and continuing the same session. See [Recovery](docs/recovery.md#coming-back-after-a-long-time-offline).
* Save document versions and [restore a snapshot](docs/sync.md#versions-and-restore) as ordinary edits so connected writers receive the update.
* Follow text with stable ranges and show comment highlights in [ProseMirror, Tiptap and CodeMirror](docs/comments.md).
* [Run several sync hosts](docs/sync.md#run-several-servers) on a shared Postgres pool. Requests and WebSocket upgrades can go through another host to reach the one holding the document lease.
* [File stores coordinate across processes](docs/reference.md#lock-files). The sync handler groups submissions that arrive during a save, and server stores compact by log size as well as entry count.

### Performance

* Restore long Lists and Texts without reading all IDs one by one.
* Speed up plain-text insertions in long ProseMirror paragraphs, both while typing and when receiving an edit.

### Examples

* In the [Rich Text example](examples/README.md#rich-text-editor), save and restore versions or reconnect after a long offline period.
* Try [comment threads in Tiptap](examples/README.md#comment-on-text) and [several servers sharing Postgres](examples/README.md#several-servers).
* The [Tiptap and React starter](templates/tiptap-react/README.md) uses the published Node adapter and gives each browser its own writer session.

## [0.13.0](https://github.com/EastSun5566/articollab/compare/v0.12.0...v0.13.0) (2026-12-01)

### Upgrading from 0.12

* The wire and checkpoint formats are unchanged. 0.12 and 0.13 readers can share documents that use the same schema and lineage.
* To bind writer sessions to users, record the owner in `registered` and check it in `authorize`. Writer IDs are sequential and visible to other writers. See [Authenticate writers](docs/sync.md#authenticate-writers).

### Features

* Bind a [CodeMirror 6 editor](docs/codemirror.md) to a Text with `@articollab/codemirror`. The binding supports input methods and remote selections, and exposes formatting state for the `decorate` callback.
* Serve a Fetch handler with `toNodeListener` from `@articollab/sync/node`. Use `toFetchRequest` to pass WebSocket upgrade headers, including cookies, to `authorize`. See [Sync adapter](docs/sync.md).
* Record who registered each writer session with the `registered` hook in `createSyncHandler` or `createSyncHost`.

### Examples

* Start a collaborative notes app from the [Tiptap and React starter](templates/tiptap-react/README.md) with `npx degit EastSun5566/articollab/templates/tiptap-react`.
* Try private lists and a read-only user in the [React todo example](examples/README.md#react-todo-list).
* Run the [Text Editor example](examples/README.md#text-editor), now built on `@articollab/codemirror`.

## [0.12.0](https://github.com/EastSun5566/articollab/compare/v0.11.0...v0.12.0) (2026-11-30)

### Upgrading from 0.11

* Use the scoped packages `@articollab/core`, `@articollab/sync`, `@articollab/react`, `@articollab/prosemirror` and `@articollab/tiptap`. The [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-011-to-012) maps the old imports to their replacements.
* Existing 0.11 snapshots and checkpoints restore with the same schema and document lineage. Upgrade every reader before writing Text embeds.
* When moving a Postgres store from a dedicated connection to a pool, stop the writers that use advisory locks before starting the writers that use leases. The checkpoint and entry tables stay the same.

### Features

* Bind a [ProseMirror editor](docs/prosemirror.md) or a [Tiptap editor](docs/tiptap.md) to a collaborative Text, with formatting, composition, undo and remote selections.
* Store [inline and block embeds](docs/collections.md#embed-objects-in-text) in Text. Editors can map them to images, mentions and horizontal rules. Read Text ranges with `toDelta(index, count)` and `blocks(index, count)`.
* Serve many documents from one handler with [`createSyncHost()`](docs/sync.md#serve-many-documents), and share one Postgres pool across stores. Renewable leases prevent a previous owner from writing after another host takes over.

### Examples

* Recover an offline draft after reload and review a replacement in the [rich text example](examples/README.md#rich-text-editor).
* Review a proposed move against the current board in the [Kanban example](examples/README.md#review-a-card-move).
* Keep lists in separate documents in the [React example](examples/README.md#react-todo-list), or try the [Tiptap and React example](examples/README.md#tiptap-in-react).

### Bug Fixes

* Report when a sync watermark is ahead of the server.

## [0.12.0-beta.1](https://github.com/EastSun5566/articollab/compare/abdfde470e1441abd783d892db54ae8b31f4f419...v0.12.0-beta.1) (2026-11-29)

### Features

* Serve many documents from one sync handler with [`createSyncHost()`](docs/sync.md#serve-many-documents).
* Share a Postgres pool across server stores. Renewable leases prevent a previous owner from writing after another host takes over. Multiple hosts can initialize the tables at the same time.
* Store [inline objects in Text](docs/collections.md#embed-objects-in-text) and map them to inline nodes in ProseMirror and Tiptap.

### Bug Fixes

* Hide remote selections during input-method composition in ProseMirror so Chrome does not keep an intermediate candidate in the confirmed text.

### Examples

* Switch between separately saved lists in the [React todo list](examples/README.md#react-todo-list).
* Restore an offline draft after reload and review a replacement in the [rich text editor](examples/README.md#rich-text-editor).
* Review a proposed move against the current board in the [Kanban example](examples/README.md#review-a-card-move).

### Upgrading

Upgrade all readers before enabling Text embeds. Older readers, including 0.12.0-beta.0, reject embed operations and snapshots containing embeds. Stop advisory-lock writers before switching the same documents to a pool. See the [upgrade guide](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-011-to-012).

## [0.12.0-beta.0](https://github.com/EastSun5566/articollab/compare/v0.11.0...caa028e9e8340a1c9d28b5be3c37cb35cdba1ff6) (2026-11-29)

### ⚠ BREAKING CHANGES

* Install and import the scoped packages: `@articollab/core`, `@articollab/sync`, `@articollab/react`, `@articollab/prosemirror`, and `@articollab/tiptap`. See [Upgrading from 0.11 to 0.12](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-011-to-012) for the import mapping. Wire and checkpoint formats stay the same.

### Features

* Bind a [ProseMirror editor](docs/prosemirror.md) or a [Tiptap editor](docs/tiptap.md) to an Articollab Text, with formatting, composition, undo and remote selections.
* Read Text ranges with `toDelta(index, count)` and `blocks(index, count)`.
* Try the [Tiptap and React example](examples/README.md#tiptap-in-react).

### Bug Fixes

* Report a sync watermark that is ahead of the server ([e077ecd](https://github.com/EastSun5566/articollab/commit/e077ecdbbaa13134453dc665f97e0f8d275b5a7e)).

## [0.11.0](https://github.com/EastSun5566/articollab/compare/v0.10.0...v0.11.0) (2026-11-28)

### Features

* **react:** hooks for documents, collections, sync, presence and undo ([eceb866](https://github.com/EastSun5566/articollab/commit/eceb866eb3faaac0834d9a6e5e5abe765390944e))
* **server:** record server changes and restore from a log ([8030a26](https://github.com/EastSun5566/articollab/commit/8030a26597ea199fcf2bcb1f5558459e51a5d15f))
* **sync:** persist a server incrementally through a store ([3e4b56c](https://github.com/EastSun5566/articollab/commit/3e4b56ce21830b9c2f0ec0a47a91ffac7b02675a))
* **sync:** store a server's log in files ([98d2771](https://github.com/EastSun5566/articollab/commit/98d27711fb11691b231833a360120620e5925fbd))
* **sync:** store a server's log in Postgres ([a3e98f9](https://github.com/EastSun5566/articollab/commit/a3e98f95cc2e213fe896b66d661fbc8f5dade38c))

### Examples

* Add a [React todo list](examples/README.md#react-todo-list) and a [ProseMirror rich text editor](examples/README.md#rich-text-editor). The rich text editor sends IME input after confirmation.

### Upgrading

Existing 0.10 snapshots and checkpoints can be restored with the same schema and document lineage. See [Upgrading from 0.10 to 0.11](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-010-to-011) for switching to a server store and exporting a checkpoint before rolling back.

## [0.11.0-beta.0](https://github.com/EastSun5566/articollab/compare/v0.10.0...v0.11.0-beta.0) (2026-11-28)

### Features

* **react:** hooks for documents, collections, sync, presence and undo ([eceb866](https://github.com/EastSun5566/articollab/commit/eceb866eb3faaac0834d9a6e5e5abe765390944e))
* **server:** record server changes and restore from a log ([8030a26](https://github.com/EastSun5566/articollab/commit/8030a26597ea199fcf2bcb1f5558459e51a5d15f))
* **sync:** persist a server incrementally through a store ([3e4b56c](https://github.com/EastSun5566/articollab/commit/3e4b56ce21830b9c2f0ec0a47a91ffac7b02675a))
* **sync:** store a server's log in files ([98d2771](https://github.com/EastSun5566/articollab/commit/98d27711fb11691b231833a360120620e5925fbd))
* **sync:** store a server's log in Postgres ([a3e98f9](https://github.com/EastSun5566/articollab/commit/a3e98f95cc2e213fe896b66d661fbc8f5dade38c))

### Bug Fixes

* **examples:** keep IME drafts local in the rich text editor ([0cdf459](https://github.com/EastSun5566/articollab/commit/0cdf459786cace7e020db01b6ec0edcb29648f04))

## [0.10.0](https://github.com/EastSun5566/articollab/compare/v0.9.0...v0.10.0) (2026-11-27)

### ⚠ BREAKING CHANGES

* **sync:** `SyncHttpError` is now `SyncRequestError`.
* **sync:** Replace `sync.stop()` with `sync.close()` and check for status `"closed"` in place of `"stopped"`.
* **options:** Rename `historyLimit` to `maxHistory` in `createServer()` and `bodyLimit` to `maxBodySize` in `createSyncHandler()`.
* **errors:** Numeric options, indices and counts now throw `TypeError` for non-numbers and `RangeError` for out-of-range or non-integer numbers.
* **wire and checkpoints:** Upgrade all readers before using Counters or Text formatting in a shared document. 0.9 rejects `counter/add`, `counterMap/add`, `counterMap/delete`, `text/mark`, `text/block` and Text snapshots containing `marks` or `blocks`.
* **schema migrations:** Changing a Value to a Counter requires a data migration. Old `value/set` operations can remain in retry records after pending work is confirmed and history is empty. See [Upgrading from 0.9 to 0.10](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-09-to-010).

### Features

* add Counter and CounterMap collections ([ebbae79](https://github.com/EastSun5566/articollab/commit/ebbae79fd74d20a722b72d3c6fe7be91e1714bbc))
* cap, group and exclude undo steps ([9595976](https://github.com/EastSun5566/articollab/commit/959597654220f5f988e5e62c584d3676a002579f))
* let several tabs open writers from one store key ([512225f](https://github.com/EastSun5566/articollab/commit/512225f277210ccb1fb7f0af6aaf6c79b0821d23))
* share presence over the sync channel ([38fa673](https://github.com/EastSun5566/articollab/commit/38fa673453a4f5205e5f0d9d715d783108d933df))
* **sync:** add a WebSocket transport ([00e4aed](https://github.com/EastSun5566/articollab/commit/00e4aede17842590d741c94a1243d108d773c558))
* **text:** format Text paragraphs with block attributes ([44aebcf](https://github.com/EastSun5566/articollab/commit/44aebcfc03d653080ff69e48c6edf88c45013a0e))
* **text:** format Text with anchored marks ([05f3adc](https://github.com/EastSun5566/articollab/commit/05f3adcdbd71a9e6fe9e75a9f128e17dc3752c26))
* track a batch's outcome with track() and settled() ([f01e3ea](https://github.com/EastSun5566/articollab/commit/f01e3ea1c63139321f849861b6b66fe4978d7fae))
* undo and redo a writer's own changes ([06e390a](https://github.com/EastSun5566/articollab/commit/06e390a2599941af1f8a355da19d2b3aee0f9a37))
* **undo:** undo and redo paragraph attributes ([1c3e194](https://github.com/EastSun5566/articollab/commit/1c3e194eda66075c1a4a54917abd70e7324cfcc0))
* **undo:** undo and redo Text formatting ([13875be](https://github.com/EastSun5566/articollab/commit/13875bee83ca71203a98526d03c2b150f2b673d9))
* validate payloads with Standard Schema ([8dc6569](https://github.com/EastSun5566/articollab/commit/8dc6569fb60a029e598848618467fdd9d23f3cba))

### Bug Fixes

* throw TypeError for non-number List and Text indices ([67cc855](https://github.com/EastSun5566/articollab/commit/67cc855d864e55f0854f95d889476fe28dac39dc))

## [0.10.0-beta.0](https://github.com/EastSun5566/articollab/compare/v0.9.0...v0.10.0-beta.0) (2026-11-26)

### ⚠ BREAKING CHANGES

* **sync:** `SyncHttpError` is now `SyncRequestError`.
* **sync:** Replace `sync.stop()` with `sync.close()` and check for status `"closed"` in place of `"stopped"`.
* **options:** Rename `historyLimit` to `maxHistory` in `createServer()` and `bodyLimit` to `maxBodySize` in `createSyncHandler()`.
* **errors:** Numeric options, indices and counts now throw `TypeError` for non-numbers and `RangeError` for out-of-range or non-integer numbers.
* **wire and checkpoints:** Upgrade all readers before using Counters or Text formatting in a shared document. 0.9 rejects `counter/add`, `counterMap/add`, `counterMap/delete`, `text/mark`, `text/block` and Text snapshots containing `marks` or `blocks`.
* **schema migrations:** Changing a Value to a Counter requires a data migration. Old `value/set` operations can remain in retry records after pending work is confirmed and history is empty. See [Upgrading from 0.9 to 0.10](https://github.com/EastSun5566/articollab/blob/v0.26.1/docs/upgrading.md#upgrading-from-09-to-010).

### Features

* add Counter and CounterMap collections ([ebbae79](https://github.com/EastSun5566/articollab/commit/ebbae79fd74d20a722b72d3c6fe7be91e1714bbc))
* cap, group and exclude undo steps ([9595976](https://github.com/EastSun5566/articollab/commit/959597654220f5f988e5e62c584d3676a002579f))
* let several tabs open writers from one store key ([512225f](https://github.com/EastSun5566/articollab/commit/512225f277210ccb1fb7f0af6aaf6c79b0821d23))
* share presence over the sync channel ([38fa673](https://github.com/EastSun5566/articollab/commit/38fa673453a4f5205e5f0d9d715d783108d933df))
* **sync:** add a WebSocket transport ([00e4aed](https://github.com/EastSun5566/articollab/commit/00e4aede17842590d741c94a1243d108d773c558))
* **text:** format Text paragraphs with block attributes ([44aebcf](https://github.com/EastSun5566/articollab/commit/44aebcfc03d653080ff69e48c6edf88c45013a0e))
* **text:** format Text with anchored marks ([05f3adc](https://github.com/EastSun5566/articollab/commit/05f3adcdbd71a9e6fe9e75a9f128e17dc3752c26))
* track a batch's outcome with track() and settled() ([f01e3ea](https://github.com/EastSun5566/articollab/commit/f01e3ea1c63139321f849861b6b66fe4978d7fae))
* undo and redo a writer's own changes ([06e390a](https://github.com/EastSun5566/articollab/commit/06e390a2599941af1f8a355da19d2b3aee0f9a37))
* **undo:** undo and redo paragraph attributes ([1c3e194](https://github.com/EastSun5566/articollab/commit/1c3e194eda66075c1a4a54917abd70e7324cfcc0))
* **undo:** undo and redo Text formatting ([13875be](https://github.com/EastSun5566/articollab/commit/13875bee83ca71203a98526d03c2b150f2b673d9))
* validate payloads with Standard Schema ([8dc6569](https://github.com/EastSun5566/articollab/commit/8dc6569fb60a029e598848618467fdd9d23f3cba))

### Bug Fixes

* throw TypeError for non-number List and Text indices ([67cc855](https://github.com/EastSun5566/articollab/commit/67cc855d864e55f0854f95d889476fe28dac39dc))

## [0.9.0](https://github.com/EastSun5566/articollab/compare/v0.8.0...v0.9.0) (2026-11-22)

### Features

* move List elements without changing their identity ([0015b6d](https://github.com/EastSun5566/articollab/commit/0015b6d1e252f155ed95088a8325bf16a1e48d18))
* report when the server transforms or rejects a writer's batch ([c4aedc1](https://github.com/EastSun5566/articollab/commit/c4aedc12a038875999ee0b8d4fe25b3692c13173))

### Bug Fixes

* **examples:** hide the kanban rename form when no card is selected ([8e373b5](https://github.com/EastSun5566/articollab/commit/8e373b542c16799e2ba86e5467eefc798531b7f0))
* reject a moved element's position ID as a List target ([22be679](https://github.com/EastSun5566/articollab/commit/22be679fdd38cbc9f741f1b4bddb72009d790280))

## [0.9.0-beta.0](https://github.com/EastSun5566/articollab/compare/v0.8.0...v0.9.0-beta.0) (2026-11-22)

### Features

* move List elements without changing their identity ([0015b6d](https://github.com/EastSun5566/articollab/commit/0015b6d1e252f155ed95088a8325bf16a1e48d18))
* report when the server transforms or rejects a writer's batch ([c4aedc1](https://github.com/EastSun5566/articollab/commit/c4aedc12a038875999ee0b8d4fe25b3692c13173))

### Bug Fixes

* **examples:** hide the kanban rename form when no card is selected ([8e373b5](https://github.com/EastSun5566/articollab/commit/8e373b542c16799e2ba86e5467eefc798531b7f0))
* reject a moved element's position ID as a List target ([22be679](https://github.com/EastSun5566/articollab/commit/22be679fdd38cbc9f741f1b4bddb72009d790280))

## [0.8.0](https://github.com/EastSun5566/articollab/compare/v0.7.2...v0.8.0) (2026-11-22)

### Features

* add a keyed Map collection ([2e26a3e](https://github.com/EastSun5566/articollab/commit/2e26a3e9eba622a47eccc301f5f5638ceac9c2c2))
* **sync:** persist checkpoints in IndexedDB or a file, saving after every local edit ([8588428](https://github.com/EastSun5566/articollab/commit/8588428a5dc3a751bbde9665cfa4caa59aae9763))

### Bug Fixes

* **sync:** finish a closing store's operations before releasing its lock ([834aa14](https://github.com/EastSun5566/articollab/commit/834aa14a966fffbc45f7b5326b73d9c883bf3827))

### Performance Improvements

* **text:** reuse saved ID ranges when building snapshots ([a010d09](https://github.com/EastSun5566/articollab/commit/a010d09abcc966c2b1854c4b171438cdd1de6e4b))

### Benchmarks

* measure checkpoint save and restore costs for JSON, gzip and Brotli ([9efc26a](https://github.com/EastSun5566/articollab/commit/9efc26aaf837834c67e5675ef11307aff8dd1e2a))

### Upgrade

Existing 0.7.2 checkpoints restore with the same schema, document lineage and writer sessions. Upgrade all readers before enabling Map for a shared document. The Node.js file store uses the default lock manager from Node.js 24.5. See the [upgrade guide](docs/recovery.md#upgrading-from-07-to-08).

## [0.7.2](https://github.com/EastSun5566/articollab/compare/v0.7.1...v0.7.2) (2026-11-22)

### Bug Fixes

* **sync:** bound SSE backpressure for slow readers ([b7a38ff](https://github.com/EastSun5566/articollab/commit/b7a38ff3f00648044a2e8b00bba20880cd056a06))

### Performance Improvements

* **sync:** avoid building checkpoints to read client progress ([1049898](https://github.com/EastSun5566/articollab/commit/10498988d6a8eeac11c44964f6309dabb34614f2))

### Dependencies

* upgrade articulated to 1.4.0 ([7367a0e](https://github.com/EastSun5566/articollab/commit/7367a0ed296c1d9b9f9d15c3caa709353ed961e7))

## [0.7.1](https://github.com/EastSun5566/articollab/compare/v0.7.0...v0.7.1) (2026-11-21)

### Bug Fixes

* **sync:** preserve terminal states and cancellation boundaries ([581f1ea](https://github.com/EastSun5566/articollab/commit/581f1ea04f19c7db26f938c143d4e9d3162f4feb))
* **sync:** serialize stream admission and clean up aborted requests ([a6ef353](https://github.com/EastSun5566/articollab/commit/a6ef353977017ec2b00b92bf0c0e007e9726419e))

## [0.7.0](https://github.com/EastSun5566/articollab/compare/v0.6.0...v0.7.0) (2026-11-09)

### Features

* **sync:** push commits over server-sent events ([f95de6b](https://github.com/EastSun5566/articollab/commit/f95de6b1606a1ae9ab0287c7c723e234c6b202c2))

## [0.6.0](https://github.com/EastSun5566/articollab/compare/v0.5.0...v0.6.0) (2026-11-07)

### Features

* **client:** report own list sets discarded by deletes ([f4d2094](https://github.com/EastSun5566/articollab/commit/f4d209446bb23b07d32b7c053e43244fc9a16209))
* **server:** list open client sessions ([f6164cf](https://github.com/EastSun5566/articollab/commit/f6164cf9b0b213d3dae46aa549dc645329032779))
* **sync:** add a polling sync engine with HTTP transport and handler ([e91f5e4](https://github.com/EastSun5566/articollab/commit/e91f5e44750d8bdc4f220d069a15e948e5c77e97))

## [0.5.0](https://github.com/EastSun5566/articollab/compare/v0.4.0...v0.5.0) (2026-10-30)

### Features

* add opt-in List visible change subscriptions ([2fa6949](https://github.com/EastSun5566/articollab/commit/2fa69491afe4b102e52d6fccb8236fe8c71fc6fb))
* add stable Text and List cursors ([9d9ade1](https://github.com/EastSun5566/articollab/commit/9d9ade1aec15b462ea91b45fcf58dc7ce651c113))
* **examples:** add CodeMirror text editor prototype ([a0f3915](https://github.com/EastSun5566/articollab/commit/a0f3915e88722b1b2eeeba2d20767dd0f47b8ac6))

### Bug Fixes

* keep root lint independent of example dependencies ([1c7e232](https://github.com/EastSun5566/articollab/commit/1c7e23254c1b0381a3cf37bbb12cba986c0b3911))

## [0.4.0](https://github.com/EastSun5566/articollab/compare/v0.3.1...v0.4.0) (2026-10-21)

### Features

* add opt-in Text visible change subscriptions ([f0967ed](https://github.com/EastSun5566/articollab/commit/f0967ed73bfdce1194419f41c0870d89ea07b78f))

### Bug Fixes

* preserve surrogate boundaries in Text snapshots ([830c782](https://github.com/EastSun5566/articollab/commit/830c782fc640a2637de3156b9dad99b94e45858b))

## [0.3.1](https://github.com/EastSun5566/articollab/compare/v0.3.0...v0.3.1) (2026-10-19)

### Performance Improvements

* **client:** compare pending reconciliation at affected IDs ([21bfc08](https://github.com/EastSun5566/articollab/commit/21bfc087c1713372f32bc476e1f39890bb2a7ed4))

## [0.3.0](https://github.com/EastSun5566/articollab/compare/v0.2.0...v0.3.0) (2026-10-18)

### ⚠ BREAKING CHANGES

* All participating runtimes must support list/set before exchanging updates; 0.2 runtimes cannot decode the new operation.

### Features

* add stable-identity list updates ([853463c](https://github.com/EastSun5566/articollab/commit/853463cacd7df8eb15957c33289ef546022664fe))

### Bug Fixes

* **ci:** allow npm processing time and refresh beta docs ([cc34cf6](https://github.com/EastSun5566/articollab/commit/cc34cf66600b1d1ac1463062e6364de4ad17102a))
* validate text ranges and avoid redundant collection work ([3bb4b86](https://github.com/EastSun5566/articollab/commit/3bb4b86e607a61dad5fafdf64a183d3256e327d0))

## [0.3.0-beta.0](https://github.com/EastSun5566/articollab/compare/v0.2.0...v0.3.0-beta.0) (2026-10-15)

### ⚠ BREAKING CHANGES

* All participating runtimes must support list/set before exchanging updates; 0.2 runtimes cannot decode the new operation.

### Features

* add stable-identity list updates ([853463c](https://github.com/EastSun5566/articollab/commit/853463cacd7df8eb15957c33289ef546022664fe))

### Bug Fixes

* validate text ranges and avoid redundant collection work ([3bb4b86](https://github.com/EastSun5566/articollab/commit/3bb4b86e607a61dad5fafdf64a183d3256e327d0))

## 0.2.0 (2026-10-11)

### ⚠ BREAKING CHANGES

* new receive batches require canonical insertion namespaces by default. Set allowCustomClientNamespaces to true for application-owned incoming ID policy. Retained retries and trusted rejection preserve their original results.
* server submissions require an open issued ID; maxClients bounds open sessions; server checkpoints now use lastClientNumber and clients instead of replays. Old server checkpoints are rejected.

### Features

* add articulated-backed lists ([4057591](https://github.com/EastSun5566/articollab/commit/4057591bd88a71a345d1d73ae17fa658210c2b65))
* add articulated-backed text ([f72378f](https://github.com/EastSun5566/articollab/commit/f72378fb645d5a2f8e5da1f80bb3f9c82c04f130))
* add asynchronous wire resume example ([66bfebe](https://github.com/EastSun5566/articollab/commit/66bfebe6d3de3c6ee661abb9a3d791cf67e0cbdc))
* add bounded server commit catch-up ([2479222](https://github.com/EastSun5566/articollab/commit/24792222c4da3439937fc547b5cd09cd0189e0fb))
* add browser and server checkpoint recovery example ([bf2916e](https://github.com/EastSun5566/articollab/commit/bf2916ee0e3582671bb7178a5c2bfb3185656e76))
* add browser checkpoint reload recovery example ([2426a2e](https://github.com/EastSun5566/articollab/commit/2426a2e5ccb5704b4f97029f06b5b96477987984))
* add client checkpoint restore ([82dd231](https://github.com/EastSun5566/articollab/commit/82dd231ad91d7fcbee49c956c63cc8970bb98f8c))
* add client-side server reconciliation ([89d2876](https://github.com/EastSun5566/articollab/commit/89d287655e46264eed856c359800c52666788d58))
* add explicit server rejection and pending recovery ([ce5c5be](https://github.com/EastSun5566/articollab/commit/ce5c5be2fe01e8757f7be6d8ce5ed9e0c972a55e))
* add explicit server-issued client sessions ([d380a43](https://github.com/EastSun5566/articollab/commit/d380a4317604427b8d81d479497370ec16fc122b))
* add file-backed checkpoint recovery example ([20ba75b](https://github.com/EastSun5566/articollab/commit/20ba75b56ac50629dc5424232c83499c4a5ed02f))
* add file-backed HTTP recovery example ([bd307ef](https://github.com/EastSun5566/articollab/commit/bd307ef9080e50ed2fda7721e407e87b14001b81))
* add HTTP pending rejection recovery ([67a2766](https://github.com/EastSun5566/articollab/commit/67a2766da0119235f494d5690a29b279bd242094))
* add minimal HTTP sync example ([42aadb1](https://github.com/EastSun5566/articollab/commit/42aadb188b5ce5024af587357d0e577865be8881))
* add minimal in-memory resume workflow ([cad9431](https://github.com/EastSun5566/articollab/commit/cad9431768d4f00b88042cdfcc9b41ff686ca4cd))
* add minimal server runtime ([36e7d3b](https://github.com/EastSun5566/articollab/commit/36e7d3b06b6633fe641a1ab68f8d3cb8f617fed6))
* add opt-in client batch namespace guard ([53b6dbe](https://github.com/EastSun5566/articollab/commit/53b6dbe4a61c7ea40ff700db0d8754036633c3ef))
* add server batch policies ([c9d7c3e](https://github.com/EastSun5566/articollab/commit/c9d7c3e6ec7e59667f822fdba551282845eb9744))
* add server checkpoint restore ([9194af2](https://github.com/EastSun5566/articollab/commit/9194af2513f8f2b59fd18dea3a9b567837153afe))
* add server client capacity limit ([9ee0de9](https://github.com/EastSun5566/articollab/commit/9ee0de9c8f4a88274dd213e847563d600b031272))
* add server retry deduplication ([0c772d7](https://github.com/EastSun5566/articollab/commit/0c772d7d3b31c3dc2cbca77a6bd7ebd7d1301887))
* add snapshot hydration ([2f0ee2b](https://github.com/EastSun5566/articollab/commit/2f0ee2b56777ccb6956a06b5ddc9c8d195d63581))
* add strict wire decoding ([45451b8](https://github.com/EastSun5566/articollab/commit/45451b8a73708f17c206661d9fe47728e688064e))
* add typed optimistic value runtime ([617a8c9](https://github.com/EastSun5566/articollab/commit/617a8c9949abeaf92ab3f0c29b9e1736bbd9ea80))
* enforce incoming client insertion namespaces ([d3b62be](https://github.com/EastSun5566/articollab/commit/d3b62be9e978dd94f03282ab28f2d94e0c6099c4))
* expose pending replay conflicts ([a6e4631](https://github.com/EastSun5566/articollab/commit/a6e4631968f7d01653b193dabe25fd87e0d0e8e2))
* guard browser recovery document lineage ([913e2ee](https://github.com/EastSun5566/articollab/commit/913e2eed08a0fdc9177d2840510e3c5c3f513ee1))
* restore HTTP clients from checkpoints ([1197c70](https://github.com/EastSun5566/articollab/commit/1197c7010a64a1fc7bac1562fb6c10bc22435880))

### Bug Fixes

* **ci:** wait for published registry metadata ([6d1f554](https://github.com/EastSun5566/articollab/commit/6d1f5540cb2d79931d399a0f459b6abdbdfabf9d))
* handle deeply nested JSON without recursive traversal ([ed49d36](https://github.com/EastSun5566/articollab/commit/ed49d36d6131363558ed63d42245d36a9e1c3e29))
* validate local JSON payloads before mutation ([a4b0c52](https://github.com/EastSun5566/articollab/commit/a4b0c5205f660350429987c303549fc6e03f0083))

## 0.2.0-beta.1 (2026-10-10)

### ⚠ BREAKING CHANGES

* new receive batches require canonical insertion namespaces by default. Set allowCustomClientNamespaces to true for application-owned incoming ID policy. Retained retries and trusted rejection preserve their original results.
* server submissions require an open issued ID; maxClients bounds open sessions; server checkpoints now use lastClientNumber and clients instead of replays. Old server checkpoints are rejected.

### Features

* add articulated-backed lists ([4057591](https://github.com/EastSun5566/articollab/commit/4057591bd88a71a345d1d73ae17fa658210c2b65))
* add articulated-backed text ([f72378f](https://github.com/EastSun5566/articollab/commit/f72378fb645d5a2f8e5da1f80bb3f9c82c04f130))
* add asynchronous wire resume example ([66bfebe](https://github.com/EastSun5566/articollab/commit/66bfebe6d3de3c6ee661abb9a3d791cf67e0cbdc))
* add bounded server commit catch-up ([2479222](https://github.com/EastSun5566/articollab/commit/24792222c4da3439937fc547b5cd09cd0189e0fb))
* add browser and server checkpoint recovery example ([bf2916e](https://github.com/EastSun5566/articollab/commit/bf2916ee0e3582671bb7178a5c2bfb3185656e76))
* add browser checkpoint reload recovery example ([2426a2e](https://github.com/EastSun5566/articollab/commit/2426a2e5ccb5704b4f97029f06b5b96477987984))
* add client checkpoint restore ([82dd231](https://github.com/EastSun5566/articollab/commit/82dd231ad91d7fcbee49c956c63cc8970bb98f8c))
* add client-side server reconciliation ([89d2876](https://github.com/EastSun5566/articollab/commit/89d287655e46264eed856c359800c52666788d58))
* add explicit server rejection and pending recovery ([ce5c5be](https://github.com/EastSun5566/articollab/commit/ce5c5be2fe01e8757f7be6d8ce5ed9e0c972a55e))
* add explicit server-issued client sessions ([d380a43](https://github.com/EastSun5566/articollab/commit/d380a4317604427b8d81d479497370ec16fc122b))
* add file-backed checkpoint recovery example ([20ba75b](https://github.com/EastSun5566/articollab/commit/20ba75b56ac50629dc5424232c83499c4a5ed02f))
* add file-backed HTTP recovery example ([bd307ef](https://github.com/EastSun5566/articollab/commit/bd307ef9080e50ed2fda7721e407e87b14001b81))
* add HTTP pending rejection recovery ([67a2766](https://github.com/EastSun5566/articollab/commit/67a2766da0119235f494d5690a29b279bd242094))
* add minimal HTTP sync example ([42aadb1](https://github.com/EastSun5566/articollab/commit/42aadb188b5ce5024af587357d0e577865be8881))
* add minimal in-memory resume workflow ([cad9431](https://github.com/EastSun5566/articollab/commit/cad9431768d4f00b88042cdfcc9b41ff686ca4cd))
* add minimal server runtime ([36e7d3b](https://github.com/EastSun5566/articollab/commit/36e7d3b06b6633fe641a1ab68f8d3cb8f617fed6))
* add opt-in client batch namespace guard ([53b6dbe](https://github.com/EastSun5566/articollab/commit/53b6dbe4a61c7ea40ff700db0d8754036633c3ef))
* add server batch policies ([c9d7c3e](https://github.com/EastSun5566/articollab/commit/c9d7c3e6ec7e59667f822fdba551282845eb9744))
* add server checkpoint restore ([9194af2](https://github.com/EastSun5566/articollab/commit/9194af2513f8f2b59fd18dea3a9b567837153afe))
* add server client capacity limit ([9ee0de9](https://github.com/EastSun5566/articollab/commit/9ee0de9c8f4a88274dd213e847563d600b031272))
* add server retry deduplication ([0c772d7](https://github.com/EastSun5566/articollab/commit/0c772d7d3b31c3dc2cbca77a6bd7ebd7d1301887))
* add snapshot hydration ([2f0ee2b](https://github.com/EastSun5566/articollab/commit/2f0ee2b56777ccb6956a06b5ddc9c8d195d63581))
* add strict wire decoding ([45451b8](https://github.com/EastSun5566/articollab/commit/45451b8a73708f17c206661d9fe47728e688064e))
* add typed optimistic value runtime ([617a8c9](https://github.com/EastSun5566/articollab/commit/617a8c9949abeaf92ab3f0c29b9e1736bbd9ea80))
* enforce incoming client insertion namespaces ([d3b62be](https://github.com/EastSun5566/articollab/commit/d3b62be9e978dd94f03282ab28f2d94e0c6099c4))
* expose pending replay conflicts ([a6e4631](https://github.com/EastSun5566/articollab/commit/a6e4631968f7d01653b193dabe25fd87e0d0e8e2))
* guard browser recovery document lineage ([913e2ee](https://github.com/EastSun5566/articollab/commit/913e2eed08a0fdc9177d2840510e3c5c3f513ee1))
* restore HTTP clients from checkpoints ([1197c70](https://github.com/EastSun5566/articollab/commit/1197c7010a64a1fc7bac1562fb6c10bc22435880))

### Bug Fixes

* **ci:** wait for published registry metadata ([6d1f554](https://github.com/EastSun5566/articollab/commit/6d1f5540cb2d79931d399a0f459b6abdbdfabf9d))
* handle deeply nested JSON without recursive traversal ([ed49d36](https://github.com/EastSun5566/articollab/commit/ed49d36d6131363558ed63d42245d36a9e1c3e29))
* validate local JSON payloads before mutation ([a4b0c52](https://github.com/EastSun5566/articollab/commit/a4b0c5205f660350429987c303549fc6e03f0083))

## 0.2.0-beta.0 (2026-10-09)

### ⚠ BREAKING CHANGES

* server submissions require an open issued ID; maxClients bounds open sessions; server checkpoints now use lastClientNumber and clients instead of replays. Old server checkpoints are rejected.

### Features

* add articulated-backed lists ([4057591](https://github.com/EastSun5566/articollab/commit/4057591bd88a71a345d1d73ae17fa658210c2b65))
* add articulated-backed text ([f72378f](https://github.com/EastSun5566/articollab/commit/f72378fb645d5a2f8e5da1f80bb3f9c82c04f130))
* add asynchronous wire resume example ([66bfebe](https://github.com/EastSun5566/articollab/commit/66bfebe6d3de3c6ee661abb9a3d791cf67e0cbdc))
* add bounded server commit catch-up ([2479222](https://github.com/EastSun5566/articollab/commit/24792222c4da3439937fc547b5cd09cd0189e0fb))
* add browser and server checkpoint recovery example ([bf2916e](https://github.com/EastSun5566/articollab/commit/bf2916ee0e3582671bb7178a5c2bfb3185656e76))
* add browser checkpoint reload recovery example ([2426a2e](https://github.com/EastSun5566/articollab/commit/2426a2e5ccb5704b4f97029f06b5b96477987984))
* add client checkpoint restore ([82dd231](https://github.com/EastSun5566/articollab/commit/82dd231ad91d7fcbee49c956c63cc8970bb98f8c))
* add client-side server reconciliation ([89d2876](https://github.com/EastSun5566/articollab/commit/89d287655e46264eed856c359800c52666788d58))
* add explicit server rejection and pending recovery ([ce5c5be](https://github.com/EastSun5566/articollab/commit/ce5c5be2fe01e8757f7be6d8ce5ed9e0c972a55e))
* add explicit server-issued client sessions ([d380a43](https://github.com/EastSun5566/articollab/commit/d380a4317604427b8d81d479497370ec16fc122b))
* add file-backed checkpoint recovery example ([20ba75b](https://github.com/EastSun5566/articollab/commit/20ba75b56ac50629dc5424232c83499c4a5ed02f))
* add file-backed HTTP recovery example ([bd307ef](https://github.com/EastSun5566/articollab/commit/bd307ef9080e50ed2fda7721e407e87b14001b81))
* add HTTP pending rejection recovery ([67a2766](https://github.com/EastSun5566/articollab/commit/67a2766da0119235f494d5690a29b279bd242094))
* add minimal HTTP sync example ([42aadb1](https://github.com/EastSun5566/articollab/commit/42aadb188b5ce5024af587357d0e577865be8881))
* add minimal in-memory resume workflow ([cad9431](https://github.com/EastSun5566/articollab/commit/cad9431768d4f00b88042cdfcc9b41ff686ca4cd))
* add minimal server runtime ([36e7d3b](https://github.com/EastSun5566/articollab/commit/36e7d3b06b6633fe641a1ab68f8d3cb8f617fed6))
* add opt-in client batch namespace guard ([53b6dbe](https://github.com/EastSun5566/articollab/commit/53b6dbe4a61c7ea40ff700db0d8754036633c3ef))
* add server batch policies ([c9d7c3e](https://github.com/EastSun5566/articollab/commit/c9d7c3e6ec7e59667f822fdba551282845eb9744))
* add server checkpoint restore ([9194af2](https://github.com/EastSun5566/articollab/commit/9194af2513f8f2b59fd18dea3a9b567837153afe))
* add server client capacity limit ([9ee0de9](https://github.com/EastSun5566/articollab/commit/9ee0de9c8f4a88274dd213e847563d600b031272))
* add server retry deduplication ([0c772d7](https://github.com/EastSun5566/articollab/commit/0c772d7d3b31c3dc2cbca77a6bd7ebd7d1301887))
* add snapshot hydration ([2f0ee2b](https://github.com/EastSun5566/articollab/commit/2f0ee2b56777ccb6956a06b5ddc9c8d195d63581))
* add strict wire decoding ([45451b8](https://github.com/EastSun5566/articollab/commit/45451b8a73708f17c206661d9fe47728e688064e))
* add typed optimistic value runtime ([617a8c9](https://github.com/EastSun5566/articollab/commit/617a8c9949abeaf92ab3f0c29b9e1736bbd9ea80))
* expose pending replay conflicts ([a6e4631](https://github.com/EastSun5566/articollab/commit/a6e4631968f7d01653b193dabe25fd87e0d0e8e2))
* guard browser recovery document lineage ([913e2ee](https://github.com/EastSun5566/articollab/commit/913e2eed08a0fdc9177d2840510e3c5c3f513ee1))
* restore HTTP clients from checkpoints ([1197c70](https://github.com/EastSun5566/articollab/commit/1197c7010a64a1fc7bac1562fb6c10bc22435880))

### Bug Fixes

* **ci:** wait for published registry metadata ([6d1f554](https://github.com/EastSun5566/articollab/commit/6d1f5540cb2d79931d399a0f459b6abdbdfabf9d))
* handle deeply nested JSON without recursive traversal ([ed49d36](https://github.com/EastSun5566/articollab/commit/ed49d36d6131363558ed63d42245d36a9e1c3e29))
* validate local JSON payloads before mutation ([a4b0c52](https://github.com/EastSun5566/articollab/commit/a4b0c5205f660350429987c303549fc6e03f0083))

## 0.1.0-beta.1 (2026-10-08)

### Features

* add articulated-backed lists ([4057591](https://github.com/EastSun5566/articollab/commit/4057591bd88a71a345d1d73ae17fa658210c2b65))
* add articulated-backed text ([f72378f](https://github.com/EastSun5566/articollab/commit/f72378fb645d5a2f8e5da1f80bb3f9c82c04f130))
* add asynchronous wire resume example ([66bfebe](https://github.com/EastSun5566/articollab/commit/66bfebe6d3de3c6ee661abb9a3d791cf67e0cbdc))
* add bounded server commit catch-up ([2479222](https://github.com/EastSun5566/articollab/commit/24792222c4da3439937fc547b5cd09cd0189e0fb))
* add browser and server checkpoint recovery example ([bf2916e](https://github.com/EastSun5566/articollab/commit/bf2916ee0e3582671bb7178a5c2bfb3185656e76))
* add browser checkpoint reload recovery example ([2426a2e](https://github.com/EastSun5566/articollab/commit/2426a2e5ccb5704b4f97029f06b5b96477987984))
* add client checkpoint restore ([82dd231](https://github.com/EastSun5566/articollab/commit/82dd231ad91d7fcbee49c956c63cc8970bb98f8c))
* add client-side server reconciliation ([89d2876](https://github.com/EastSun5566/articollab/commit/89d287655e46264eed856c359800c52666788d58))
* add explicit server rejection and pending recovery ([ce5c5be](https://github.com/EastSun5566/articollab/commit/ce5c5be2fe01e8757f7be6d8ce5ed9e0c972a55e))
* add file-backed checkpoint recovery example ([20ba75b](https://github.com/EastSun5566/articollab/commit/20ba75b56ac50629dc5424232c83499c4a5ed02f))
* add file-backed HTTP recovery example ([bd307ef](https://github.com/EastSun5566/articollab/commit/bd307ef9080e50ed2fda7721e407e87b14001b81))
* add HTTP pending rejection recovery ([67a2766](https://github.com/EastSun5566/articollab/commit/67a2766da0119235f494d5690a29b279bd242094))
* add minimal HTTP sync example ([42aadb1](https://github.com/EastSun5566/articollab/commit/42aadb188b5ce5024af587357d0e577865be8881))
* add minimal in-memory resume workflow ([cad9431](https://github.com/EastSun5566/articollab/commit/cad9431768d4f00b88042cdfcc9b41ff686ca4cd))
* add minimal server runtime ([36e7d3b](https://github.com/EastSun5566/articollab/commit/36e7d3b06b6633fe641a1ab68f8d3cb8f617fed6))
* add server batch policies ([c9d7c3e](https://github.com/EastSun5566/articollab/commit/c9d7c3e6ec7e59667f822fdba551282845eb9744))
* add server checkpoint restore ([9194af2](https://github.com/EastSun5566/articollab/commit/9194af2513f8f2b59fd18dea3a9b567837153afe))
* add server client capacity limit ([9ee0de9](https://github.com/EastSun5566/articollab/commit/9ee0de9c8f4a88274dd213e847563d600b031272))
* add server retry deduplication ([0c772d7](https://github.com/EastSun5566/articollab/commit/0c772d7d3b31c3dc2cbca77a6bd7ebd7d1301887))
* add snapshot hydration ([2f0ee2b](https://github.com/EastSun5566/articollab/commit/2f0ee2b56777ccb6956a06b5ddc9c8d195d63581))
* add strict wire decoding ([45451b8](https://github.com/EastSun5566/articollab/commit/45451b8a73708f17c206661d9fe47728e688064e))
* add typed optimistic value runtime ([617a8c9](https://github.com/EastSun5566/articollab/commit/617a8c9949abeaf92ab3f0c29b9e1736bbd9ea80))
* expose pending replay conflicts ([a6e4631](https://github.com/EastSun5566/articollab/commit/a6e4631968f7d01653b193dabe25fd87e0d0e8e2))
* guard browser recovery document lineage ([913e2ee](https://github.com/EastSun5566/articollab/commit/913e2eed08a0fdc9177d2840510e3c5c3f513ee1))
* restore HTTP clients from checkpoints ([1197c70](https://github.com/EastSun5566/articollab/commit/1197c7010a64a1fc7bac1562fb6c10bc22435880))

### Bug Fixes

* handle deeply nested JSON without recursive traversal ([ed49d36](https://github.com/EastSun5566/articollab/commit/ed49d36d6131363558ed63d42245d36a9e1c3e29))
* validate local JSON payloads before mutation ([a4b0c52](https://github.com/EastSun5566/articollab/commit/a4b0c5205f660350429987c303549fc6e03f0083))
