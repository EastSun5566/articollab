# Recovery

Use a snapshot to start a new writer. Use a checkpoint to resume a writer and keep its pending edits. The [sync adapter](sync.md) handles recovery for you. Follow these steps if you write your own transport.

The examples use `Board` from [Collections](collections.md) and factories and decoders from `"@articollab/core"`. Supply your own `sendLater` callback to queue outgoing batches. Coordinate catch-up with live delivery so you apply each commit once, in order.

## Late join: a snapshot

Create a new writer against the current server:

```ts
const late = createClient(Board, {
  clientId: server.openClient(),
  snapshot: server.snapshot(),
  onBatch: sendLater,
});
```

The writer starts at the snapshot's server sequence with no pending edits. Its first batch has `seq: 1`.

Persist a newly opened session before handing out its ID when recovery matters. Ensure snapshot acquisition and subsequent commit delivery have a gap-free handoff.

## Restore: preserve original pending

Stop the old writer before reconstructing its document. With `savedMessage` containing its client checkpoint:

```ts
const saved = decodeClientCheckpoint(Board, JSON.parse(savedMessage));
const restored = createClient(Board, {
  clientId: saved.clientId,
  checkpoint: saved,
  onBatch: sendLater,
});
```

Reuse the original session. Restoring recreates the local view from the checkpoint and pending edits without sending a batch or emitting a change event.

To rebuild the server, use its own saved checkpoint and supply application policy/options again:

```ts
const server = createServer(Board, {
  checkpoint: decodeServerCheckpoint(Board, JSON.parse(serverMessage)),
  resolve,
});
```

Pass your existing `resolve` policy if you use one. The server checkpoint restores open sessions, retry results and the retained commit history.

Use the same schema/document lineage and the original still-open session. Only one writer may use a client ID. Disconnect or reload is not permanent session closure.

### Text snapshot boundaries

Text snapshots keep separate elements separate, even when joining two surrogate halves produces one emoji. The optional `surrogateBoundaries` field records where to split them on restore. Upgrade all readers before sharing snapshots that use this field. See the [snapshot reference](reference.md#snapshots).

If an older snapshot lost those boundaries, its text may no longer match its saved IDs. Keep the original snapshot, checkpoints and any operation records. Restore cannot infer the missing boundaries.

## Catch up before resubmitting

With `restored` and its matching `server`:

```ts
const watermark = restored.checkpoint().snapshot.serverSeq;
const commits = server.commitsSince(watermark);
if (commits === null) throw new Error("History gap; preserve checkpoint");
for (const commit of commits) restored.receive(commit);
// Re-read pending: catch-up may have acknowledged earlier submissions.
```

For example, batch 1 may have been accepted before the connection lost its response, while batch 2 was never submitted. Catch-up acknowledges batch 1. Only batch 2 still needs submission.

After catch-up, submit the earliest batch still pending. Apply its commit in order, then read pending again before choosing the next batch.

A result of `null` means the complete suffix is unavailable: the server keeps `maxHistory` commits, 1000 by default, not a byte limit. Do not replace the checkpoint with a fresh snapshot, which loses pending work. [Rebase](#coming-back-after-a-long-time-offline) instead.

## Coming back after a long time offline

If the server no longer has the commits a writer missed, resume it from the latest snapshot. Use `server.listClients()` to get the last batch the server processed for that writer.

```ts
const commits = server.commitsSince(watermark);
if (commits === null) {
  const session = server.listClients().find((each) => each.clientId === saved.clientId);
  if (session === undefined) throw new Error("Session closed; preserve checkpoint");
  // Read both in the same turn, with no batch from this writer processed between them.
  restored.rebase(server.snapshot(), session.lastSeq);
}
```

`doc.rebase(snapshot, processedSeq)` drops batches through `processedSeq` because the snapshot already accounts for them. Their `settled` promises resolve with `status: "unknown"` because the original commits are unavailable: the server may have accepted, transformed or rejected them. The client replays later batches and [blocks](#blocked-pending) at the first conflict.

For example, a vote count of 5 might include your vote or someone else's. An `unknown` outcome has no `commit`. Show the current count and check the user's vote record if your app keeps one. Sending a new vote automatically could count it twice.

If the server [dropped deleted IDs](sync.md#clean-documents-edited-for-years) meanwhile, pending edits next to them first move to the nearest element that is still there.

Elements present in both versions keep their IDs. When the view changes, observers get the difference and change listeners receive `{ origin: "rebase", serverSeq }`.

Then send the remaining pending batches as usual, in the same session. The [sync adapter](sync.md#status-and-failures) does all of this on its own. A session the server closed cannot resume: preserve the checkpoint.

## Blocked pending

Inspect a restored or live client's first replay failure:

```ts
const conflict = restored.replayConflict;
if (conflict !== null) {
  console.log(conflict.batch.seq, conflict.operationIndex);
}
```

Suppose one pending batch inserted an item and a later batch deletes that item. If the insertion is rejected, the deletion targets an ID that never became authoritative.

The valid server commit still advances the watermark. Visible state contains only the complete replayable batch prefix; the failed batch and later suffix remain pending. Blocked clients can read, checkpoint and receive, but cannot make actual edits. A later commit may make the work replayable again.

## Cancel a range of pending work

Trusted application code can acknowledge abandoned batches with `server.reject(originalBatch)`. This does not undo accepted effects or directly delete pending.

The following function uses the matching in-memory `server` and `restored` client above. It assumes no concurrent submissions or reentrant recovery; listeners may add local work but must not submit it during this function:

```ts
function cancelPending(): boolean {
  const limit = restored.checkpoint().lastLocalSeq;
  const missing = server.commitsSince(
    restored.checkpoint().snapshot.serverSeq,
  );
  if (missing === null) return false;
  for (const commit of missing) restored.receive(commit);

  while (true) {
    const batch = restored.checkpoint().pendingBatches[0];
    if (batch === undefined || batch.seq > limit) return true;
    const { commit } = server.reject(batch);
    restored.receive(commit);
  }
}
```

Catch-up first confirms accepted results without undoing them. The loop rereads pending after each acknowledgement and only cancels through the sequence captured at entry. Listener-created higher sequences remain pending and may themselves be blocked. A return value of `true` confirms the chosen range, not that pending is empty.

Other clients still need these commits through normal ordered delivery or catch-up. Runtime/listener errors propagate; completed commits are not rolled back. Authenticate the writer and coordinate cancellation in a real transport.

## Deploying a new schema

Snapshots and checkpoints must contain every collection in the schema. A missing one could mean the data is incomplete, so decoding fails with `WireDecodeError`. If your app has added a collection, [say so](#add-a-collection). Raising the schema version does not change saved data.

Raise the schema's [version](reference.md#schema-versions) when edits made by older code are no longer safe, for example when old code would write Map values without a field the new code needs:

```ts
const Board = defineDocument({ cards: map<Card>() }, { version: 2 });
```

Deploy the server first: an older server refuses batches that carry a version. Tabs still running the old code keep receiving changes, and their first edit fails the client: `sync.error` is a `SyncRequestError` with `code: "schema_version"`, and the client keeps its pending work. Ask the user to reload.

After the reload, the saved checkpoint can still hold edits the old code made. They keep their old version, so sending them would fail again. Check before connecting, and decide what to do with them:

```ts
const store = await openIndexedDbStore({ database: "my-app", key: `${documentId}:writer` });
try {
  const saved = await store.load();
  if (saved !== undefined) {
    const { pendingBatches } = decodeClientCheckpoint(Board, saved);
    if (pendingBatches.some((batch) => batch.version !== Board.version)) {
      throw new Error("Keep the draft for recovery before switching schemas");
    }
  }
} catch (error) {
  store.close();
  throw error;
}
const sync = await connectSync(Board, { transport, store });
```

On a mismatch the example releases the lock and leaves the draft in the store. Let the user recover or export it before starting a new writer. If the new schema cannot read the checkpoint at all, `decodeClientCheckpoint` throws `WireDecodeError`.

A `WireDecodeError` with `code: "newer_format"` means a newer Articollab release saved the checkpoint, perhaps in another tab. With `code: "older_format"`, an older release saved it. Keep the draft in both cases: ask the user to reload for a newer one, and [recover an older one](upgrading.md#upgrading-from-026-to-027) with the release that saved it.

If the checkpoint is readable and the user chooses to cancel the old batches, a server with `allowRejections` supports [`rejectPending()`](#cancel-a-range-of-pending-work) from a client that has not sent them yet.

### Add a collection

Say your documents hold a `body`, and the app gains a title and [tables](tables.md). Name the new collections in `added`:

```ts
const Note = defineDocument(
  { body: text({ embeds: { table: {} } }), title: value("Untitled"), ...tables.collections },
  { added: ["title", "tables", "tableCells"] },
);
```

A document stored before opens with the title `"Untitled"` and no tables. So does a page that kept an unsent draft: it sends the draft as usual. The schema version can stay the same, because edits made by the old code are still safe.

- **Deploy the server first.** A new page that connects to an older server stops with an error that names the missing collection. Open pages that run the old code keep working until someone changes the new collection. They then stop in `"failed"` with their unsent edits kept, and need a reload.
- **Keep the first value.** Do not change the initial value of an added `value()` or `counter()`. A page that was away since before the deploy would start from another value than the server.
- **Older versions still restore.** [Restoring a version](sync.md#versions-and-restore) saved before leaves the added collection as it is. To only show such a version, decode it with the schema it was saved with: `decodeSnapshot()` does not fill in what is missing.
- **The old code cannot open the document any more** once the server has saved it. Keep a [backup](upgrading.md#restore-the-previous-deployment) to be able to go back.
- **Data without a collection you did not name is refused**, and so is data that lacks a named one but holds an edit to it.

A named collection that is lost from the data without such an edit is not noticed. Once every document has been opened and saved with the new schema, you can remove the names. Older drafts and versions are then refused again.

Removing or renaming a collection, or changing its kind, is not supported. To replace one, add a collection under a new name and copy the content with [`server.write()`](server-wire.md#write-from-the-server).

## Permanently retiring a writer

After stopping the writer and handling pending, call `server.closeClient(saved.clientId)` and persist the server checkpoint.

Closure removes the session and its last retry, releases a `maxClients` slot, and rejects future submissions from that ID. It changes no authoritative state, tombstones or history. Issued IDs are not reused in normal same-lineage restore.

Do not use closure as disconnect, undo or pending recovery.

## Persistence and lineage

Save client pending before sending and server results before delivering. After each successful client receive, save its checkpoint even when the acknowledgement emits no change event. A [server store](sync.md#persist-the-server) saves each server change as it happens and restores the server from the last checkpoint and the changes after it.

A callback failure does not imply runtime rollback. If server saving fails after processing, stop using the advanced in-memory server and reload the last successful checkpoint before continuing.

Your storage and subscription handoff are application responsibilities. Same URL or origin does not prove document identity: bind checkpoints to the same lineage and coordinate one writer per identity. The core provides neither a lineage marker nor a writer lock.

The repository's browser recovery demo uses document-ID envelopes/headers and IndexedDB stores. Those are application examples, not core wire fields or authentication. Neither ordinary checkpoint containers nor these examples promise power-loss durability or cross-file transactions.

[Previous: Tables](tables.md) · [Next: Sync adapter](sync.md)
