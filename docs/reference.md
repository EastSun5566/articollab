# Core reference

Look up public APIs, data formats and sync rules. For a runnable example, start with the [quick start](quick-start.md).

## Compatibility

This reference follows `main` and describes 0.26.1. If you installed 0.26.0 from npm, use the [0.26.0 reference](https://github.com/EastSun5566/articollab/blob/v0.26.0/docs/reference.md). Before 1.0, [APIs, sync protocols and saved data formats can change](upgrading.md#compatibility-before-10). Update every reader of a document before enabling [new operations](upgrading.md#enabling-new-operations).

Numeric options, indices and counts follow one rule: a non-number throws `TypeError`, and a number that is out of range or not an integer throws `RangeError`. Size and count limits are named `max*`, and objects that hold connections, locks or storage are released with `close()`.

When handling `WireDecodeError`, use its `name`, JSON Pointer `path`, `code` and `format`. The message is for people and its wording can change.

## Public API

Import from `"@articollab/core"`, [`defineTables()`](#tables) from `"@articollab/core/tables"` and [`testRules()`](#testing-the-rules) from `"@articollab/core/testing"`; internal modules and example helpers are not package entrypoints. Define a schema with `defineDocument()` and create documents with `createClient()` and `createServer()`. Their return types, `DocumentSchema`, `ClientDocument` and `ServerDocument`, are type-only exports. The `@articollab/core/adapter` entry point is for sync and editor bindings.

| API | Purpose |
| --- | --- |
| `defineDocument(definition, options?)`, `value(initialValue)`, `list<T>()`, `text(options?)`, `map<T>()`, `counter(initialValue = 0)`, `counterMap()` | Fixed typed schema; property keys are wire paths. `options.version` gives it a [version](#schema-versions), `options.user` says [what a user is](#the-user), and `options.added` names [added collections](#added-collections). List, Text, Map and `counterMap()` start empty. `text({ marks, blocks, embeds })` lists the marks, paragraph attributes and embedded objects a Text accepts. |
| `SchemaVersionError` | Thrown by `server.receive()` for a batch made under another [schema version](#schema-versions). |
| `value(initialValue, schema)`, `list(schema)`, `map(schema)`, `PayloadValidationError` | Validate every written payload with a Standard Schema, locally and on the server; the payload type comes from the schema. |
| `createClient(schema, options)` | Requires nonempty `clientId` and `onBatch`; optional `snapshot` or `checkpoint`, never both, and `user`, for the page's run of [actions](#the-user). |
| `doc.clientId` | The writer ID the client was created with, the `clientId` of its batches. Readable inside a transaction. |
| `doc.state` | Readonly collection bindings; mutate through Value/List/Text/Map/Counter methods. |
| `doc.transact(callback)` | Groups synchronous mutations and returns the callback result. |
| `doc.on("change", listener)` | Subscribes to document-level events; returns an unsubscribe function. |
| `doc.on("discard", listener)` | Subscribes to this writer's List `set()` and `move()` operations that the server applied after their element was deleted. |
| `doc.on("transform", listener)` | Subscribes to this writer's batches that the server transformed or rejected. |
| `doc.track(callback)`, `doc.settled(batch)` | Like `transact`, and also return the batch and a promise of its outcome; or that promise for any pending batch. |
| `defineActions(schema, definitions)` | Names edits that the page and the server both run, each `{ args, run }`; see [Actions](#actions). |
| `doc.act(action, args)` | Runs an action as one batch and returns the batch and a promise of its outcome. |
| `server.clean({ keep?, minRanges? })` | Drops the IDs of deleted List and Text elements, and the history; see [Cleaning](#cleaning). |
| `doc.rebase(snapshot, processedSeq)` | Starts again from a newer snapshot after a history gap, replaying the pending batches the server has not processed; see [Rebase after a history gap](#rebase-after-a-history-gap). |
| `createUndoManager(doc, options?)` | Undo and redo for this writer's own changes; optional `captureTimeout` (default 500 ms), `maxSteps` (default 1000) and `paths`. |
| `restoreSnapshot(doc, snapshot)` | Edits the document so that it reads as a snapshot, in one batch; see [Restore a snapshot](#restore-a-snapshot). |
| `doc.state.body.observe(listener)` | Opt-in visible Text edits and format changes; returns an unsubscribe function. |
| `format(index, count, key, value)`, `attributesAt(index)`, `toDelta(index?, count?)` on Text | Set or remove a mark on a range; read one element's marks; read the text, or `count` elements from `index`, as runs of equal marks. |
| `insertEmbed(index, key, value)`, `setEmbed(index, value)`, `embedAt(index)` on Text | Insert one element that holds an object; give an embed a new value; read the embed at an index, or `undefined` for a character. |
| `EMBED_CHARACTER` | `"\uFFFC"`, what an embed reads as in a Text's string and change events. |
| `formatBlocks(index, count, key, value)`, `blockAt(index)`, `blocks(index?, count?)` on Text | Set or remove a paragraph attribute on the paragraphs a range touches; read one paragraph's attributes; list every paragraph, or those a range touches. |
| `moveBlocks(index, count, to)` on Text | Move paragraphs, with their marks, embeds and attributes, to right before another paragraph or to the end. |
| `doc.state.items.observe(listener)` | Opt-in visible List moves, splices and in-place sets; returns an unsubscribe function. |
| `defineIndex({ by, order? })`, `defineIndex({ by, compare })` | Describes how to group and order a Map's keys for its `group()`; see [Map](#map). |
| `defineTables(options?)` from `"@articollab/core/tables"` | Tables that several people edit at once: the collections that hold them, and how to read and change one; see [Tables](#tables). |
| `rankBetween(low, high, key)` | A string that sorts between two others, for ordering by hand; see [Map](#map). |
| `doc.state.settings.observe(listener)` | Opt-in visible Map sets and deletes, with previous values; returns an unsubscribe function. |
| `doc.state.votes.observe(listener)` | Opt-in visible `counterMap()` changes, each key's new and previous count; returns an unsubscribe function. |
| `cursorAt(index, bind?)`, `cursorIndex(cursor)` on Text and List | Stable gap positions: create a frozen cursor, then resolve its current index or `undefined`. |
| `rangeAt(index, count)`, `rangeIndex(range)` on Text | A `CursorRange` that follows `count` elements from `index`, such as the text of a comment thread, and where it is now; see [Ranges](#ranges). |
| `doc.receive(commit)` | Applies the next authoritative commit, acknowledges own pending work and replays the rest. |
| `doc.readOnly` | Whether this writer may only read, as its sync client heard from the server. Editing, undo and `act()` throw then; commits are still received. |
| `doc.replayConflict`, `doc.checkpoint()` | Read the first replay failure or save authoritative state and pending work. |
| `createServer(schema, options?)` | Optional synchronous `resolve` and [`checks`](#checks), [`actions`](#actions) and `onActionError`, restore `checkpoint` and the `log` recorded after it, `maxHistory` (default 1000), `maxClients` (optional open-session bound), and `allowCustomClientNamespaces` (default false). |
| `server.openClient()`, `server.closeClient(clientId)` | Issue a writer ID or permanently retire it; neither creates a commit. |
| `server.listClients()` | Open sessions with the last batch the server processed from each, for finding idle writers. |
| `server.receive(batch, { user? })`, `server.reject(batch)` | Process a batch or replay its original result; return `{ commit, replayed }`. |
| `server.act(action, args, { user? })` | Run an action on the server, under the checks; returns `{ commit, reason }`. See [Server actions](#server-actions). |
| `server.write(edit)` | Make a trusted change on the server, in one batch the resolver and the checks do not see; returns `{ value, commit }`. See [Server writes](#server-writes). |
| `server.snapshot()`, `server.checkpoint()`, `server.commitsSince(watermark)` | Late join, server restore, and complete ordered catch-up or `null`. |
| `server.on("entry", listener)` | Subscribes to each session opened or closed and each new batch processed, as [log entries](#server-log); returns an unsubscribe function. |
| `decodeClientBatch`, `decodeServerCommit`, `decodeSnapshot`, `decodeClientCheckpoint`, `decodeServerCheckpoint`, `decodeServerLogEntry` | Each takes `(schema, unknown)`, validates parsed wire data and returns an owned frozen object. A checkpoint decoder given its own result for the same schema returns it without checking it again. |
| `decodeCursor(unknown)` | Validates a parsed cursor, such as one from an application presence channel, and returns an owned frozen copy. |
| `decodeCursorRange(unknown)` | Validates a parsed `{ from, to }` range, such as one stored with a comment, and returns an owned frozen copy. |
| `assertClientBatchNamespace(batch, expectedClientId)` | Explicit authenticated writer binding and canonical insertion namespace check; returns `void` or throws `TypeError`. |
| `WireDecodeError` | Decoder error with `name`, JSON Pointer `path` (root `/`) and a readable message. [Saved data of another release](#saved-data-formats) also has a `code`, `"newer_format"` or `"older_format"`, and the `format` it names, if any. |
| `SAVED_DATA_FORMAT` | The only saved-data format this release reads. See [saved-data formats](#saved-data-formats). |
| `CollectionConflictError` | Thrown by `server.receive()` for an operation that cannot apply to the current state, such as an unknown List anchor; the server is unchanged. |

The entrypoint also exports these types, grouped by role rather than implementation file:

| Types | Role |
| --- | --- |
| `JsonPrimitive`, `JsonValue` | JSON-compatible payload types. |
| `DocumentOptions` | The options of `defineDocument()`. |
| `SchemaShape`, `CollectionSchema`, `ValueSchema`, `ListSchema`, `TextSchema`, `MapSchema`, `CounterSchema`, `CounterMapSchema`, `ValueType`, `ListType`, `MapType` | Schema descriptors and inferred element types. |
| `MarkConfig`, `MarkExpand`, `MarkShape`, `MarkValue`, `BlockConfig`, `BlockShape`, `EmbedConfig`, `EmbedShape` | Text mark, paragraph attribute and embed configuration, and the value type of each. |
| `Value`, `List`, `Text`, `MapCollection`, `Counter`, `CounterMap`, `DocumentState` | Typed collection views. |
| `CreateClientOptions`, `CreateServerOptions`, `ServerResolveContext`, `ServerResolver`, `ServerCheck`, `ServerCheckContext` | Construction and batch policy contracts. |
| `ServerClientSession` | One open writer session from `server.listClients()`. |
| `ValueSetOperation`, `ListInsertOperation`, `ListDeleteOperation`, `ListSetOperation`, `ListMoveOperation`, `ListOperation`, `TextInsertOperation`, `TextDeleteOperation`, `TextMarkOperation`, `TextBlockOperation`, `TextEmbedOperation`, `TextSetOperation`, `TextOperation`, `TextIdRange`, `MapSetOperation`, `MapDeleteOperation`, `MapOperation`, `CounterAddOperation`, `CounterMapAddOperation`, `CounterMapDeleteOperation`, `CounterMapOperation`, `Operation`, `DocumentOperation` | Collection wire operations; `DocumentOperation<S>` restricts path and payload to a schema. |
| `ServerActionResult` | What `server.act()` returns. |
| `ClientBatchRef`, `ClientBatch`, `ServerCommit`, `ServerReceipt`, `ServerReplayEntry` | Batch identity, authoritative result, local routing metadata and retry entries. |
| `Action`, `ActionDefinition`, `ActionContext`, `BatchAction` | A named action, what `defineActions()` takes for one, what its `run` gets as third argument, and an action as a batch carries it. |
| `ActionChange`, `RefusedActionOutcome` | What `doc.act()` returns, and the outcome of an action that refused on the page. |
| `CommitReason` | `{ code, detail? }`: why a commit differs from its batch. See [reasons](#reasons). |
| `ConcurrentChanges` | What a resolver's `concurrent` holds: the commits a batch's writer had not seen. |
| `ServerLogEntry` | One recorded server change: a session opened or closed, a batch processed with its commit, or a server write. |
| `LocalChangeEvent`, `ServerChangeEvent`, `ChangeEvent`, `PendingReplayConflict` | Local/server notifications and the first blocked pending operation. |
| `DiscardEvent` | This writer's List sets and moves that had no effect because their element was already deleted. |
| `TransformEvent` | This writer's original batch, the acknowledged commit and the operations the server dropped. |
| `BatchOutcome`, `KnownBatchOutcome`, `UnknownBatchOutcome` | What [`settled()`](#track-and-settled) resolves to. |
| `TextChange`, `TextChangeEvent`, `TextFormatChange`, `TextBlockChange`, `TextEmbedChange` | Visible Text element edits, format changes, paragraph changes and new or changed embeds from an opt-in subscription. |
| `TextMark`, `TextAttributes`, `TextAttributesOf`, `TextDeltaOp`, `TextEmbed`, `TextBlock`, `TextBlockEntry`, `TextEmbedEntry` | Saved marks, an element's marks, `toDelta()` runs, an embed's object, `blocks()` entries, saved paragraph attributes and saved embeds. |
| `ListChange`, `ListChangeEvent` | Visible List moves, splices and in-place sets from an opt-in subscription. |
| `MapIndex`, `MapIndexDefinition` | An index for a Map's `group()`, and what `defineIndex()` takes for one. |
| `MapChange`, `MapChangeEvent` | Visible Map sets and deletes, with previous values, from an opt-in subscription. |
| `CounterMapChange`, `CounterMapChangeEvent` | Visible `counterMap()` changes, with 0 for an absent key, from an opt-in subscription. |
| `Cursor` | A stable Text or List gap position: `{ anchor, bind }`. |
| `CleanOptions` | What [`server.clean()`](#cleaning) takes. |
| `DocumentSnapshotData`, `DocumentSnapshot`, `ListSnapshotData`, `ListMoveEntry`, `TextSnapshotData`, `MapSnapshotData`, `CounterMapSnapshotData`, `SavedIdRange` | Typed snapshot payloads, including List/Text tombstones. |
| `ClientCheckpoint`, `ServerCheckpoint`, `ServerHistoryEntry` | Complete client/server restore data, and one commit of the server's history in it. |

## Core contracts

### Collections and immutable values

| Collection | Reads | Mutations |
| --- | --- | --- |
| `Value<T>` | `.value` | `.value = next` or `.set(next)`; replace the whole JSON value. |
| `List<T>` | `.length`, `.get(index)`, `.values()`, `.toArray()`, iteration | `.insert(index, value)`, `.push(value)`, `.delete(index)`; `.set(index, value)` updates one element and `.move(from, to)` repositions it, both without changing its ID. |
| `Text` | `.length`, `.values()`, `.toString()`, iteration, `.attributesAt(index)`, `.toDelta(index?, count?)`, `.blockAt(index)`, `.blocks(index?, count?)` | `.insert(index, string)`, `.delete(index, count = 1)`, `.format(index, count, key, value)`, `.formatBlocks(index, count, key, value)`, `.moveBlocks(index, count, to)`; Unicode code points. |
| `MapCollection<T>` | `.size`, `.get(key)`, `.has(key)`, `.keys()`, `.values()`, `.entries()`, `.group(index, name)`, `.rankIn(index, name, key, before?)`, `.toObject()`, iteration of `[key, value]` | `.set(key, value)`, `.update(key, fields, { expect })`, `.delete(key)`, `.clear()`; each key holds one JSON value, and `update` changes some top-level fields of an object value. |
| `Counter` | `.value` | `.add(delta)`; a safe integer. |
| `CounterMap` | `.size`, `.get(key)`, `.has(key)`, `.keys()`, `.values()`, `.entries()`, `.toObject()`, iteration of `[key, count]` | `.add(key, delta)`, `.delete(key)`, `.clear()`; one safe integer per key, 0 when absent. |

#### Immutable payloads

- Values, List elements and Text embed values must be JSON-compatible, and must not change after you hand them over.
- Nested object or array edits are not intercepted. Replace a Value instead of editing its fields; use List `set()` to replace a whole element and keep its identity. Delete plus insert creates a new identity.
- The state container, operation and ID containers and library-owned wire arrays are frozen. User payloads are not deep-cloned or deep-frozen. `toArray()` copies the array, but its elements are shared and must stay unchanged.

#### JSON validation

- `value(initialValue)`, schema defaults, local Value set, List insert and push, and List `set()` validate JSON synchronously.
- An invalid value throws `TypeError` before the mutation changes state, pending work, sequences or ID allocation, and without calling `onBatch` or change listeners.
- Rejected: non-finite numbers, `undefined`, BigInt, functions, symbols, cycles, non-plain objects, sparse arrays and non-JSON property descriptors. Own accessors and `toJSON` functions are rejected, not run.
- Allowed: plain objects with `Object.prototype` or a null prototype, and shared branches.
- Accepted payloads keep their references and are not frozen. Validation visits each occurrence in the supplied payload, not the whole document, and is not cached.
- This checks JSON only, not your application's shape (see payload schemas below) and not deep immutability.
- Typed `receive()` and direct snapshot hydration trust their input: decode unknown wire data first.
- Finite signed zero is allowed with `Object.is` semantics, but ordinary JSON serialization does not keep its sign.
- Deep validation and decoding do not recurse; the runtime's JSON serializer still has its own depth limits.

#### Schemas

- Schema paths are fixed, nonempty strings from `defineDocument()`. There are no nested collections. A schema can gain [added collections](#added-collections), without any other migration; a [version](#schema-versions) turns away writers on another schema.
- `value(0)` infers `Value<number>`, not a literal zero.
- TypeScript types do not check incoming JSON at runtime; payload schemas do.

#### Schema versions

`defineDocument(definition, { version })` gives a schema a version, a positive safe integer; anything else throws `TypeError`. Raise it when older writers' edits are no longer safe to apply, for example when old code would write Map values without a field the new code needs.

- A client marks each batch with its schema's `version`; checkpoints keep it, so a batch keeps the version it was made under after a restore. Without a version, batches carry none and the wire is unchanged.
- `server.receive()` refuses a batch whose version differs from its schema's, including a batch with a version on a server without one and the reverse. It throws `SchemaVersionError`, a `TypeError` with `expected` and `received`, before the namespace check, with state, sequences, sessions and history unchanged.
- A retry of the batch the server processed last still returns its original result. `server.reject()` does not check the version, so trusted code can cancel such a batch.
- Readers are not checked: an older client can still receive commits, and is stopped at its first edit.
- Upgrade the server first: the older server refuses batches with a version as invalid. See [Deploying a new schema](recovery.md#deploying-a-new-schema).

#### Added collections

`defineDocument(definition, { added })` names the collections that data saved before may lack. A name that is not in the definition throws `TypeError`.

- `decodeClientCheckpoint` and `decodeServerCheckpoint` return a named collection that the snapshot lacks as in a new document. So do `createClient`, `createServer` and the sync adapter, which decode what they restore. Saved again, the data holds it.
- They throw `WireDecodeError` when the rest of that data names the collection: an operation in history, in a retry entry or in a pending batch, or a counter in `lastBunchSeqs`.
- `restoreSnapshot`, `handler.restore` and `host.restore` leave the document's collection as it is.
- `decodeSnapshot` refuses a snapshot that lacks any collection, named or not. So a client refuses what a server on the older schema sends.
- `added` is not sent or saved. See [Add a collection](recovery.md#add-a-collection).

#### The user

`defineDocument(definition, { user })` declares who writes, as a Standard Schema that validates synchronously. Anything else throws `TypeError`. As for payloads, it only checks: rules get the value you passed, not a copy and not the schema's output.

- `server.receive(batch, { user })` gives a new batch's user to `resolve`, the checks and the server's run of an action. One that the schema refuses throws `PayloadValidationError`, whose path is `["user"]`, before the version check, with state, sequences, sessions and history unchanged. So does a missing one, unless the schema accepts `undefined`.
- A retry returns its original result without looking at the user. `server.reject()` and `server.write()` take none; [`server.act()`](#server-actions) does.
- `createClient(schema, { user })` and `connectSync(schema, { user })` give it to the page's run of an action. A wrong one throws at once. Without one, `doc.act()` throws `PayloadValidationError` unless the schema accepts `undefined`; plain edits do not need it.
- Without a declared user, rules get `undefined`, and passing one throws `TypeError`.
- Batches, commits, checkpoints, the log and requests never hold it, and declaring it changes no format or protocol.

#### Payload schemas

`value(initialValue, schema)`, `list(schema)` and `map(schema)` take an optional [Standard Schema](https://standardschema.dev) v1 object: `schema["~standard"]` with `version: 1` and a `validate` function.

- Anything else throws `TypeError` when the schema is defined.
- The payload type is the schema's input type and must be JSON-compatible. `value()` validates its initial value.
- **Checked locally**, after JSON validation, by Value set, List insert, push and set, Map set and update (the merged value), Text `format()`, `formatBlocks()`, `insertEmbed()` and `setEmbed()`, and the undo manager's writes. These throw before changing state, pending work, sequences or ID allocation.
- **Checked by `server.receive()`** for each `value/set`, `list/insert`, `list/set`, `map/set`, `text/mark`, `text/block`, `text/embed` and `text/set` of the incoming batch: after the namespace check, before the resolver runs, and again on the resolver's output before it is applied.
- A `map/update` names only some fields, so the server checks the value it produces as it applies the batch. A failure rejects the batch instead of throwing; see [Map](#map).
- A server rejection throws with state, sequences, sessions and history unchanged. Trusted code can then cancel the batch with `server.reject(originalBatch)`, which checks no payloads.
- Not checked by decoders, client `receive()`, snapshots or checkpoints: their data comes from the server or from state that already passed.
- Failures throw `PayloadValidationError`, a `TypeError` with a frozen `path` (the collection path, plus the key for a Map) and the schema's frozen `issues`. Its message names the path and the first issue.
- `validate()` must answer synchronously; a returned promise throws `TypeError`.
- The value kept is always the one written. A schema's output, such as a trimmed or defaulted copy, is ignored.
- When client and server schemas differ, the server's decides.

#### Indices and counts

- List and Text insertion indices are `0..length`. List get, delete and set need `0..length-1`.
- Indices and Text counts must be safe integers, and a Text deletion must fit inside the visible text.
- A non-number index or count throws `TypeError`; invalid bounds throw `RangeError`. Neither records a batch or a change.
- Text `insert(index, "")` and `delete(index, 0)` check bounds, then do nothing, even while replay is blocked.
- `"😀"` has Text length 1: Text counts code points, not UTF-16 code units or grapheme clusters.

#### Stable IDs in List and Text

- Operations name stable IDs, not indices. The wire field `before` is the insertion anchor before the new element (`null` means the start).
- Deleted known IDs stay as tombstones and can still anchor pending insertions, until the server [cleans](#cleaning) the document.
- Text insertion allocates consecutive IDs; deletion compresses consecutive targets into ranges.
- Deleting a known tombstone is a no-op on the server. Unknown targets and colliding insertion IDs are errors.

#### Text marks

- `text({ marks })` takes one entry per mark key: nonempty keys, each `{ expand, payload? }`. `expand` is `"none"`, `"before"`, `"after"` or `"both"`; `payload` is a Standard Schema.
- `format(index, count, key, value)` follows the Text deletion bounds rules. A key the schema does not list throws. A value is JSON or `null`; a non-null value is checked by the key's payload schema locally and on the server, before and after its resolver. `count` 0 checks, then records nothing.
- It records `{ type: "text/mark", path, start, end, key, value }`. `start` and `end` are cursors: `start` binds `"left"` when `expand` includes before, otherwise `"right"`; `end` binds `"right"` when `expand` includes after, otherwise `"left"`.
- A mark covers every element, visible or deleted, between its two gaps, including elements inserted there later.
- Each element's value for a key is the value of the last applied mark that covers it; `null` means unmarked. On the server this is commit order. On a client, pending marks apply after authoritative ones.
- An unknown anchor is a [collection conflict](#collection-conflicts). A `start` that is not before `end` is invalid.
- `attributesAt()` returns a frozen object with one entry per mark that is set, keys sorted. `toDelta()` returns frozen `{ insert, attributes? }` runs; neighbors with equal marks merge.
- Snapshots save marks in application order, in a `marks` field that is absent when there are none. A mark that a later mark of its key covers completely is dropped; this never changes any element's marks.
- `toDelta(index, count)` returns the runs of `count` elements from `index`, as the whole text's runs cut to that range. Without `count` it reads to the end; without arguments, the whole Text. The range follows the Text deletion bounds rules.
- `attributesAt()` costs O(m log n) for m marks. `toDelta()` reads the whole Text, and a range costs O(count · m log n). After a mark, observers and change events compute every element's marks once, then compare only the elements inside the marks that changed.

#### Text paragraphs

- Paragraphs are separated by `"\n"` elements. `text({ blocks })` takes one entry per attribute key: nonempty keys, each `{ payload? }`.
- `formatBlocks(index, count, key, value)` follows the Text deletion bounds rules. With `count` 0 it sets the paragraph holding gap `index`; otherwise the paragraph holding `index` and each one that a `"\n"` among the first `count - 1` elements starts. Keys, values and payloads are checked like marks'. Paragraphs that already have the value record nothing; the rest form one batch.
- It records one `{ type: "text/block", path, id, key, value }` per paragraph, where `id` is the `"\n"` that starts it, or `null` for the first paragraph.
- Each paragraph's value for a key is the last applied one; `null` removes it. On the server this is commit order; on a client, pending operations apply after authoritative ones.
- Inserting a `"\n"` starts a paragraph without attributes. Deleting one removes its paragraph's attributes. An operation on a deleted `"\n"` has no effect; an unknown `id` is a [collection conflict](#collection-conflicts); an `id` that is not a `"\n"` is invalid.
- `blockAt()` and `blocks()` return frozen objects. A `blocks()` entry is `{ index, length, attributes }`: its first element and its length, not counting the `"\n"` on either side.
- `blocks(index, count)` returns the paragraphs `formatBlocks(index, count, …)` would set, whole: with `count` 0 the one holding gap `index`, otherwise the one holding `index` and each one a `"\n"` among the first `count - 1` elements starts. Without `count` it reads to the end. The range follows the Text deletion bounds rules.
- Snapshots save `blocks: [{ id, attributes }]` for paragraphs that have attributes, in document order, and leave the field out when none do.
- `moveBlocks(index, count, to)` takes paragraph numbers as `blocks()` gives them: `count` paragraphs from `index`, moved to right before paragraph `to`, or to the end with `to` equal to the number of paragraphs. Each is a safe integer in bounds, or it throws `RangeError`; a move next to the paragraphs themselves, or of none, records nothing. The rest form one batch: a `text/delete` of the paragraphs, with the `"\n"` that starts each, and a `text/insert` of a copy, plus the `text/embed`, `text/mark` and `text/block` operations that give the copy their embeds, marks and attributes.
- The first paragraph has no `"\n"`: moved away, the `"\n"` before the next paragraph goes with it, and a new one ends the copy; moved down, a new `"\n"` starts the copy. Each paragraph keeps its attributes.
- Each `text/insert` and `text/embed` of a copy carries `copyOf: [{ offset, start, count }]`: the elements `offset` to `offset + count - 1` of the insertion copy the `count` elements of `start`'s bunch from `start` on. `start` is `null` for a new `"\n"`, with `count` 1. Ranges are in increasing `offset`, do not overlap and stay within the insertion. `decodeClientBatch` checks each, with its path.
- The server takes `copyOf` out of the operations it commits, and keeps it with the commit as `copies: [{ path, id, copyOf }]`, `id` being the insertion's first element, in history, [log entries](#server-log) and [checkpoints](#server-checkpoints), for [`concurrent.followMoves()`](#concurrent-changes). Commits, snapshots and client checkpoints never hold it.

#### Text embeds

- `text({ embeds })` takes one entry per embed kind: nonempty keys, each `{ payload? }`. A Text without `embeds` holds none, and its `toDelta()` inserts are strings.
- `insertEmbed(index, key, value)` follows the Text insertion bounds rules. It records `{ type: "text/embed", path, before, id, key, value }`: one element, with an ID from the same allocation as `text/insert`. A key the schema does not list throws; the value is any JSON but `null`, checked by the kind's payload schema locally and on the server, before and after its resolver.
- `setEmbed(index, value)` follows the Text deletion bounds rules for one element and throws `TypeError` when it is not an embed. The value is checked like `insertEmbed`'s; a value equal to the current one records nothing. It records `{ type: "text/set", path, id, key, value }`, where `key` is the embed's kind.
- An embed's value is the last applied `text/set`, or its `text/embed` value: on the server in commit order, on a client with pending operations after authoritative ones. A `text/set` on a deleted embed has no effect; on an unknown ID, a character or an embed of another kind it is a [collection conflict](#collection-conflicts).
- In `toString()`, `values()`, iteration and change events an embed is `"\uFFFC"`. A typed `"\uFFFC"` is a character; `embedAt()` returns `undefined` for it. `embedAt()` returns a frozen `{ [key]: value }`.
- `toDelta()` and `toDelta(index, count)` return each embed as a run of its own, `{ insert: { [key]: value }, attributes? }`, with the marks that cover it.
- Snapshots save `embeds: [{ id, key, value }]` for visible embeds, in document order, and leave the field out when there are none. Each `id` must be a visible element whose character in `value` is `"\uFFFC"`; a decoder rejects a key the schema does not list.

#### List `set()`

`List.set(index, value): void` emits `{ type: "list/set", path, id, value }`, with exactly those fields.

- The target is the visible ID at call time.
- A present target gets the whole new payload; its ID, position, length and allocation counters stay the same. Concurrent updates follow server order.
- A known deleted target is a no-op: the value is not stored and the element does not come back.
- An unknown target is a collection conflict: the server fails the whole batch, while pending replay blocks at that batch.
- Other operations in a batch that contains a tombstone no-op still apply.
- Any writer may update another writer's element; insertion namespace checks do not authorize updates.

#### Map

`map<T>()` paths hold string keys, including `""` and `"__proto__"`, each with one immutable JSON value.

- `set(key, value)` emits `{ type: "map/set", path, key, value }` and `delete(key)` emits `{ type: "map/delete", path, key }`, with exactly those fields.
- Non-string keys throw `TypeError`. Values get the same JSON validation as List `set()`.
- Each key is last-writer-wins in server order: a later `set` recreates a deleted key, and a later `delete` removes it.
- Deleting an absent key is a legal no-op that is still recorded, because the server may hold a value this writer has not received. `delete()` returns whether the key was present here.
- `clear()` emits one `map/delete` per key visible here, in key order and in one batch (or the enclosing transaction). An empty Map records nothing, and keys that peers set meanwhile survive.
- `update(key, fields, options?)` emits `{ type: "map/update", path, key, fields, remove?, expect?, expectMissing? }`. Fields set to `undefined` go to `remove`; the `MapUpdateFields<T>` type allows `undefined` only for optional fields of `T`. `expect` fields set to `undefined` go to `expectMissing`. Empty optional arrays and objects are omitted. It returns `false` and records no update if the key is absent, `expect` fails or a payload validator replaces or deletes the value at that key. It throws `TypeError` if the value is not an object or the update names no field. The merged value keeps the old fields' order, then the new fields.
- A `map/update` may check a field and then remove it. Listing a field in both `fields` and `remove`, or in both `expect` and `expectMissing`, throws `TypeError` in `applyMapUpdate()` and when passing the operation directly to the runtime. The wire decoders report these contradictions as `WireDecodeError`.
- A `map/update` applies when the value is an object and every `expect` field is present and JSON-equal, and every `expectMissing` field absent. Otherwise it changes nothing on that replica. The server rejects a batch in which a `map/update` does not apply, or leaves a value its payload schema refuses: it commits no operations, after the resolver, for trusted `server.write()` too. A writer replaying pending work leaves out every batch with an update that does not apply.
- Undoing an update reverts the fields it changed that nobody has changed since, and skips a revert the payload schema would refuse.
- Map operations have no IDs, tombstones, namespace checks or bunch allocation. They never cause replay conflicts, and `lastBunchSeqs` has no entry for Map paths.
- Iteration (`keys()`, `values()`, `entries()`, `for...of`) is sorted by UTF-16 code unit.
- `group(index, name)` returns the frozen array of keys whose values `index.by` puts in the group `name`, empty if there are none. `order` sorts numbers ascending before strings by UTF-16 code unit, `compare` like `Array.prototype.sort()`; equal values, or an index with neither, sort by key. The array keeps its identity from one read to the next while the group stays the same.
- An index is built on its first read. A later read, on any version of the same document, calls `by` and `order` or `compare` only for values that changed since the last read, and for the ones they are compared with. After many changes at once it is built again.
- `group()` throws `TypeError` for an index that `defineIndex()` did not make, a name that is not a string, and a wrong result of `by` or `order`. An error thrown by the index's own functions reaches the caller of `group()` and never affects an edit or a commit.
- `rankIn(index, name, key, before?)` returns a rank that puts `key` in the group `name` right before the key `before`, or last if `before` is `null`, left out or not in the group. It writes nothing. `key` need not exist yet. If it is in the group and already there, or `before` is `key` itself, it returns the rank `key` has. It looks past values whose `order` is not a rank, and places `key` before all neighbors that share one. It throws `TypeError` for an index without `order`, or whose `order` is not a string.
- `rankBetween(low, high, key)` returns a rank after `low` and before `high`, each a rank or `null` for no limit. It depends only on its arguments. Different keys can produce the same four-character suffix and the same rank. Sort by rank, then by key as `group()` does. For two non-null bounds, `low >= high` throws `RangeError`. An invalid rank throws `TypeError`.
- A rank is a letter that gives the length of an integer, its digits in base 62, and a fraction that does not end in 0. This is the format of [`fractional-indexing`](https://github.com/rocicorp/fractional-indexing), whose keys are valid ranks. Compare ranks by UTF-16 code unit, as `<` and `order` do, not with `localeCompare()`.
- A Map snapshot is a frozen own-property object from key to value.

#### Counter and `counterMap()`

`counter(initialValue = 0)` paths hold one safe integer. A non-number `initialValue` throws `TypeError`, and any other non-safe-integer throws `RangeError`.

**Operations**

- `add(delta)` emits `{ type: "counter/add", path, delta }`.
- In `counterMap()`, `add(key, delta)` emits `{ type: "counterMap/add", path, key, delta }` and `delete(key)` emits `{ type: "counterMap/delete", path, key }`.
- Each has exactly those fields. On the wire, `delta` is a nonzero safe integer and keys are strings.

**Adding**

- `delta` must be a number (else `TypeError`) and a safe integer (else `RangeError`).
- `add()` also throws `RangeError` when this writer's total would leave the safe integer range.
- Both errors are thrown before any change or batch. Adding 0 checks the arguments, then records nothing.
- Applying an addition adds `delta` to the authoritative or replayed total. A total outside the safe integer range is a collection conflict: the server fails the whole batch, while pending replay blocks at that batch.

**Keys in `counterMap()`**

- An absent key counts as 0, and a total of 0 removes the key.
- `counterMap/delete` sets a key to 0; a later addition in server order counts from 0.
- `get(key)` returns the count or 0, `has(key)` whether it is nonzero, and `size` the number of nonzero keys.
- `delete(key)` records the reset even when the key is 0 here, and returns whether it was nonzero here.
- `clear()` emits one `counterMap/delete` per key counted here, in key order and in one batch, like Map `clear()`. Additions made concurrently survive it.
- Iteration is sorted by UTF-16 code unit.

**Other rules**

- Counter operations have no IDs, namespace checks, payload schemas or bunch allocation, and `lastBunchSeqs` has no entry for them.
- A `counter()` snapshot is the integer. A `counterMap()` snapshot is a frozen own-property object from key to a nonzero safe integer; decoders reject 0, fractions and out-of-range numbers.
- `observe()` on `counterMap()` reports `{ changes }` sorted by key, each `{ key, value, previous }` with 0 for an absent key, with the same delivery rules as Map.
- A resolver that changes `delta` transforms the batch, like any changed payload.

#### List `move()`

`List.move(from, to): void` requires `from` and `to` in `0..length-1`; `from === to` records nothing. It emits `{ type: "list/move", path, id, before, position }`, with exactly those fields:

- `id` is the element's permanent ID, its original insertion ID.
- `before` is the position anchor before it once it is taken out (`null` for the start).
- `position` is a new ID from the mover's namespace, allocated like an insertion ID and counted in `lastBunchSeqs`.

Applying a move:

- inserts `position` after `before` and keeps the element's previous position as a tombstone;
- keeps `id`, so `set`, `delete` and later moves name `id` wherever the element is;
- follows server order when several writers move one element.

Edge cases:

- Moving a known deleted element is a no-op that still records `position` as a tombstone, so later anchors on it resolve. The mover's acknowledgement reports it through `discard`.
- An unknown `id` or anchor, or an already known `position`, is a collection conflict, as for insertion.
- `set`, `delete` and `move` must name permanent IDs. Naming a moved element's current position ID is an unknown-ID conflict.
- Cursors and insertion anchors name positions, so a cursor bound to a moved element stays at its old gap.
- `assertClientBatchNamespace` checks `position` like an insertion ID.

#### Tables

`defineTables({ marks?, blocks?, embeds? })`, from `"@articollab/core/tables"`, takes what `text()` takes, for the text in cells. [Tables](tables.md) shows how to use it, and the [ProseMirror and Tiptap plugins](#prosemirror) show and edit these tables.

```ts
import { defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";

const tables = defineTables();
const Note = defineDocument({ body: text({ embeds: { table: {} } }), ...tables.collections });
```

- `tables.collections` holds `tables`, a Map with a rank for each row and column, and `tableCells`, a Text with the paragraphs of every cell. All tables of a document share them. Change them only through `open()`.
- `tables.open(state, id)` returns a table to change, in a transaction, an action or `server.write()`. `tables.read(state, id)` returns one that can only be read, also in a check. Both always show the current document. A table exists as soon as it has a row or a column.

| On a table | |
| --- | --- |
| `rows`, `columns` | The IDs, in order, as frozen arrays. |
| `headerRows`, `headerColumns` | The IDs of those that are headers. |
| `text(row, column)`, `toArray()` | The text of one cell, or of all of them row by row. `"\n"` separates paragraphs. An empty cell reads `""`, and so does one that is not there. |
| `addRow(id, { before?, header? })`, `addColumn(…)` | Adds one before another, or last. Throws if the ID is there already. |
| `moveRow(id, before)`, `moveColumn(id, before)` | Moves one before another; `null` makes it the last. Throws if `id` is not there. |
| `deleteRow(id)`, `deleteColumn(id)` | Deletes one, if it is there. |
| `setRowHeader(id, header)`, `setColumnHeader(id, header)` | Makes one a header, or an ordinary one again. Throws if `id` is not there. |
| `setText(row, column, value)` | Replaces the text of a cell. What stays the same at its start and end keeps its marks and embeds. When joining paragraphs, each line break that remains keeps the formatting of the paragraph it starts. Throws if the row or column is not there. |

- IDs of tables, rows and columns are nonempty strings without `"/"`, and the caller makes them. In an action, pass them as arguments: `run` executes twice.
- A cell is a row and a column, so nothing creates it: a row and a column added at the same time have their cell.
- The text of a deleted row or column stays in the document, and undo brings it back. Nothing removes it yet.
- Concurrent `setText()` calls on one cell in plain edits keep what both inserted. In an action, the last one the server runs replaces the text.
- Two writers who fill an empty cell at the same time each make a paragraph. In `tableCells`, an empty paragraph without a cell ID separates independently started groups of paragraphs. It never appears in the table.
- Joining such paragraphs, with `setText()` or in an editor, moves the text of the second one into the first, with `copyOf` as [`moveBlocks()`](#text-paragraphs) marks it. The server follows these moves in `tableCells` before its resolver runs, without a policy: a second join of the same text is taken back, and what others type in the text, or right before it, goes along in either order. A batch this changes is a [`transform`](#mutations-transactions-and-events) for its writer. When the history since its `baseSeq` is gone, by `maxHistory` or a [cleaning](#cleaning), the batch applies as sent: the text can then appear twice. `concurrent.followMoves("tableCells", …)` changes nothing more.
- Moving a row or column that another writer deleted first rejects the batch, as for a Map `update()`.
- If two writers each delete one of the last two columns, no column is left. A [check](server-wire.md#check-the-result) can refuse the second delete.
- An undo manager with `paths` needs both `tables` and `tableCells`. For what undo keeps in a cell, see [Undoing](#undoing).

### Mutations, transactions and events

#### Batches

- Outside a transaction, each actual mutation forms a batch. Value assignment and List `set()` record an operation even for the same value.
- A successful nonempty outer transaction forms one batch. An empty transaction forms no batch and no local change.
- Local order: **optimistic state → pending batch and local sequence → `onBatch(batch)` → local `change`**. The event is `{ origin: "local", batch }`.
- A synchronous `onBatch` can process the server result at once, so a later local listener may already see reconciled state. The event is not a snapshot of that state.

#### Transactions

- `transact()` is synchronous; it is not an async transaction.
- Nested calls join the outer batch, with no inner savepoint.
- An exception escaping the outer callback restores visible state and discards its operations without using a local batch sequence. List and Text bunch counters already allocated are not rolled back.
- Catching an inner exception inside the outer callback keeps the earlier mutations in the outer transaction.
- `receive()` and `checkpoint()` throw inside a transaction.

#### Callback failures

- `onBatch` and listeners are application callbacks, not rollback boundaries.
- If `onBatch` throws, the batch and sequence are already pending, and the local notification that would follow is not emitted.
- A local listener throw leaves the batch intact. A server listener throw happens after the commit, watermark and reconciliation are complete.
- Exceptions propagate and can stop the remaining notifications. The core does not disable the document or undo callback side effects. Transport examples choose their own stop-on-first-error policy.

#### Server `change` events

- Server events are `{ origin: "server", commit }`. They fire only when visible state or the replay-conflict descriptor changes, not just because an acknowledgement or watermark advanced.
- A [rebase](#rebase-after-a-history-gap) fires `{ origin: "rebase", serverSeq }` under the same condition.
- Value, List and Map payloads compare with `Object.is`. List also compares visible permanent element IDs and their order, Text visible stable IDs, their marks and paragraph attributes, and Map visible keys.
- List moves can require comparing the whole List. For a single remote move with no pending work or replay conflict, the moved element's index decides whether the order changed.
- An accepted own commit is silent when that comparison and the conflict are unchanged.
- Deep-equal JSON objects decoded into new references can still fire a change.
- A change listener is not a reliable signal of acknowledgement or of when to save a checkpoint.

#### `discard` events

`doc.on("discard", listener)` reports this writer's List `set()` and `move()` operations that reached the server after a peer deleted their element, so they changed nothing.

- When `receive()` applies an acknowledgement of this writer's batch whose commit contains such operations, each listener gets `{ commit, operations }` once: the commit and those `list/set` and `list/move` operations in commit order, frozen.
- Detection uses the commit as applied, so server transformations count. A peer's commit is never reported, and a rejected batch has nothing to report.
- Discard listeners run after any server `change` event for that commit and before observers, even when nothing visible changed.
- A throw propagates from `receive()` after the commit has been applied, skips later listeners and does not roll back.
- The event is not part of checkpoints. A restored writer reports discards for acknowledgements it receives after restore.

#### `transform` events

`doc.on("transform", listener)` reports this writer's batches whose acknowledged commit differs from what it sent: a resolver transformed them, the server followed a join in a [table cell](#tables), or `reject()`, `rejectPending()`, `rejectConflicting()` or a resolver returning `[]` left them without effect.

- When `receive()` applies an acknowledgement whose operations are not JSON-equal to the batch's, in order, each listener gets `{ batch, commit, dropped, added }` once, with the commit's [`reason`](#reasons) when it has one.
- Comparison is by JSON value, ignoring object key order, so a decoded copy of an unchanged batch is not reported. A peer's commit never is.
- `dropped` holds the batch's operations that no commit operation equals, in batch order. `added` holds the commit's operations that no batch operation equals, in commit order.
- Matching is a multiset: an operation sent twice and kept once is dropped once. An operation whose value the server changed appears in both arrays.
- A reordered but otherwise equal commit is reported with both arrays empty. An empty commit drops the whole batch.
- The event and both arrays are frozen. `batch` is the pending batch as sent or restored, and `commit` the object passed to `receive()`; neither is a copy.
- Transform listeners run after any server `change` event for that commit and before discard listeners and observers. A throw propagates from `receive()` after the commit has been applied, skips later transform and discard listeners and does not roll back.
- Discards and transforms are independent: one commit can trigger both, or only a discard when the commit is unchanged.
- The event is not part of checkpoints. A restored writer reports transforms for acknowledgements of restored pending batches.
- `reject()`, `rejectPending()` and `rejectConflicting()` also report each cancelled batch, so an application that cancels on purpose can ignore events during that call.

#### `track()` and `settled()`

`doc.track(callback)` runs `callback` like an outer `transact()`, with the same grouping, rollback and synchronous rule. It returns a frozen `{ value, batch, settled }`: the callback's result, the batch it recorded (`undefined` if none) and a promise of that batch's outcome (`undefined` when there is no batch). It throws inside a transaction, where no batch has formed yet.

`doc.settled(batch)` returns the outcome promise of a batch still pending in this document, matched by `clientId` and `seq`, including batches restored from a checkpoint. Each batch has one promise; a batch that is not pending throws.

- The promise resolves when `receive()` applies the batch's acknowledgement, even one delivered synchronously inside `onBatch`, or when a [rebase](#rebase-after-a-history-gap) drops the batch.
- It resolves to a frozen `{ status, batch, commit, dropped, added, discarded }`, with the commit's [`reason`](#reasons) when it has one:
  - `status` is `"rejected"` when the commit has no operations, `"transformed"` when its operations are not JSON-equal to the batch's, and `"accepted"` otherwise;
  - after a [rebase](#rebase-after-a-history-gap), a batch the server had already processed resolves with `status: "unknown"`, `commit` undefined and empty `dropped`, `added` and `discarded`: its commit is gone, so what the server did with it cannot be told;
  - `dropped` and `added` follow the `transform` event's rules and are empty when accepted;
  - `discarded` lists the commit's List sets and moves whose element was already deleted, as `discard` reports them, so an accepted outcome can carry some.
- It never rejects: a server rejection is a status.
- It resolves after the commit is applied and before any server `change`, `transform` or `discard` listener runs. A listener that throws still propagates its error from `receive()`. Promise callbacks run after `receive()` returns.
- A batch that is never acknowledged, for example because the document is discarded, leaves its promise pending. `restartFromSnapshot()` requires no pending work, so it leaves none.
- Outcomes are computed only for batches someone awaits or while transform listeners exist, and are not part of checkpoints.

#### Text `observe()`

`Text.observe(listener): () => void` subscribes to visible content changes.

- It starts at the current view without an initial event. Subscribing inside a transaction throws. Unsubscribing twice is harmless.
- The event is `{ beforeLength, afterLength, changes, formats?, blocks?, embeds? }`; each change is `{ index, deleteCount, insert: readonly string[] }`. All containers are owned and frozen.
- Once the Text has marks, `formats` lists `{ index, count, attributes }` runs: every run whose marks changed and every inserted run, with their complete marks, at post-event indices. Apply `changes` first, then `formats`. It is absent when empty.
- `embeds` lists `{ index, embed }` for every embed the event inserted or gave a new value, with its whole `{ [key]: value }` object; `index` is its position after the event. Apply `changes` first. An embed shows as `"\uFFFC"` in `changes`, and one that replaces another of the same kind at the same place is an `embeds` entry only. It is absent when empty.
- Once any paragraph has attributes, `blocks` lists `{ index, attributes }` for every paragraph whose attributes changed and every new paragraph, with their complete attributes; `index` is its first element after the event. It is absent when empty.
- Indices use pre-event element positions. Changes are disjoint and sorted in descending order, so you can apply them one after another.
- Each inserted string is one Text element, including separately inserted surrogate halves.
- There is no minimum-edit or stable-segmentation guarantee, and these offsets are not editor UTF-16 offsets.

Delivery rules, shared by every `observe()`:

- Observers run after existing callbacks, at successful outermost local commit or receive boundaries, with synchronous reentrant work coalesced.
- Each subscriber has its own baseline, so notifications are neither one per batch nor one per commit.
- Mutations made by an observer are delivered in later passes, not recursively.
- Only content and format changes notify, not ID, conflict or acknowledgement changes alone.
- Normal changes compare affected IDs. Conflicts and unproven targets may scan the whole Text. Without subscribers, no diff work runs and no observer state is kept.

See the [incremental example](transactions.md#update-a-text-view-incrementally).

#### List `observe()`

`List.observe(listener): () => void` follows the same subscription, delivery, baseline and failure rules as Text. Each change is one of:

- `{ type: "splice", index, deleteCount, insert: readonly T[] }`;
- `{ type: "set", index, value }`: the element stayed visible with the same ID but a different payload by `Object.is`. An in-place `set()` is reported this way, not as a removal and an insertion, and so is an acknowledgement that adopts a decoded copy of an own payload;
- `{ type: "move", from, to, value }`.

Apply changes in order; each index refers to the view after the changes before it.

- Moves come first. Each takes the element at `from` out and reinserts it so it ends at `to`. After them, elements present before and after the event are in their final relative order.
- The remaining changes are disjoint and sorted by descending index, with a set before a splice at the same index. Without moves, every index is therefore a pre-event index.
- A single visible move produces one move change. For an adjacent swap, either element can describe the result.
- Same-value writes, ID-only replacements and delete-and-reinsert edits that leave equal values in place are silent. Other delete-and-reinsert edits report two splices.
- Normal changes compare the affected IDs. A single move can use its old and new indices when the observer's baseline is the List just before it: a local `move()` alone in its batch, or a remote move that is the only operation on its List, with no pending work or replay conflict. Other moves, conflicts and transformed own acknowledgements can require comparing the whole List.

See the [incremental List example](transactions.md#update-a-list-view-incrementally).

#### Map `observe()`

`Map.observe(listener): () => void` follows the same subscription, delivery, baseline and failure rules.

- Each event's `changes` are sorted by key, one entry per changed key: `{ type: "set", key, value, previous }`, where `previous` is `undefined` for an added key, or `{ type: "delete", key, previous }`.
- Equality is `Object.is`. Same-value writes, deletes of absent keys and edits that cancel out are silent. An acknowledgement that adopts a decoded copy of an own payload is a set.

#### Observer failures

- A throw from `onBatch` or an existing listener defers Text, List and Map notifications until a later successful operation.
- An observer's baseline advances before its callback runs. A throw stops the remaining notifications and propagates, without rollback and without disabling the document. Observers not yet called keep their baselines.
- If an observer callback failed partway through applying changes, discard that mirror and subscribe again from the current state.
- Subscriptions are not part of checkpoints.

#### Cursors

`cursorAt(index, bind = "left"): Cursor` takes a safe integer gap index in `0..length` and returns a frozen `{ anchor, bind }` with its own copy of the anchor.

- With `"left"`, `anchor` is the element before the gap (`null` at index 0). With `"right"`, it is the element after the gap (`null` at `length`).
- `cursorIndex(cursor): number | undefined` resolves the current gap. An insertion into the gap lands after a left-bound cursor and before a right-bound one. A deleted anchor moves the cursor to the nearest surviving gap on its side.
- It returns `undefined` when this collection does not know the anchor ID: for example a peer's insertion not yet committed or received, a rejected or rolled-back insertion, or a cursor from another collection. `null` anchors always resolve.
- Tombstones keep anchors known across snapshots and restores.
- Both methods read the optimistic state, including inside a transaction, never notify and cost O(log n). Text cursor indices count elements.
- A non-number index throws `TypeError`; out-of-range indices and invalid binds throw `RangeError`; malformed cursor shapes throw `TypeError`.
- `decodeCursor` rejects missing or extra fields with a `WireDecodeError`.
- `Cursor` and `CursorRange` are object types of JSON fields, so a Value or Map can hold them.

#### Ranges

`text.rangeAt(index, count): CursorRange` takes safe integers with `index + count <= length` and returns a frozen `{ from, to }`, with `from = cursorAt(index, "right")` and `to = cursorAt(index + count, "left")`. A count of 0 gives an empty range at the gap.

- Text inserted at either edge stays outside, and text inserted between its first and last elements joins it. Deleting part of it shrinks it.
- `text.rangeIndex(range)` resolves both cursors. It returns `{ index, count }`, or `undefined` while either anchor is unknown here.
  - Once every element in the range is deleted, the ends meet or cross. It then returns `count: 0` at the lower of the two gaps. Text typed there later is outside.
  - Undo and `restoreSnapshot` bring deleted text back with new IDs, so it is not part of the range again.
  - A range that is not an object throws `TypeError`, as malformed cursors do.
- Both read the optimistic state and cost O(log n).
- `decodeCursorRange` rejects anything but exactly `from` and `to`, each a valid cursor, with a `WireDecodeError`.

See [Stable positions with cursors](collections.md#stable-positions-with-cursors).

### Actions

`defineActions(schema, definitions)` returns the definitions with their names, frozen. See the [guide](actions.md).

#### Defining

- Each definition is `{ args, run }`. `args` is a Standard Schema that validates synchronously. As for payloads, it only checks: `run` gets the arguments passed, never a transformed output.
- `run(state, args, { user, refuse })` edits `state`, synchronously, and returns nothing. A returned value, a promise included, throws `TypeError` and undoes the edits.
- `refuse(code, detail?)` needs a non-empty `code`, and a `detail` that is any JSON value. It throws to end the run, and the action is refused even if `run` catches that. Calling it after `run` returned throws and refuses nothing.
- An empty name, a missing `run` or an `args` that is not a Standard Schema throws `TypeError`.

#### `doc.act()`

- `doc.act(action, args)` copies and checks `args`, runs the action like an outer `transact()`, and returns a frozen `{ batch, settled }`. Arguments the schema refuses throw `PayloadValidationError`, and ones that are not JSON `TypeError`, before anything runs.
- The batch holds the page's operations and `action: { name, args }`.
- `batch` is `undefined` when the run refused or changed nothing. `settled` then resolves at once: to `{ status: "rejected", reason, … }`, whose `batch` and `commit` are `undefined` and whose lists are empty, or to `undefined`. No event fires.
- Otherwise `settled` resolves as [`track()`](#track-and-settled)'s does. `"accepted"` means the server's run made the same operations, element IDs included.
- An error thrown by `run` undoes its edits and propagates. `act()` throws inside a transaction.
- While its operations do not apply to the server's document, a pending action is hidden: none of its edits show, and there is no `replayConflict`. Plain edits that build on it conflict as usual.

#### On the server

- For a new batch that names one of the server's `actions`, and whose arguments its schema accepts, the server runs the action on the current state. What that run did replaces the batch's operations. `resolve` is not called. The [checks](#checks) run on the result, with `batch.action` set.
- New List elements, moves, embeds and Text characters get the IDs the writer gave the same content in the same collection. Others get IDs no writer can make. Beyond 1,000,000 pairs to compare in one collection, only what both runs insert first and last keeps its IDs.
- A run that calls `refuse()` commits no operations, with that [reason](#reasons). One that throws anything else commits none with `code: "action_failed"`, and `onActionError(error, batch)` gets the error; what `onActionError` throws is ignored. One that changes nothing commits none without a reason.
- A batch with an unknown name, or arguments the schema refuses, is a plain edit: its own operations go through `resolve` and the checks. `resolve` finds the name in `batch.action`. If the operations do not apply, the batch is rejected, where a plain edit's `receive()` would throw.
- Everything else holds as for plain edits: sessions, sequences, the [namespace check](#incoming-insertion-namespaces) of the sent operations, and [retries](#retries), which are compared by operations and get the first result without running the action again.
- Commits, server checkpoints and the log do not hold the action.
- Actions and plain edits use the same [sync protocol](#requests).

### Undo and redo

`createUndoManager(doc, { captureTimeout?, paths?, maxSteps? })` returns `{ undo(), redo(), canUndo, canRedo, stopCapturing(), startGroup(), ignore(callback), clear(), on("change", listener), destroy() }`.

#### Options

| Option | Default | Rule |
| --- | --- | --- |
| `paths` | all collections | Only these collections are recorded. An unknown path throws. Typed as the document's keys. |
| `captureTimeout` | 500 | Non-negative milliseconds. |
| `maxSteps` | 1000 | A positive integer or `Infinity`. Beyond it, recording drops the oldest undo step; redo steps work the same way. |

A non-number option throws `TypeError`, and an out-of-range one `RangeError`. A document has at most one manager: creating a second throws until the first is destroyed, and so does creating one inside a transaction.

#### Recording steps

- Each local batch that touches a recorded path becomes a step: the touched collections' states before and after it, and the elements or keys its operations named.
- Peers' commits, acknowledgements and untracked paths are not recorded.
- A batch joins the latest step when it comes less than `captureTimeout` after the previous recorded local batch, by `Date.now()`, unless `stopCapturing()`, `undo()` or `redo()` happened in between.
- `startGroup()` returns an end function. The next recorded batch starts a new step and every later one joins it, however much time passes, until the group ends; the batch after that starts a new step.
- Groups nest and end once every end function has been called; each counts once. `undo()`, `redo()`, `stopCapturing()`, `clear()` and `destroy()` end all open groups, after which their end functions do nothing.
- `ignore(callback)` runs a synchronous callback and returns its result. Batches committed meanwhile are not recorded and do not clear the redo steps. It throws inside a transaction, whose batch commits after the callback.
- Ignored batches are ordinary edits: they are sent, and later undos treat what they changed like a peer's change.
- A batch whose effects cancel out, such as inserting and deleting one element, is not a step.
- A new step clears the redo steps; a batch on untracked paths does not.
- An action from `doc.act()` is a step of its own, however soon other edits follow. In a group it joins the group's step.

#### Undoing

`undo()` reverts the latest step against the current optimistic state, writing only what nobody has changed since, compared as JSON:

| Collection | Reverted when | Written |
| --- | --- | --- |
| Value | it still equals the step's result | the value before the step |
| Map key | it still equals the step's result, absence included | the earlier value, or a delete |
| Counter or `counterMap()` key | the step's net addition is not 0, whatever others added since | an addition of the opposite amount; a reset is undone by adding back what it removed |
| List element inserted | it is still visible | `list/delete` |
| List element deleted | it is still deleted | `list/insert` of its earlier value with a new ID, right after its last position, so it returns to its place |
| List element set or moved | it still holds the step's value, or still sits at the step's position | `list/set` of the earlier value, or `list/move` back right after its earlier position |
| Text elements inserted | they are still visible | `text/delete` |
| Text elements deleted | they are still deleted | `text/insert` of the earlier text with new IDs, after the deleted run's last element, then `text/mark` to give it back its earlier marks; an embed comes back as a `text/embed` of its earlier value |
| Text moved by `moveBlocks()` | the step's copy is still visible | a move back: `text/delete` of the copy and of the text typed in it since, up to the next line break, and `text/insert` at the old place with `copyOf` naming each copied element, reverting changes to marks, paragraph attributes and embed values made in the same step while keeping later changes to them. A paragraph whose copy another writer moved or deleted since stays. Moved to or from the top, the text start's line break swaps back. Text the step typed goes with a `text/insert` of a copy of it that the batch deletes too, so the server sees nothing but the move; text the step deleted comes back |
| Text embed value | it still holds the step's value | `text/set` of the earlier value |
| Paragraph attributes | the paragraph still exists and still has the value the step left for that key | `text/block` of the earlier value; a joined paragraph that undo splits again gets its attributes back |
| Text marks | an element still has the value the step left for that key; text typed into the mark since follows its neighbor | `text/mark` over the step's own range with the most common earlier value, so the old mark stops expanding, then `text/mark` on exactly each run that needs another value |

- In [tables](#tables), undo keeps the line breaks around each group of paragraphs started independently. This keeps other writers' text in its cell. You can still undo a line break typed inside a group. An emptied cell reads as `""`.
- All writes of one undo form one transaction, so one batch, except in a [step with actions](#undoing-an-action) or when a pending counter edit needs a later correction.
- For each Counter or CounterMap key, the manager replaces each batch's local addition with the amount the server committed. A refusal contributes zero. A reset that removed 5 on the server restores 5, even if the page showed only 2.
- If you undo before the answer, the first batch reverses what you saw. If the server accepts that undo as sent but kept a different amount of the original edit, the manager sends the difference in a separate batch. For example, after +5 became +2 and the server accepted −5, it sends +3. If you already redid the edit and the server accepts the +5 redo, that cancels the −5 and leaves +2 without a correction. The server can refuse a correction. A refused or rewritten plain undo gets no automatic retry.
- Undo and redo split large Counter and CounterMap deltas into safe integer additions in the same batch. If the resulting total would be unsafe, they throw `RangeError`, roll back the transaction and keep the step.
- A reinserted element or text gets new IDs. The manager maps old IDs to new ones for the steps recorded before, so they keep following it; cursors and application references to the old IDs do not. A step recorded after names the old ID only when the element is there again, after the server dropped its deletion, and keeps it.
- A step with nothing left to revert, because others changed or deleted all of it or the server never applied it, is dropped, and `undo()` tries the next one. It returns whether it changed anything.
- `redo()` works the same way on undone steps: each undo records a redo step, and each redo an undo step. A moved paragraph that an undo found there again, so that it only deleted the copy, stays as it is on redo, with the text typed in the copy where the undo put it, and the first paragraph's attributes when the move went to the top.
- Both throw, keeping the steps, while pending replay is blocked or inside a transaction.

#### Undoing an action

- Once the server has answered an action, its step reverts what the server committed: a card the page showed as `#1` and the server made `#2` goes away as `#2`. An action the server refused leaves no step.
- An action undone before the answer is sent, and so is its undo. If the undo did not revert exactly what the server committed, the manager makes another batch that takes back what the undo did wrong and reverts the rest. It does so once the server has answered every action and undo of this writer and pending replay is not blocked. One `redo()` brings back what both undos took.
- Until then, a redo or a new edit can replace a Map entry or Value that such an undo wrote. Undoing that later goes back to what the undo wrote, not to what was there before the action.
- An undo that no longer fits blocks pending replay as any plain edit does. `rejectConflicting()` cancels it, and the manager then undoes the action again.
- If you undo before the server answers, `redo()` runs the action on the current document with the frozen arguments from the original batch until the manager finishes that undo. Changes to the caller's argument object have no effect. After the manager finishes the undo, or if you undo after the answer, redo writes back what the server committed.
- An action that shows nothing while it no longer fits stays on the undo stack. `undo()` skips it and takes the step before, and returns `false` if there is none, although `canUndo` is `true`.
- In a step with several actions or an action among other edits, each is undone in a batch of its own.
- Text a changed action moved comes back at its old place, but text typed in it since goes back with it only where the server's run moved the same paragraph.

#### Memory and lifetime

- Steps are not part of checkpoints: a restored writer starts with none.
- Steps keep references to earlier collection states, which share structure with later ones. `clear()` or `destroy()` releases them, and a step dropped beyond `maxSteps` releases its own. The map from replaced to reinserted IDs is kept until `clear()` or `destroy()`.
- `on("change", listener)` reports each change of the steps, for example to update buttons.
- After `destroy()` the manager stops recording and holds no steps. `undo()` and `redo()` throw, and a second `destroy()` does nothing.

### Restore a snapshot

`restoreSnapshot(doc, snapshot)` edits a `ClientDocument` so that its optimistic state reads as `snapshot`.

- `snapshot` is what `server.snapshot()` returned, as an object or after a JSON round trip. It is decoded against `doc`'s schema; a snapshot of another schema throws `WireDecodeError`. An object that is not a `ClientDocument` throws `TypeError`.
- The edits form one transaction, so one batch. Inside a transaction they join it. Where no state differs there are no operations and no batch.
- It is an ordinary local batch: it is sent, `resolve` checks it, `transform` and `settled` report it, and an undo manager records it as one step, so `undo()` reverts the restore. It throws where any edit throws, for example while pending replay is blocked.
- Only what differs is written, compared as JSON:

| Collection | Written |
| --- | --- |
| Value | `value/set` of the snapshot's value |
| Counter | an addition of the difference |
| `counterMap()` | an addition of the difference for each key in either, an absent key counting as 0 |
| Map | `map/delete` for each key the snapshot lacks, `map/set` for each key whose value differs |
| List | Elements are matched by ID. One that the snapshot holds but that was deleted here is matched to a remaining element with an equal value that the snapshot does not hold, if any; the rest are inserted again with the snapshot's value and new IDs. Unmatched elements are deleted, matched ones with another value are `list/set`, and the longest run of matched elements already in the snapshot's order stays in place while each other one is moved after the element before it in the snapshot. |
| Text | Elements are matched by ID, and matched elements are in the same order in both, because Text elements never move. Between two matched elements, the characters and embed kinds that read the same at both ends of the gap are kept; the rest of the gap is deleted, and the snapshot's elements are inserted with new IDs. Then `text/mark` runs set each mark that differs, `text/block` sets each paragraph attribute that differs, and `text/set` sets each embed value that differs. |

- Kept elements keep their IDs, so cursors and anchors on them stay valid. Deleted elements cannot be brought back: their content returns with new IDs.
- It loads the snapshot as a client, as joining from it would, and reads each List and Text once. Matching costs O(n log n) for a List and O(n) for a Text, plus O(n) for each List element it moves or inserts and O(n) for each mark key that differs. Each edit then costs what the same edit costs when a writer makes it.

### Ordered reconciliation and blocked pending

#### Delivery order

- A fresh client starts at `serverSeq = 0`, `seq = 1`. A hydrated or restored client expects the next commit after its saved watermark.
- Commits must be delivered **exactly once and in global sequence order**. An own commit must name the earliest pending batch.
- An invalid sequence, acknowledgement or authoritative operation throws before state advances.
- A valid receive applies the authoritative operations, acknowledges the source batch if it is this client's, then replays pending batches.
- An empty authoritative operation array confirms that batch without effect. An empty client batch is not a cancellation request.

#### Collection conflicts

An operation that is well formed but cannot apply to the current state is a collection conflict: an unknown List or Text anchor or target, a colliding insertion ID, or a Counter total outside the safe integer range.

- `server.receive()` throws `CollectionConflictError`, exported so servers can tell it from other failures, and leaves the server unchanged.
- On a client, the valid server commit still advances it when a pending List or Text operation hits such a conflict.
- `replayConflict` names the first failed `batch` and zero-based `operationIndex`; its `message` is diagnostic text.
- Visible state is the authoritative state plus the replayable prefix of pending batches: never a partly applied batch or a later suffix.
- All original pending work, local sequences and allocation counters stay intact.

#### Blocked clients

- A blocked client can read, subscribe, checkpoint and receive more commits.
- Actual mutations throw before state or ID allocation, and `transact()` throws before calling its callback.
- Later commits retry the pending prefix and may change or clear the conflict.
- Unexpected replay errors stay atomic errors, not conflicts.
- There is no automatic rebase, pending purge or ID remapping.
- Trusted code may acknowledge abandoned batches with `server.reject(originalBatch)` and deliver the commits normally. Keep the original payload: the cancellation can meet an already accepted result.
- Cancellation is not undo, and later edits that depend on cancelled insertions may stay blocked.

### Rebase after a history gap

`doc.rebase(snapshot, processedSeq)` starts a writer again from a newer snapshot when `commitsSince` returns `null` for its watermark. `processedSeq` is the writer's session `lastSeq` from `server.listClients()`. Read it in the same turn as the snapshot, with no batch from this writer processed between them.

- Pending batches with `seq <= processedSeq` are dropped: the snapshot holds their effect. Their `settled` promises resolve with `status: "unknown"`, before any `change` listener runs.
- Undo skips actions and counter contributions with unknown results. A snapshot alone cannot say whose votes it holds. Other known contributions in the same group stay undoable.
- The rest are replayed on top of the snapshot, as after any commit, and can set a replay conflict. If the server [cleaned](#cleaning) the document since, they first move off the IDs that are gone. Local sequences and ID allocation continue; the session is the same.
- Collections are compared in full. Observers get the visible difference, elements both states hold keep their identity, and `change` listeners get `{ origin: "rebase", serverSeq }` when anything visible or the replay conflict changed.
- It throws, changing nothing:
  - inside a transaction or while listeners are being notified;
  - for a snapshot of another schema, or one older than the writer's watermark;
  - when `processedSeq` is not a safe integer from the last acknowledged sequence to the last local sequence.
- It costs a full load of the snapshot, a replay of the remaining batches, and a comparison of every collection: about 100 ms for a 20,000-character Text with 50 pending batches.

### Server policy, rejection and retries

#### Processing order

- New batches are processed synchronously, in `receive()` and `reject()` call order. Each client's sequence starts at 1 and increases by one.
- Every successful new batch uses one global `serverSeq`, including rejections and transformations.
- A receipt is routing metadata for your transport; only its `commit` goes on the wire.

#### Resolvers

- An optional `resolve({ batch, user, snapshot, state, concurrent, explain })` sees every new client batch except the [actions](#actions) the server runs. It gets [who sent the batch](#the-user), owned frozen batch containers and the authoritative document before the batch, as a snapshot and as `state`, and the [commits its writer had not seen](#concurrent-changes) as `concurrent`.
- `state` reads like a client's `doc.state` and shares the server's immutable state, so building it costs O(number of paths), not O(document). Its collections throw `TypeError` on any edit. `snapshot` is built on first read.
- Return the original operations to accept, any valid operation array to transform, or `[]` to reject the effect.
- A `map/update` names only some fields. To check the value it leaves, `applyMapUpdate(value, operation)` computes it as the server does, or returns `undefined` if the update does not apply to `value`. A policy that checks `map/set` and lets every other operation through also lets `map/update` through unchecked.
- After the resolver, the server rejects the batch if a `map/update` in its result does not apply or leaves a value its payload schema refuses; see [Map](#map).
- It must be a pure synchronous decision. Returning a promise or a non-array, throwing, or producing invalid authoritative operations leaves state, sequences, retry entries and history unchanged.
- To transform a Text insertion while reusing its start ID, keep its code-point length. Insertions of another length, or created by the server, need application-supplied globally unique ID ranges that cannot collide with client pending work; the package has no server ID generator.

#### Checks

- `checks` is an object of named checks, `{ paths, test }`. `createServer()` throws `TypeError` for a check without a name, a `test` function or at least one path, and `Error` for an unknown path.
- They run in [`server.act()`](#server-actions), and in `server.receive()` for a new batch, after the resolver, or the server's run of an [action](#actions), and after its operations applied. A check runs only when one of those operations is at one of its `paths`. Checks run in the object's order, until one refuses.
- `test({ batch, user, before, after, changedKeys, reject })` gets the batch as its writer sent it, [who sent it](#the-user), and the document before the batch and as the batch would leave it, both read-only like a resolver's `state`. Building them costs O(number of paths), and they share the server's state, so what a check reads is what it costs.
- `changedKeys(path)` returns a new set of the keys whose values at a Map or `counterMap()` path differ between `before` and `after`, in the order of the operations that commit. It costs O(number of operations). A key set again to an object counts even if the object has the same fields; one changed and changed back to the same string, number, boolean or `null`, or added and removed, does not. Any other path throws `TypeError`.
- `reject(detail?)` refuses the whole batch and ends the check by throwing. The server commits no operations, as if the resolver had returned `[]`, with a [reason](#reasons). A check that catches what `reject()` throws still refuses. Calling it after `test` returned throws and refuses nothing.
- `test` must return nothing. A boolean does not compile, and any returned value, a promise included, throws `TypeError` from `receive()`, because it would otherwise let every batch through.
- A `test` that throws anything else makes `receive()` throw it and, like a throwing resolver, leaves state, sequences, retry entries and history unchanged.
- Checks do not run for `server.write()`, `reject()`, a retry, or the operations of a restored checkpoint or log. They do run for a handler's or host's `restore()`, which makes an ordinary batch: a refused restore changes nothing, and its `commit` has no operations.
- `openServer()` takes `checks` too, and `actions` and `onActionError`.

#### Testing the rules

`testRules(schema, options)` is in `"@articollab/core/testing"`, for tests only. See the [guide](server-wire.md#look-for-gaps-in-the-rules).

- It makes `runs` runs (300), each on a new server with `options.server`'s `actions`, `checks` and `resolve`. A run has `steps` steps (12), each an action or up to three plain edits in one transaction, by a random writer. In a third of them the writer is offline: it neither receives nor sends until its next step online, or the end of the run.
- `rules` run after the app's checks, in every `server.receive()` whose operations are about to commit, so a refused batch does not reach them. Each gets [what a check gets](#checks). It does not hold if it throws or calls `reject()`. Returning anything fails too.
- Before the first run, each rule runs on the document that `start(state)` writes, as both `before` and `after`, with the first user.
- `args` has examples for each action to run, by name. Keys, List elements and the fields of objects, in `args` too, are replaced by others at random: any string that is a key or a List element by another one, a field by the value of that field elsewhere, and numbers and booleans by others. What a schema refuses is not sent.
- `samples` adds values by path: an object for a Map or `counterMap()`, an array for a Value, List or Counter, and `{ text, marks, blocks, embeds }` for a Text, of which the last three have an array for each key. An embed needs one, here or in the start.
- `users` has a writer for each user, and two for a single one. It is needed when the document [declares a user](#the-user), and an error when it does not. Without it there are two writers.
- When a rule does not hold, or an action, a check or `resolve` throws on the server, it leaves out steps and edits for as long as the same one fails, and throws an `Error` with the rest. Its `cause` is what was thrown.
- Otherwise it returns `{ commits, actions, reasons }`, frozen: the batches that changed the document, how many of them each action with `args` made, and how often the server gave each [reason](#reasons), by code. It throws when nothing was committed.
- The same `seed` (1) makes the same edits in the same release. An action or a rule that uses random values or the time can still differ.
- An example or sample its schema refuses throws `PayloadValidationError`; an unknown path or action, no rule, or a missing user also throws before the first run.

#### Reasons

- A commit that differs from its batch can carry a frozen `reason`, `{ code, detail? }`. The writer gets it on the commit, in the `transform` event and in the `settled` outcome.
- When a check refuses a batch, `code` is the check's name and `detail` what it passed to `reject(detail)`.
- When an [action](#actions) refuses on the server, `code` and `detail` are what it passed to `refuse()`. When it throws, `code` is `"action_failed"`.
- A resolver calls `explain(code, detail?)`, with a non-empty `code`. The last call counts, and only if the batch is committed as the resolver returned it and that differs from the batch, by the `transform` event's comparison. A check that then refuses the batch gives its own reason.
- `detail` is any JSON value, copied. One that is not JSON throws `TypeError`, and `receive()` then changes nothing.
- There is no reason when nobody gave one: a resolver that did not call `explain()`, `server.reject()`, `rejectPending()`, `rejectConflicting()`, or a `map/update` that no longer applies.
- The reason is part of the commit: it is stored with it in history, checkpoints and the log, and **every writer that receives the commit can read it**. Do not put anything in it that only one user may see. An error thrown by a check or resolver is never sent.
- The sync handler includes the optional `reason` in both catch-up and pushed commits.

#### Concurrent changes

- A client sets `batch.baseSeq` to the last server commit it had applied when it made the batch. Pending batches keep it through checkpoints, `rebase()` and reconnects. `decodeClientBatch` requires a non-negative safe integer. Use `0` when the writer has applied no commits.
- `server.receive()` and `server.reject()` throw `RangeError` for a missing or invalid `baseSeq`, including one past the server's last commit, with state, sequences, sessions and history unchanged.
- `concurrent` holds the commits after `baseSeq` up to the one before the batch, without the batch writer's own: its `commits`, oldest first. The server's own writes count. It is `null` when that history was evicted (`maxHistory`). It is built on first read and, like `snapshot`, keeps showing what it showed for the batch.
- `keys(path)` is the set of Map or CounterMap keys those commits set, updated, deleted or added to. `inserted(path, id)` and `deleted(path, id)` say whether they inserted or deleted a List or Text element.
- `textInsideDeletions(path, operations)`, for a Text path, returns the element IDs that, once `operations` apply to the document before the batch, sit between two elements that a deletion they were concurrent with removed, both next to each other for the writer who deleted them: text the batch typed into what those commits deleted, and text those commits typed into what `operations` delete. Text typed right before or after deleted text is not inside it. Each deletion is judged as its writer saw the text: by the `baseSeq` of that commit's batch, which the server keeps with its history. For a retained commit without a `historyBaseSeqs` entry in a checkpoint, the server assumes its writer saw everything before it. Pass the writer's operations, before adding deletions of your own: those count as the batch's. It throws `TypeError` for a path that is not Text.
- `lostReplacements(path, operations)`, for a Text path, returns the text the batch typed in place of text a concurrent commit had already deleted, as runs `{ at, text, ranges }`: a run's first or last character sits, as the batch's writer saw the text, right after or before an element both the batch and a concurrent commit deleted. `at` is a Cursor right after the element the run was typed after, and `ranges` are its elements, ready for a `text/delete`. Typing elsewhere in the batch is not in it. It throws `TypeError` for a path that is not Text.
- `followMoves(path, operations)`, for a Text path, returns `operations` with concurrent paragraph moves from `moveBlocks()` followed, in either order. Edits of text a concurrent commit moved apply to its last copy: insertions go after the copy of what they were typed after, and deletions, marks, paragraph attributes and embed values follow. A mark follows when both its ends are in moved text, counting the writer's own earlier typing that the server placed in a copy and the text start or end next to moved text; otherwise it keeps to the old place. Typing at the text start that the server typed again after paragraphs moved to the top, to keep it with the first paragraph, counts as where its writer typed it. A mark end at the text start or end where concurrent moves put paragraphs stays next to the text its writer saw there, after or before those paragraphs. A mark whose ends would still come out of order is dropped. When `operations` move paragraphs, it appends the operations that type again in the copy what concurrent commits typed in them, after the copy of what its writer saw before it, with new IDs that no writer can make and their own `copyOf`, and that carry over their deletions, marks, paragraph attributes and embed values. A copy that starts with a `"\n"` goes at the end of the paragraph it follows. The move is taken back as a whole, its copy deleted and what it moved kept, when a concurrent commit moved or joined away one of its paragraphs first, when both move paragraphs to or from the top, when it moves paragraphs from the top and another paragraph now follows them where its writer saw the next one, or when the paragraphs it takes hold text its writer saw that it does not move. What the batch typed in the copy goes to the same place in what it moved. A batch that moves the same paragraphs more than once, or paragraphs to the top and others to or from it, has all its moves taken back when a concurrent commit changed the Text. Text the batch deletes along with a copy it deletes too, as undo does with the text a step typed, goes with the move. The batch may edit in the same transaction as `moveBlocks()`, before or after it: text it deletes in the paragraphs it moves, and line breaks it deletes to join them, its writer saw gone, so text typed concurrently after them goes into the copy. Pass the writer's operations; chain `textInsideDeletions` and `lostReplacements` after it. It throws `TypeError` for a path that is not Text.
- `mergeMapSets(path, operations)`, for a Map path, returns `operations` with each `map/set` at `path` compared with the value its writer saw: the value at `baseSeq`, then the writer's own later commits applied as its batches sent them. Operations apply in order, so a batch's earlier operations on a key count. Where the value its writer saw, the value it sets and the server's value, after the batch's earlier operations, are all JSON objects, the set becomes a `map/set` of the server's value with the top-level fields that differ from what the writer saw set to the batch's values, and the fields the writer saw that the set leaves out removed; the server's other fields keep their order and new fields follow. A set equal, by JSON equality, to the value its writer saw is left out, unless the server has that value too. Other sets are returned as they are: where the server has the value its writer saw, where any of the three is absent or not an object, and where the payload schema rejects the merged value. `map/update`, `map/delete` and operations at other paths are returned as they are. It throws `TypeError` for a path that is not a Map.
- `textInsideDeletions` and `lostReplacements` tell moves by `copyOf` and the commits' copies: what a move deleted and copied is not deleted text for them, and a copy is not typed text.
- `baseSeq` is the writer's own claim. Use `concurrent` to merge edits, not to grant permissions.

#### `reject()`

- For a new batch, `reject()` skips the resolver and does not apply the incoming operations, so even batches with invalid references can be rejected.
- It records the original batch and a commit with no operations.
- `receive()` and `reject()` share a reentrancy guard: a resolver cannot call either on the same server.
- Reading the snapshot, checkpoint or history inside a resolver shows the state before the batch. Side effects of your policy cannot be rolled back.

#### Retries

- Only the last processed batch per client is kept for retry.
- The same payload and sequence return the original commit with `replayed: true` through either entrypoint, without running policy or advancing state or history. An acceptance never turns into a rejection, or the other way round.
- A replay can happen while the original commit is still waiting to be saved. If your transport groups writes, wait for the shared save before reporting success for either request.
- Older retries, gaps and changed payloads throw. JSON object key order is ignored; array and operation order matter.

#### Writer sessions

- `server.openClient()` returns sequential canonical IDs (`client-1`, `client-2`, …) and reserves a session before its first batch. At capacity, or when IDs run out, it throws without changing anything.
- `receive()` and `reject()` require an open issued ID. Unknown or closed writers fail before copying operations, running policy or changing sequences.
- Constructing a client does not register a writer.
- `server.closeClient(id)` permanently removes the session and its latest retry result.
  - Closing an issued, already closed ID does nothing; malformed or never-issued IDs throw `TypeError`.
  - IDs are never reused within normal same-lineage restore.
  - Closing changes no authoritative state, sequence, history or tombstones, and cannot run from inside a resolver.
  - Disconnecting, going offline or reloading is not closing: keep the session for resume, and stop the writer and handle its pending work before closing it.
- `server.listClients()` returns the open sessions in opening order as frozen `{ clientId, lastSeq, lastServerSeq }` entries.
  - `lastSeq` is the sequence of the last batch the server processed from that writer, accepted or rejected (0 before the first). `lastServerSeq` is that batch's commit sequence (`null` before the first).
  - It reads the retry entries a checkpoint saves, so the results survive restore.
  - It copies no state or history, changes nothing and may be called from a resolver, where it shows the sessions before the current batch.
  - There are no timestamps; see [idle sessions](server-wire.md#close-idle-writer-sessions).

#### Server writes

- `server.write(edit)` allocates a writer ID, runs `edit(state)` in a transaction over the current authoritative state, and processes the resulting batch without the resolver. It uses no session slot and works even at `maxClients`.
- The writer ID and any commit are saved together in one [log entry](#server-log).
- It returns a frozen `{ value, commit }`, where `value` is what `edit` returned. If `edit` makes no change, `commit` is `undefined`. If it throws, the error propagates and nothing is committed.
- `edit` must be synchronous: a callback typed as returning a promise does not compile, and one that returns a promise at run time throws `TypeError` and commits nothing. Calling `write()`, `receive()` or `reject()` from inside `edit` or a resolver throws.
- Batch payloads are still validated against payload schemas.

#### Server actions

- `server.act(action, args, { user? })` runs an action from `defineActions()` on the current authoritative state and commits what it did as one batch. The action need not be in the server's `actions`.
- `args` are copied and checked by the action's schema. When the document declares a `user`, one is required, unless its schema accepts `undefined`. Invalid ones throw as for `doc.act()` and `server.receive()`.
- The [checks](#checks) then run, with that `user` and a `batch` whose `action` is `{ name, args }`. `resolve` is not called, nor is `onActionError`.
- It returns a frozen `{ commit, reason }`. When the action or a check refuses, nothing is committed: `commit` is `undefined` and `reason` is the [reason](#reasons). When the action changes nothing, both are `undefined`.
- An error thrown by the action or a check propagates, and nothing is committed. So does an action that is not synchronous.
- Otherwise it is like a [server write](#server-writes): a writer ID of its own, no session slot, one log entry of type `write`, also for a refusal, and an error when called from inside `edit`, an action, a check or a resolver. The action's name, arguments and user are not saved.

#### `maxClients`

- A non-negative safe integer. Omitted means unlimited; 0 allows no sessions.
- It bounds open sessions, not connections, historical IDs or payload bytes.
- Closing releases capacity; failed batches and history eviction do not.
- Removing a retry entry does not purge state, history, tombstones or payloads that callers still hold.
- Registration is not authentication, a writer lock or permission to delete.

#### Broadcasting

- Send new commits to every relevant client, including their source.
- Send a replay only to the source still waiting for it, after any earlier commits it missed. Never deliver a commit twice. A retry does not catch up peers.
- Sequences and allocation counters stay within safe integers. Running out blocks new work, while retained server retries stay available.

### Incoming insertion namespaces

#### Server check

- For a new batch, `server.receive()` checks canonical insertion namespaces on its owned frozen batch before running the resolver.
- A failure throws `TypeError` without advancing state, sequences, retry metadata or history; it is not an acknowledgement.
- The server checks against `batch.clientId`, which must name an open session, but does not authenticate the caller. Your application must verify which writer the caller is. See [Authenticate writers](sync.md#authenticate-writers) for how to bind a writer to an authenticated caller using the sync handler's hooks.
- `allowCustomClientNamespaces?: boolean` defaults to `false`; a non-boolean throws `TypeError` at construction.
  - Set it to `true` only when your application supplies its own namespace policy.
  - It skips namespace checks only, not session, sequence, retry-payload or state validation.
  - It is not saved in checkpoints: pass it again on restore.
  - Existing state, tombstones, history and saved results are not checked retroactively.

#### `assertClientBatchNamespace()`

`assertClientBatchNamespace(batch: ClientBatch, expectedClientId: string): void` checks a typed incoming batch before your code calls `server.receive()`, retries included.

- Unknown input must pass `decodeClientBatch()` first.
- The nonempty expected ID must come from your authenticated writer binding, not from the batch. `batch.clientId` must match it.
- For every List and Text insertion, embeds included, `id.bunchId` must be exactly `JSON.stringify([clientId, operation.path, bunchSeq])`, with `bunchSeq` a positive safe integer. Equivalent JSON with other whitespace or encoding is rejected.
- Bunch sequence is not batch sequence: insertions may extend an existing bunch. A Text insertion range shares its start ID's bunch. Anchors and deletion targets may belong to other writers.
- Success returns `undefined`. Failure throws `TypeError` naming the field; the exact message is not guaranteed.
- The helper does not copy, freeze or change its input, read server state, create a commit or use a sequence.
- It checks namespaces only: not wire structure, state-dependent ID validity, authentication, writer locking or permission to delete. You must still allow one writer per `clientId`.
- Decoders check wire structure but not namespaces. IDs your resolver creates are outside this check and must still be globally unique.

#### Cancelling an invalid batch

- To cancel a batch that fails the namespace check, verify its writer, then call `server.reject(originalBatch)` without the standalone check. `reject()` skips the server's namespace check.
- Both entrypoints recognize the last identical batch before checking namespaces and return its original result, including rejected or accepted custom-ID batches restored from a checkpoint.
- Changed payloads, old sequences and gaps still throw. Rejection is not undo.

### Snapshots, checkpoints and catch-up

#### Snapshots

`server.snapshot()` is `{ serverSeq, data }`, for a fresh client of the same schema. After a [cleaning](#cleaning) it also has `cleanedSeq`, the server sequence of the last one.

| Collection | Snapshot data |
| --- | --- |
| Value | the JSON payload |
| List | `{ idList, values }`, plus `moves` (`{ id, position }` entries) when visible elements have moved |
| Text | `{ idList, value }`, plus `marks`, `blocks` and `embeds` when present (see [Text marks](#text-marks), [Text paragraphs](#text-paragraphs) and [Text embeds](#text-embeds)) and the optional `surrogateBoundaries` below |
| Map | a JSON object from key to value |
| Counter, `counterMap()` | see [Counter](#counter-and-countermap) |

- ID ranges keep tombstones.
- Snapshot paths must match the schema, the watermark must be a non-negative safe integer, and List and Text visible counts must match their payloads.
- Your application must hand over from snapshot to later commits without a gap.

**Text snapshot boundaries:** `surrogateBoundaries?: readonly number[]` keeps adjacent surrogate halves that are separate Text elements apart.

- Offsets are UTF-16 positions in `value`, not the element indices of Text operations and notifications. Each offset separates a high surrogate just before it from a low surrogate at it.
- The array must be non-empty, dense and strictly increasing, with safe-integer offsets in `1..value.length - 1`. Empty arrays, explicit `undefined`, duplicates and invalid boundaries are rejected.
- Without the field, normal code-point segmentation applies; with it, marked pairs stay separate. The resulting element count must equal the present-ID count.
- Saved arrays are owned and frozen, and the field is omitted when not needed.
- Older runtimes reject snapshots that contain it; see [Text snapshot boundaries](recovery.md#text-snapshot-boundaries).

#### Client checkpoints

- `doc.checkpoint()` is `{ format, clientId, snapshot, lastLocalSeq, pendingBatches, lastBunchSeqs }`: authoritative state, the original pending work and allocation progress. It is not a separate optimistic snapshot.
- `createClient(schema, { clientId, checkpoint, onBatch })` validates the restore data, unless `decodeClientCheckpoint` returned it for this schema, and checks the matching identity. It rebuilds optimistic state and any conflict, and emits no changes or outgoing batches.
- `snapshot` and `checkpoint` options cannot be combined.

#### Server checkpoints

- `server.checkpoint()` is `{ format, snapshot, lastClientNumber, clients, history }`.
- Each `history` entry is `{ commit, baseSeq, copies?, mapBefore? }`: a commit, and what [`concurrent`](#concurrent-changes) needs to know about it. Other writers receive only the commit.
- `baseSeq` is the batch's, below the commit's `serverSeq`.
- `mapBefore` is there when the commit or its batch set, updated or deleted Map keys, for `mergeMapSets()`. It is a non-empty `[{ path, key, value?, sent? }]` that names every Map key the commit changes, each once: the key's value before the commit, without `value` when it was absent, and as `sent` the batch's own operations on the key, in order, where they differ from the commit's. The values are JSON; restore does not check them against the payload schema. Log entries do not hold them: restoring from a log finds them again.
- `copies` is there when `moveBlocks()`, `followMoves()` or a join in a table cell made the commit: a non-empty `[{ path, id, copyOf }]`, naming its own `text/insert` and `text/embed` operations at Text paths, each at most once.
- Each open client entry is `{ clientId, replay }`. `replay` is `null` until the first successful batch, then `{ batch, commit }`.
- `lastClientNumber` is a non-negative safe integer. Entries must be unique canonical issued IDs no greater than it. Closed sessions are absent.
- Restore keeps authoritative state, allocation progress, open sessions, retries and history. Callbacks, history capacity and `maxClients` are not saved.
- A `maxClients` below the restored number of open sessions fails, without dropping any.
- History commits must be a consecutive suffix ending at the snapshot watermark. Its sources may be closed but must be issued IDs, and each source's sequences are consecutive.
- For an open source, its latest retained commit must match its replay, and a `null` replay cannot have history.
- Retained metadata gives lower bounds on batch counts, not exact totals: closed writers may have no metadata.
- Restore does not reapply history operations.

#### Server log

`server.on("entry", listener)` reports each change as a frozen entry, synchronously, once the change is made:

| Entry | When |
| --- | --- |
| `{ type: "open", clientId }` | `openClient()` opens a session |
| `{ type: "close", clientId }` | `closeClient()` closes an open session |
| `{ type: "batch", batch, commit }` | `receive()` or `reject()` processes a new batch, accepted, transformed or rejected |
| `{ type: "write", clientId, commit }` | `write()` allocates a writer ID. `commit` is `null` when no batch was committed |
| `{ type: "clean", serverSeq, keep }` | `clean()` drops IDs. `keep` lists the element IDs named by its `keep` option |

A `batch` or `write` entry whose commit has copies also has `copies`, as in a [history entry](#server-checkpoints). Each entry also has the [`format`](#saved-data-formats) that saved it.

- Retrying or failing to process a client batch and closing a closed session record nothing.
- A listener throw propagates from that call after the change is made, skips later listeners and undoes nothing.
- `createServer(schema, { checkpoint, log })` applies `log` after the checkpoint, or after a new server without one, in order, as the server made them:
  - `open` must name the next client ID;
  - `close` must name an open session;
  - `batch` must name an open session, with the next batch sequence and the next server sequence. Its commit's operations are applied without the resolver, namespace or payload checks, like a checkpoint's state, and update the retry entry and history.
  - `write` must name the next client ID. If it has a commit, the commit must name that client ID, batch sequence 1 and the next server sequence. Its operations are applied and its commit is added to history, just as for `batch`, without opening a session.
  - `clean` must have the next server sequence and drop something.
- Once every entry is applied, the sessions still open must fit `maxClients`, as for a checkpoint.
- Every entry is decoded with `decodeServerLogEntry` first. An entry that does not follow from the state before it throws, as does a collection conflict; no server is created.
- The result equals the server that recorded the entries: its checkpoint, catch-up and retries.

#### History and catch-up

- `maxHistory` defaults to 1000, is a non-negative safe integer and counts commits, not bytes. 0 disables history.
- Accepted, rejected and transformed batches enter history; retries and failed processing do not.
- `commitsSince(watermark)` returns a frozen, complete ascending suffix, `[]` when current, or `null` when a gap cannot be filled. Invalid or future watermarks throw.
- Raising the capacity cannot bring back evicted commits, and evicting history does not remove last-batch retry entries.

#### Cleaning

`server.clean({ keep?, minRanges? })` drops the IDs of deleted List and Text elements from the document, and every commit from the history. What the document shows does not change.

- It takes the next server sequence, without a commit. `commitsSince()` then returns `null` for every earlier watermark, so each writer has to [rebase](#rebase-after-a-history-gap), even one that had every commit.
- These IDs stay:
  - those a cursor or range names, inside a value of the document, a mark, a paragraph attribute or an embed. A cursor is any object with a valid `anchor` and `bind`, at any depth.
  - those a cursor or range in `keep` names;
  - the original ID of each moved List element.
- The ends of marks among deleted elements move to the gap before the next element that stays. Marks that then cover nothing are dropped.
- It returns `false` and changes nothing when fewer than `minRanges` deleted ranges of `idList` would go. The default is 1.
- It throws from inside a resolver, check or action.
- Writer sessions and retry entries stay.

When a writer rebases onto a snapshot whose `cleanedSeq` is after its own watermark, its pending batches change before they are replayed:

- An insertion or move after an element that is gone goes right before the nearest element on its right that is still there, or to the end.
- Deleting, setting, moving or formatting a paragraph at an element that is gone is left out. So is a mark that covers nothing any more.
- Cursors inside values and action arguments move the same way: one bound to the left like an insertion, one bound to the right to the nearest element on its right.
- A batch can end up without operations. Send it anyway: sequences must stay consecutive.
- Undo steps from before the rebase cannot bring back elements that are gone, or move them.

Do not process a batch the writer made before it knew of the cleaning. Before `receive()`, check that `commitsSince(watermark)` is not `null` for the last server sequence the writer had applied when it sent the batch. `baseSeq` is not that number: pending batches keep theirs through a rebase. `createSyncHandler()` does this, and answers 409 with the code `"history_gap"`. Cancelling such a batch with `reject()` is safe.

#### Safe restore

- Keep one active writer per client ID and the same schema and document lineage, and retire old writers before restoring.
- Restore keeps sequence and ID progress, including rejected or rolled-back allocations.
- Do not fork checkpoints, resume stale work that misses already-sent batches, or replace pending work with a fresh snapshot.
- There is no migration, writer lock, automatic resend, history-gap recovery or core lineage check. Pending batches keep the [schema version](#schema-versions) they were made under.
- If you persist, save server checkpoints before delivering new commits, and client pending work before sending. Saving and transport are your application's job. After a failed save, do not keep using the advanced in-memory server.
- Nested payloads in snapshots and checkpoints follow the immutable-value rule. Point-in-time containers do not protect against mutating shared JSON.

#### Saved-data formats

- Client checkpoints, server checkpoints and server log entries name their format in a top-level `format` field. This build writes and reads only `SAVED_DATA_FORMAT`, 4. Before 1.0, a release that changes what they hold raises it and [does not read the data saved before](upgrading.md#compatibility-before-10).
- Their decoders check `format` before anything else. Another format throws `WireDecodeError` with `path: "/format"`, that `format`, and `code: "newer_format"` or `code: "older_format"`. `createClient`, `createServer` and `connectSync` decode what they restore, so they throw the same. Data without the field, as releases before format 4 could save, is `"older_format"`.
- Neither code means corrupt data. Keep it: the release that saved it can still open it.
- A `format` that is not a positive integer throws `WireDecodeError` without a `code`.
- A snapshot is `{ serverSeq, data, cleanedSeq? }`, without a `format`, also inside a checkpoint.

### Wire validation and error boundaries

- Pass parsed `unknown` through the matching `decode*(schema, input)` before typed runtime use. Decoders do not parse raw strings or encode messages; wire objects support `JSON.stringify()`.
- Decoders strictly reject missing or extra fields, invalid containers, sequences, IDs and ranges, non-JSON values, mismatched schema kinds and inconsistent snapshot or checkpoint metadata.
- They deeply copy and freeze JSON payloads and wire containers.
- JSON validation does not check your business type `T`. Application rules belong to you, often in server policy.
- Questions about current state, such as unknown anchors, duplicate insertion IDs or already-consumed sequences, are answered when the runtime applies data, not by decoders.
- Checkpoint decoders also validate restore metadata and rebuild collection state. Structurally valid pending work that conflicts with state is kept as a replay conflict, not silently removed.
- Runtime errors have readable messages, not a stable error-code hierarchy. `WireDecodeError` promises its `name`, JSON Pointer `path`, `code`, `format` and a readable `message`, not exact wording.
- A thrown callback does not prove that a mutation or receive failed atomically. Your transport must handle parsing, quotas, delivery order, ambiguous outcomes and recovery without assuming a throw means nothing happened.

## Sync adapter

Import from `"@articollab/sync"`. It uses Core's document and adapter interfaces and relies on `fetch`, `Request` and `Response`; the WebSocket transport also uses `WebSocket`, and the IndexedDB store `indexedDB` and `navigator.locks`. The file stores and the `node:http` adapter are in `"@articollab/sync/node"`, which uses Node.js modules, and the Postgres server store is in `"@articollab/sync/postgres"`, which accepts a caller-provided connection. See the [guide](sync.md).

| API | Purpose |
| --- | --- |
| `connectSync(schema, { transport, user?, checkpoint?, save?, store?, pollInterval?, retry?, push?, pushTimeout?, presence?, resume? })` | Creates or restores a `ClientDocument` that owns its `onBatch` and returns a `SyncClient`. Without `checkpoint`, or a checkpoint in `store`, it registers a session. |
| `openIndexedDbStore({ database, key, slots?, indexedDB?, locks? })`, `openFileStore(path, { locks?, fs? })` | Open a `CheckpointStore` after taking an exclusive lock; a lock held elsewhere throws `CheckpointLockedError`. The IndexedDB store is an `IndexedDbCheckpointStore` with the `slot` and `key` it took. |
| `client.doc`, `client.status`, `client.error`, `client.push` | The document, the current `SyncStatus`, the failure while `status` is `"failed"`, and the push channel's `SyncPushState`. |
| `client.readOnly` | Whether the server lets this writer only read; the same as `client.doc.readOnly`. The status is `"read-only"` while such a writer has unsent edits. |
| `client.sync()`, `client.rejectPending()` | Run a pass now, or confirm cancellation of the pending batches that exist when called. Both resolve `true` on success. |
| `client.flushLocal()` | Wait for the configured `store` or `save` to save local edits through this call. Returns a `Promise<void>`. |
| `client.rejectConflicting()` | Cancel, of the pending batches that exist when called, those that cannot apply, and submit the others. Resolves like `sync()`. |
| `client.restartFromSnapshot()`, `client.on("status" \| "push" \| "readOnly", listener)`, `client.close()` | Recover from a gap without pending work, observe status, push-channel or access changes, stop polling, retries and push and close the store and transport. |
| `createHttpTransport({ url, fetch?, headers? })` | A `SyncTransport` for the handler's routes under `url`. Every request URL includes `articollab-protocol=5`. |
| `SYNC_PROTOCOL` | The one wire version served by this release, `5`. Custom clients of the HTTP and WebSocket handlers must send it in the `articollab-protocol` query parameter or the `Articollab-Protocol` header. |
| `createWebSocketTransport({ url, WebSocket? })` | A `SyncTransport` over one socket to `url`, served by `handler.accept`. |
| `createSyncHandler(schema, server, { authorize?, registered?, saveCheckpoint?, persist?, allowRejections?, maxBodySize?, heartbeatInterval?, reauthorizeInterval?, maxEventStreams?, maxSockets?, presence? })` | A `SyncHandler`: a Fetch API handler for `clients`, `batches`, `commits`, `events` and, when enabled, `rejections` and `presence`. |
| `handler.accept(socket, request)` | Serves one WebSocket with the same server, queue and presence as the routes; returns a `SyncConnection`. |
| `handler.notify()` | Pushes commits applied without the handler to open event streams and subscribed sockets. |
| `handler.reauthorize()` | Asks `authorize` again about every open event stream and socket subscription; see [When permissions change](sync.md#when-permissions-change). |
| `handler.restore(snapshot, { user? })` | Restores the document to a snapshot as a new commit, saved and pushed; see [Versions and restore](sync.md#versions-and-restore). |
| `handler.close()` | Ends event streams and sockets, answers later requests with 503 and resolves once accepted writes are saved. |
| `createSyncHost(schema, { open, authorizeDocument?, authorize?, registered?, documentId?, idleTimeout?, clean?, maxDocuments?, onError?, forward?, … })` | A `SyncHost`: one handler for every document of a schema, each opened on first use and unloaded when idle; see [Sync host](#sync-host). It takes the handler's options except `saveCheckpoint` and `persist`. |
| `host.accept(socket, request)`, `host.use(id, work)`, `host.restore(id, snapshot, { user? })`, `host.reauthorize(id?)`, `host.holderOf(request)`, `host.documents`, `host.close()` | Serve a WebSocket for the document its URL names, run a server-side change, restore a document to a snapshot, ask again who may use one document or all, find the host that holds a request's document, list the open documents, unload them all. |
| `SyncRequestError` | A sync request answered with an unexpected status, with `status` and `retryable`. Its `code` is `"watermark_ahead"` when the server reports that the requested watermark is newer than its current sequence, `"schema_version"` when it refused a batch made under another [schema version](#schema-versions), `"protocol_version"` when it does not serve the client's sync protocol, `"history_gap"` when it no longer has every commit the writer missed, `"read_only"` when it refused an edit of a writer who may only read, and `undefined` otherwise. The sync client retries HTTP 408, 429 and 5xx, as well as network failures during a pass. |
| `openServer(schema, store, options?)`, `persistServer(server, store, options?)` | Restore a server from a `ServerStore` and keep the store up to date, or keep it up to date for a server you created; see [Server persistence](#server-persistence). |
| `openFileServerStore(directory, { locks? })`, `openPostgresServerStore({ client \| pool, document, table?, leaseTtl?, address? })` | Open a `ServerStore` in a directory, or in Postgres, after taking its lock or lease; one held elsewhere throws `CheckpointLockedError`. |
| `toNodeListener(handler)` | A `node:http` request listener for a Fetch API handler, such as a `SyncHandler` or `SyncHost`. It streams the response, waits while the connection is backed up, aborts the request's `signal` when the client disconnects and sends every `Set-Cookie` header. A response sent before the whole request arrives closes the connection. A handler that throws answers 500, or ends the connection once the response has started. |
| `forwardRequest(request, holder, maxBodySize?)`, `forwardUpgrade(incoming, socket, head, holder, { timeout? })` | Forward a request, or from `"@articollab/sync/node"` a WebSocket upgrade, to the host that holds its document; see [Several hosts](#several-hosts). |
| `toFetchRequest(incoming, { signal? })` | A `Request` for a `node:http` request, with every header. The URL's host comes from the `Host` header, which the client chooses, or is `localhost` when that header would change the path. The body streams in for methods other than GET and HEAD. Give a WebSocket upgrade request to `accept` this way. |

Types: `SyncClient`, `PresenceSyncClient`, `SyncStatus`, `SyncPushState`, `SyncTransport`, `SyncSubscription`, `ConnectSyncOptions`, `SyncRetryOptions`, `SyncPresence`, `SyncPresenceOptions`, `SyncHandlerPresenceOptions`, `HttpTransportOptions`, `WebSocketTransportOptions`, `WebSocketLike`, `SyncHandler`, `SyncHandlerOptions`, `SyncAction`, `SyncAuthorization`, `SyncErrorCode`, `SyncSocket`, `SyncConnection`, `SyncHost`, `SyncHostOptions`, `HostedDocument`, `CheckpointStore`, `IndexedDbCheckpointStore`, `IndexedDbStoreOptions`, `IdbFactoryLike`, `LockManagerLike`, `ServerStore`, `ServerPersistence`, `PersistedServer`, `PersistServerOptions`, `OpenServerOptions`; from `"@articollab/sync/node"` also `FileStoreOptions`, `FileStoreFileSystem`, `FileServerStoreOptions`, `FetchRequestOptions` and `ForwardUpgradeOptions`; from `"@articollab/sync/postgres"`, `PostgresClient` and `PostgresServerStoreOptions`.

### Client persistence

#### Saves

- Saves run one at a time. While the client is open, each save reads the checkpoint when it starts and is skipped if neither the last local sequence nor the watermark changed since the last save, so an older checkpoint never replaces a newer one.
- A save is queued after every local edit (one per microtask), at the start of each pass, before each submission and after commits are applied.
- `flushLocal()` queues a save immediately, including edits committed in the current turn, and waits behind earlier saves. It neither starts a sync pass nor waits for the network. Edits made later may need another call.
- Without a `store` or `save`, `flushLocal()` rejects and the client keeps running. It also rejects during a restart, after close or with the original error on failure. A local save error puts the client in `failed`.
- To switch documents, stop editing, await `flushLocal()` and then call `close()`. If the save fails, keep the document open so the user can export `client.doc.checkpoint()`.
- With a `store` or `save`, `close()` tries to save any local edits committed since the last write began. It captures the checkpoint before notifying listeners and starts the write immediately or after the active write finishes. It returns synchronously, does not report final save errors and does not retry a failed client.

#### Stores and ownership

- `store` replaces `checkpoint` and `save`; passing either with it throws `TypeError`.
- `connectSync` loads the store and decodes a saved value with `decodeClientCheckpoint`. An invalid value rejects the call instead of starting over.
- If a final save is waiting behind an active write, the client keeps the store open until the final save settles. Reopening the same key during this time can fail with `CheckpointLockedError`.
- If `connectSync()` fails, it calls `close()` on the supplied store and on the transport if it has `close()`. The original startup error is reported even if cleanup throws. Before retrying, reopen the store if you supplied one and replace any closed transport.
- Concurrent calls to `restartFromSnapshot()` share one restart. While it runs, the old client rejects document edits, `sync()`, `flushLocal()`, `rejectPending()` and `rejectConflicting()`. The new client registers without loading the store and takes over the store and transport after its first save. On failure, the old client keeps both resources and can try again.
- Calling `close()` during a restart cancels the handoff. A save already in progress can still finish. The restart rejects and no replacement starts syncing.
- `client.close()` ends polling, push and presence, and attempts to close the store and transport once. If a listener or synchronous cleanup throws, it finishes the other cleanup steps and then throws the first error.

#### `openIndexedDbStore`

- It takes the Web Lock `articollab:<database>:<key>` with `ifAvailable`, so a second tab fails at once with `CheckpointLockedError`.
- It keeps each checkpoint as a JSON string under `key` in the `checkpoints` object store.
- `slots` is an integer from 1 to 64, default 1. A non-number throws `TypeError`, another value `RangeError`.
- Slot 0 is `key` and slot n is `key#n`, each with its own lock. Do not give other stores keys of that form.
- The store opens the database, reads every slot in one transaction, and tries the locks with `ifAvailable` in this order: slots whose saved checkpoint has pending batches, then slots with any saved checkpoint, then empty or unparsable ones; lower slots first within each group.
- The reads only order the attempts; the lock decides. It throws `CheckpointLockedError` when every slot is held. The returned store's `slot` and `key` name the one it took.

#### `openFileStore`

- It locks `articollab:file:<absolute path>` within the process. Unless you pass `fs`, it creates the parent directory when needed and takes the [lock file](#lock-files) `<path>.lock`.
- It writes each checkpoint to a temporary file in the same directory, flushes it and renames it over the target.
- Unparsable contents are an error, not an empty store.

#### Lock files

Use the file stores on a local filesystem shared by processes on one host. Use a [Postgres pool](sync.md#persist-the-server) for automatic failover across hosts.

- The lock records a process ID, a host name for diagnostics, a random token, and the process scope when available. An adjacent `.guard` directory serializes lock creation, replacement, and removal.
- A store checks its token before starting each operation. Missing or replaced tokens cause later operations to fail with `CheckpointLockedError`.
- The store can replace a lock after it confirms that the owning process has exited within the same boot session and PID namespace. This requires kernel metadata available on Linux and macOS. Lock age has no effect. A live owner, reused PID, unknown process scope, or invalid lock keeps the store locked.
- Closing releases the lock after accepted operations finish. If the guard stays busy for 10 seconds, a server store's `close()` rejects with `CheckpointLockedError`. The client file store's `close()` returns synchronously and finishes cleanup in the background.

For manual recovery after a reboot, an interrupted update, or a lock with unverifiable ownership, first confirm that every process using those files has stopped. Remove an empty `.guard` with `rmdir` if present, then try reopening. If the lock still blocks the open, remove the lock file. Leave the checkpoint and log files in place. You can remove leftover `.lock-update` files.

#### Closing a store

- Closing rejects later operations, lets operations already started finish, then releases the lock.
- Reopening the same store in this realm waits for that instead of failing, so a closing store's last save never lands after a newer one.

### Server persistence

#### Stores

A `ServerStore` holds one server's latest checkpoint and the log entries after it, as JSON:

- `load()` returns `{ checkpoint, entries }` with the entries in append order, or `undefined` when empty.
- `append(entries)` resolves once the entries are stored after the earlier ones.
- `compact(checkpoint)` replaces the checkpoint with one that includes every appended entry and drops those entries, so that no load sees the new checkpoint with entries it includes.
- `close()` stops new operations and lets accepted operations finish. Await it before reopening the store. The file and Postgres stores resolve after releasing the lock. Repeated calls share the same result. A custom store may return `void` if it finishes synchronously.

#### Flushes

- `persistServer(server, store, { compactEvery?, compactBytes? })` records the server's entries from then on; `store` must already hold a checkpoint they follow. `compactEvery` is a positive integer, default 1000. `compactBytes` is a positive integer, default 16 MiB (16,777,216).
- `flush()` appends the entries recorded since the last flush, one flush at a time. It also compacts with `server.checkpoint()` once both of these hold:
  - none is waiting;
  - the store holds, after its checkpoint, `compactEvery` entries or `compactBytes` bytes of them as UTF-8 JSON, or the flush appended a [cleaning](#cleaning).
- After a failed append or compaction, every flush rejects with that error: the server has changes the store lacks, so open it again from the store.
- `close()` stops recording, finishes the last flush and waits for the store to close. It closes the store even if the flush fails. If both fail, it rejects with the flush error. Later flushes reject, and repeated closes share the same result.
- `openServer(schema, store, options)` loads the store and passes its checkpoint and entries to `createServer` with `options`. An empty store gets a new server's checkpoint first. Entries already past `compactEvery`, or `compactBytes`, are compacted at the first flush. If it rejects, it closes the store, so open the store again to retry.
- With `persist`, the sync handler calls `flush()` where it would call `saveCheckpoint`, and at the start of `notify()`. A rejected flush fails the handler as a failed save does.

#### `openFileServerStore`

- It keeps `checkpoint-<n>.json` and the entries after it, one JSON line each, in `log-<n>.jsonl`.
- Appends write their lines, then flush the file before resolving.
- A compaction writes `checkpoint-<n+1>.json` through a temporary file, flush and rename, then removes generation `n`. An interrupted compaction leaves generation `n` or `n+1` complete.
- A load uses the newest checkpoint, removes older and temporary files, and truncates a last line without a line break, which no append reported as stored. The first append without a load truncates it too.
- `append()` before any checkpoint rejects.
- It takes the lock `articollab:server-file:<absolute path>` within the process and the [lock file](#lock-files) `lock` in the directory.

#### `openPostgresServerStore`

- Pass exactly one of `client` or `pool`; both need only `query(text, values?)` returning `{ rows }`. Anything else throws `TypeError`, and so do `leaseTtl` and `address` without `pool`.
- It creates `<table>_checkpoints (document, checkpoint)` and `<table>_entries (document, position, entry)` when missing, with `json` values kept as written. `table` matches `[a-z_][a-z0-9_]*`, at most 48 characters, default `"articollab"`.
- `load()` reads the checkpoint and its ordered entries from one database snapshot.
- A second store of the same document in this process throws `CheckpointLockedError` at once, unless the first is closing: then it waits for that close.
- The store waits for queries in flight during shutdown. Configure [connection and query timeouts](sync.md#persist-the-server) on the supplied driver to handle a database that stops responding.

With `client`, one dedicated connection:

- An append is one insert. A compaction upserts the checkpoint and deletes the document's entries in one transaction.
- It takes a session advisory lock keyed by 64 bits of a SHA-256 of the table prefix and document, so a second store on any connection throws `CheckpointLockedError`. Await `close()` before reopening on another connection. If unlocking fails, close and discard the dedicated connection. The store leaves connection shutdown to its caller.

With `pool`, any connections:

- It also creates `<table>_leases (document, epoch, owner, expires_at)`. Opening takes the document's lease in one statement when it is free or expired, incrementing `epoch`; otherwise it throws `CheckpointLockedError`. Times come from the database's `now()`.
- `leaseTtl` is a positive integer of milliseconds, default 30000. The store renews the lease every third of it while open, and `close()` releases it.
- If releasing a pool lease fails, the store's `close()` rejects and renewal stops. The Sync Host reports that error through `onError` during unload. The same pool can reopen the document once the lease is free or expires.
- The store adds an `address` column if it is missing. Pass a nonempty `address` to record where other hosts can reach this store. Releasing the lease clears the address. A store that cannot take the lease reads the current holder's `address` and throws `CheckpointLockedError` with it as `holder`. `holder` is `undefined` when the holder recorded none, such as an older host, and for every other store and error.
- An append and a compaction are each one statement that first locks the lease row and checks that this store's `owner` and `epoch` still hold an unexpired lease. When they do not, nothing is written and it throws `CheckpointLockedError`, which fails the server's persistence.
- A failed renewal is not reported; the lease then expires, and the next write fails.
- Do not open one document with both `client` and `pool`.

### Sync host

`createSyncHost(schema, options)` serves many documents of one schema. Each document has its own server, handler, queue and presence, created with the handler options it was given.

#### Routing and authorization

- The document ID comes from `documentId(request)`; by default it is the URL path segment before the last one, percent-decoded, when it matches `^[A-Za-z0-9._~-]{1,200}$`. No ID answers 404 `{ error: "Unknown document" }`.
- `authorizeDocument(request, id)` runs before the document is opened or used; `false` answers 403. It is asked again with `authorize` about open connections, after `reauthorizeInterval` and by `host.reauthorize()`. Then the request goes to the document's handler, whose `authorize` receives `{ document, action, clientId? }` and whose `registered` receives `{ document, clientId }`.
- `open(id)` returning `undefined` answers 404. A rejected `open` answers 503 with `Retry-After: 1`, goes to `onError`, and the next request tries again. A rejection with a `CheckpointLockedError` that has a `holder` is handled as below, without `onError`.

#### Lifecycle

- A document is opening, open or closing. Requests that arrive while it opens wait for that one `open`. A request for a closing document waits for it to close, then opens it again.
- A document is busy while a request reaches its handler, an event stream or socket is open on it, or `use()` runs. After `idleTimeout` milliseconds idle (default 60000, `0` for at once) it is unloaded: `handler.close()`, then the document's `close()`. A failed close goes to `onError`.
- With `clean`, an idle document is [cleaned](#cleaning) between the two, with `minRanges: 1000`. `clean` is `true`, or a function from the document ID to the cursors and ranges to `keep`, which can return a promise. The document stays closing until that resolves. If it throws or rejects, the error goes to `onError` and the document closes without a cleaning. `host.close()` and a failed save clean nothing.
- At most `maxDocuments` documents (default 1000) are opening, open or closing at once. At the limit, opening another waits for a closing one to finish, or unloads the least recently used idle one and waits for that. When every one is opening or busy, the host answers 503 `{ error: "Too many open documents" }` with `Retry-After: 1`.
- When a save fails, the host reports an error with the original storage failure in its `cause` and unloads the document at once.
- `onError(error, id)` also receives the original error when the handler cannot open a writer, record its registration, or apply a batch, or when an unexpected error interrupts an HTTP request, a socket message or a group of writes. HTTP responses and socket replies use fixed error messages.
- Timers do not keep a Node.js process alive.

#### Sockets, changes and closing

- `accept(socket, request)` returns a connection at once. The host allows up to `maxSockets` socket admissions waiting for authorization or a document, up to 64 messages per socket and 4 MiB of received bytes across the waiting sockets. A disconnect drops queued messages; its admission counts until authorization or opening finishes. The host closes just the socket that exceeds a waiting limit with 1013. Messages are also subject to `maxBodySize`. An unknown or refused document closes the socket with 1008, a failed open with 1011, and a full host with 1013.
- `use(id, work)` holds the document open and runs `work(server)` in its write queue, then saves and pushes in the same turn, so an unload waits for both. It rejects for an unknown document, a full host, a closing host or a failed save.
- `restore(id, snapshot, { user? })` runs `handler.restore()`'s change through `use(id, …)`, and rejects as `use` does.
- `documents` lists the IDs of open documents, as a frozen array.
- `close()` unloads every document; later requests answer 503 and sockets close with 1001. Repeated calls share the same result.

#### Several hosts

If `open` throws a `CheckpointLockedError` with a `holder`, the host treats that address as the server for the document.

- **HTTP requests.**
  - With `forward(request, holder, maxBodySize)`, the host passes its configured body limit and answers with the callback's response. A rejection answers 502 `{ error }` with `Retry-After: 1`.
  - Without `forward`, the host answers 421 `{ error, holder }` with `Retry-After: 1`.
  - A request with an `Articollab-Forwarded` header answers 503 with `Retry-After: 1`, never forwarded again.
- **Sockets.** `accept` closes the socket with 1013 and the reason `Held by <holder>`, cut to 120 characters.
- **`holderOf(request)`.** It resolves the request's document as a request would, opening it when it can.
  - It returns `undefined` when the document is served here, unknown, refused by `authorizeDocument` or the host is full, so that `accept` answers those.
  - It returns `holder` when another host holds the document.
  - It returns `undefined` for a request with `Articollab-Forwarded`, or once the host is closing.
- **`forwardRequest(request, holder, maxBodySize?)`.** It answers 413 before forwarding a body over `maxBodySize` bytes (1 MiB when called without a limit). Otherwise it fetches the request's path and query from `holder` with the same method, body and `signal`. It sends the request's headers without connection headers and `Host`, adds `Articollab-Forwarded: 1`, and does not follow redirects. The response keeps its status and headers, without connection headers, `Content-Encoding` and `Content-Length`, and its body streams through. It rejects when the holder cannot be reached.
- **`forwardUpgrade(incoming, socket, head, holder, { timeout? })`.** From `"@articollab/sync/node"`, it opens a TCP connection to `holder`, or TLS for `https:` and `wss:`. It sends the upgrade request with every header as received, `Host` set to the holder's and `Articollab-Forwarded: 1` added, then the `head` bytes, and pipes both ways. When either side closes, so does the other. A holder that cannot be reached, closes before answering, or sends nothing within `timeout` (10 seconds by default) is answered with `502 Bad Gateway`. Once the holder answers, no time limit applies.

### Submission and recovery

#### Passes

- A pass saves the checkpoint if it changed and catches up. It then saves, submits the earliest pending batch and catches up until that batch is acknowledged.
- `SyncTransport.submit(batch, watermark?)` passes the client's watermark on to the server, and can return `{ commits, readOnly }` for it. If it resolves without a value, the client calls `commitsSince`. The client confirms a batch only after applying its commit or resuming from a checkpoint that covers it.
- When the server refuses the batch with the code `"history_gap"`, the client resumes as below and sends it again, as the rebase left it.
- Catch-up decodes every commit and checks that server sequences are consecutive before applying any.
- Overlapping calls share one pass. Work created after its final pending check starts another pass.
- On a `null` catch-up result, the client tries to resume unless `resume` is `false` or the transport lacks `resume(clientId)`:
  - It calls `transport.resume(clientId)` for `{ snapshot, lastSeq }`, decodes the snapshot, rebases onto it with `lastSeq`, saves, and goes on with the pass in the same session.
  - A snapshot older than the watermark fails the client with `watermark_ahead`. An invalid snapshot, or a `lastSeq` the rebase refuses, also fails it.
  - A retryable error retries the pass. Any other error from `resume`, such as 403 or 409, sets `"gap"`.
- Otherwise a `null` catch-up result sets `"gap"` and keeps pending work.
- A replay conflict sets `"blocked"` once the batches before the conflict are acknowledged. Submission waits for the conflict to clear, or for `rejectConflicting()` or `rejectPending()` to confirm cancellation.

#### Retries and failure

- Retry delays double from `initialDelay` (500 ms) to `maxDelay` (30 s), times a random factor between 0.5 and 1. A successful pass resets the delay.
- These set `"failed"` permanently: errors with `retryable: false`, invalid or out-of-order commits, an unacknowledged submission, a failing save and a throwing status listener.
- If a document listener or observer throws during catch-up, the commit stays applied and the client fails.

#### Cancellation and shutdown

- Each queued cancellation keeps its own cutoff from when it was called. Newer batches are not cancelled by it, though normal syncing may submit them.
- If a cancellation request fails with a retryable error, `rejectPending()` rejects with that error and the client resumes receiving commits. Its status is `"blocked"` if a replay conflict remains, or `"idle"` otherwise. A later cancellation catches up first to confirm any work the server already processed.
- `rejectConflicting()` runs a pass that cancels a conflicting batch instead of stopping at it, up to the last batch that existed when it was called. It catches up after each batch, so a later batch is cancelled only if it still conflicts then, and a batch the server refuses during the pass can make later ones conflict.
- A network error during `rejectConflicting()` resolves it `false`, like `sync()`, and the retries go on cancelling. The request is not saved with the checkpoint: a restored client that is blocked needs a new call.
- Work checks terminal state again after waiting in the queue. Closing interrupts sync and cancellation passes with `false`. A local flush interrupted by close rejects. Failure rejects queued work with the original `client.error`.
- New calls after `close()` reject, and no queued work can turn a closed or failed client back to syncing or idle.
- I/O already started may complete, but late results are ignored, and no new transport call, save or commit delivery starts after termination.
- Completed document changes and unconfirmed pending work remain. Calling `close()` after a failure does not replace the failure.
- `client.readOnly` reports server permissions. A failed or closed client can still have a writable document. Disable editing in your app when sync stops, because further edits will stay in memory.

### Push and polling

- With a transport that provides `subscribe`, the client opens a channel from its watermark after a pass ends `"idle"`, `"blocked"` or `"read-only"`.
- The HTTP transport uses `fetch`, so it sends configured headers and the handler authorizes the request as `catchUp`. The WebSocket transport subscribes on its socket.
- An idle, blocked or read-only client polls every `pollInterval` milliseconds (1,000 by default) while the channel is closed. Set it to `0` to disable polling, or use `push: false` for hosts without SSE.
- Pushed commits are decoded like catch-up. Sequences at or below the watermark are ignored, and a consecutive delivery is applied directly. A gap runs a pass.
- `pushTimeout` (45,000 ms by default) limits how long the push channel has to open. Once open, the same timeout runs from the last traffic, including heartbeats. Set it to `0` to disable both limits.
- On EOF, a retryable error or a push timeout, the client catches up and reconnects with backoff. Polling continues if enabled. Opening the channel resets the backoff.
- Invalid pushed data or `retryable: false` fails the client and keeps the first error.
- `"gap"`, `"failed"` and `"closed"` close the channel and ignore anything it reports afterwards.

### HTTP handler

#### Defaults

| Option | Default |
| --- | --- |
| `maxBodySize` | 1 MiB |
| `maxEventStreams` | 1,000 |
| `maxSockets` | 1,000 |
| `heartbeatInterval` | 15,000 ms |

#### Requests

- The handler checks JSON content types and uses `decodeClientBatch` for submissions and rejections.
- It opens sessions, receives batches and, with `allowRejections`, rejects them, one at a time. When the server changed, it calls `saveCheckpoint` before answering.
- `POST batches` returns 204 on success. With `?since=n`, the last server sequence the writer applied, the handler checks the watermark before writing. If the history no longer covers it, as after a [cleaning](#cleaning), it does not process the batch and answers 409 with `{ error, code: "history_gap" }`: the writer has to resume first. Without `since` it cannot tell. After a successful save it asks for `catchUp` access and can return 200 with `{ commits, readOnly }`. The commits start at `n + 1`, or are `null` for a history gap. A refused read leaves the successful write at 204. A refused write never returns commits.
- The handler can save several batches together:
  - Batches that arrive while an earlier write or save runs join one group.
  - The group applies each batch in arrival order and then, if any changed the server, saves once and pushes.
  - Each batch gets its own answer, such as 409 for one that could not be applied.
  - If the save fails, every HTTP request for a commit in that save gets 500, including retries in the same group. A retry of an earlier saved commit still gets 204 without `since`. A combined read cannot serve commits after a storage failure. Open WebSockets close with 1011 before sending replies for the failed save.
- A failed save makes it answer 503 to every later request; recreate the server from its last saved checkpoint.
- Catch-up and event streams read commits only between queued writes and their saves, so no commit is served or pushed before it is saved.
- Requests with malformed catch-up or subscription watermarks return 400. A valid watermark ahead of the server returns 409 with `{ error, code: "watermark_ahead" }` over HTTP and WebSocket. The client enters `"failed"` and keeps pending work. See [how to diagnose this](sync.md#status-and-failures).
- A batch made under another [schema version](#schema-versions) returns 409 with `{ error, code: "schema_version" }` over HTTP and WebSocket. The client enters `"failed"` and keeps pending work; see [Deploying a new schema](recovery.md#deploying-a-new-schema).
- Every HTTP request and WebSocket upgrade must name protocol `5`. For example, use `GET commits?since=0&articollab-protocol=5`. A missing or unsupported version returns 409 with `{ error, code: "protocol_version", protocol: { oldest: 5, newest: 5 } }` before routing. Each message on a mismatched socket gets the same refusal. Conflicting values or malformed versions return 400. A version must be a positive decimal integer with at most nine digits and no leading zeros.
- `authorize` receives the request and `{ action, clientId? }`. Returning `false` answers 403 except for the optional read on a successful batch POST described above. `true` allows it, and so does `{ user }`, which also says who sent the request. Return that for a document that [declares a user](#the-user): `createSyncHandler()` throws `TypeError` without `authorize`, and a request whose user the schema refuses, or an answer of `true` where the schema does not accept `undefined`, is answered with 500, whatever its action. The actions are `register`, `submit`, `reject`, `catchUp`, `presence` and `resume`. For `resume`, `clientId` names the session to resume.
- `{ readOnly: true }`, with `user` where the document declares one, lets the writer read only. A batch is answered with 403 and `{ error, code: "read_only" }`; the other actions are allowed, `reject` included, as it only cancels the writer's own unsent edits. Registration answers `readOnly: true`.
- `reauthorize()` asks `authorize` again, as `catchUp` with the request that opened it, about each open event stream and socket subscription, and so does a timer of each one every `reauthorizeInterval` milliseconds (default 300000, `0` for never). `false` closes a stream, or a socket with 1008. Otherwise the client is sent its access. If `authorize` throws, the connection stays open; `reauthorize()` then rejects with that error as its `cause`, after asking about the others. When answers arrive out of order, the one to the latest question counts.
- `POST resume` with `{ clientId }` answers, in the write queue, `{ snapshot, lastSeq }`: the current snapshot and the last batch sequence the server processed from that session. An unknown or closed session answers 409.
- `registered(request, { clientId })` runs for each new session after it is saved and before the registration is answered, outside the write queue. If it throws or rejects, the session is closed, the close is saved and the request is answered with 500 `{ error: "Client session could not be recorded" }`. See [Authenticate writers](sync.md#authenticate-writers).
- `notify()` pushes commits made outside the handler; call it after saving them.
- `restore(snapshot, { user? })` runs in the write queue. It opens a writer session on the server, makes the edits [`restoreSnapshot`](#restore-a-snapshot) finds against `server.snapshot()`, has the server receive them as one batch from `user` through `resolve`, and closes the session; under `maxClients`, it needs a free session. It saves with `persist` or `saveCheckpoint`, pushes the commit and resolves to `{ commit }`. Where nothing differs it saves nothing and resolves to `undefined`. A snapshot of another schema rejects with `WireDecodeError` before the server changes. It rejects after `close()`, and a failed save rejects it and fails the handler as for a writer's batch.
- `close()` ends event streams, closes sockets with 1001, drops presence states and answers later requests and socket messages with 503 or a 1001 close, including a request still waiting for `authorize` when it ran. It resolves once the writes and saves already queued have finished, and does not close `persist`; `notify()` does nothing afterwards. Repeated calls share the same result.
- Responses use `Cache-Control: no-store`, and error messages are fixed.

#### Event streams

- `events?since=n` answers a `text/event-stream`: the commits after `n` (or after a larger numeric `Last-Event-ID`) as one `commits` event, then each later group of saved commits. Each event's `id` is its last server sequence.
- Every stream starts with an `access` event carrying `{ readOnly }` and receives another after each successful access check. `GET commits?since=n` returns `{ commits, readOnly }` with `commits: null` for a gap.
- If history no longer covers the stream's position, it sends a `gap` event and ends.
- Streams get a `: ping` comment every `heartbeatInterval` milliseconds, end when the request is aborted or a save fails, and count against `maxEventStreams`.
- Admission and stream creation run together in the queue, so concurrent requests respect the limit; extra requests get 503.
- An already-aborted request starts no heartbeat and keeps no stream. Aborting or cancelling a stream releases its slot and timer.

#### Stream queue limit

- Each event stream has a 4 MiB queue, measured in encoded UTF-8 bytes.
- If a commit frame does not fit, including the first catch-up frame, the handler releases that stream's slot and ends its body after the frames already queued.
- A heartbeat that does not fit is skipped. If a gap frame does not fit, the stream ends and the next catch-up can report the gap.
- The sync client catches up from its last applied sequence before resuming push. Custom `EventSource` consumers should also call `GET /commits` before reconnecting after an unexpected end.
- This limit covers the handler's queue; HTTP and socket buffers are separate.

#### Client receive limit

The HTTP transport limits each SSE line and the combined non-comment lines of each event to 4 MiB of UTF-8 content, excluding line endings. When either limit is exceeded, the transport cancels the stream. The sync client catches up through `GET /commits` from its last applied sequence and reconnects with backoff.

### WebSocket

#### Server

`handler.accept(socket, request)` takes a `SyncSocket` and the upgrade `Request`.

- A `SyncSocket` has `send(text)`, `close(code?, reason?)` and, where the runtime reports it, `bufferedAmount`.
- `authorize` receives the upgrade request with each message's action.
- Pass each received message to the returned connection's `message(data)`, as text or UTF-8 bytes. Call its `close()` when the socket closes: that ends its subscription and removes the presence states it sent.

#### Messages

Messages are JSON objects. Each request has a non-negative integer `id`. Its reply is `{ id, status, body? }`, with the status and body the matching HTTP route would return, including `{ error }` bodies.

| Request | Route | Success |
| --- | --- | --- |
| `{ id, type: "register" }` | `POST clients` | 201, `{ clientId, snapshot }` |
| `{ id, type: "submit", batch, since? }` | `POST batches?since=n` for plain edits and actions | 204 |
| `{ id, type: "reject", batch }` | `POST rejections` | 204; 404 unless `allowRejections` |
| `{ id, type: "commits", since }` | `GET commits` | 200, `{ commits, readOnly }` with `commits: null` for a gap |
| `{ id, type: "presence", clientId, state }` | `POST presence` | 204; 404 unless `presence` |
| `{ id, type: "resume", clientId }` | `POST resume` | 200, `{ snapshot, lastSeq }` |
| `{ id, type: "subscribe", since }` | `GET events` | 200, then pushes |
| `{ id, type: "unsubscribe" }` | — | 204 |

- Other fields answer 400; other types answer 404.
- `submit` never returns commits. Its `since` only guards against a gap, as in the route.
- `maxSockets` limits open WebSockets per handler, including sockets without a subscription. Use `0` to refuse WebSockets and keep serving HTTP. A Sync Host applies this limit separately to each loaded document, and across sockets still waiting for a document. Set a message size limit at the WebSocket server too, such as `maxPayload` with `ws`, to bound data read before Articollab receives it.
- A socket has at most one subscription. The latest `subscribe` replaces it, and a `subscribe` replaced before it opened answers 204.
- A subscription counts against `maxEventStreams`. After the reply, its first push is `{ type: "access", readOnly }`. The handler sends it again after each successful access check.
- Pushes are `{ type: "commits", commits }`, `{ type: "presence", clientId, state }`, `{ type: "ping" }` every `heartbeatInterval` milliseconds, and `{ type: "gap" }` when history no longer covers it. A gap ends the subscription but not the socket.

#### Close codes

| Code | When |
| --- | --- |
| 1009 | A message is over `maxBodySize` bytes |
| 1007 | A message's bytes are not UTF-8 |
| 1008 | A message is not a JSON object with an `id` and a string `type`, or `authorize` refused the open subscription when asked again |
| 1013 | The handler has reached `maxSockets`, or `bufferedAmount` passes 4 MiB |
| 1011 | A checkpoint save failed; new sockets are then closed at once |

#### Client

- `createWebSocketTransport({ url, WebSocket? })` opens a socket on first use, with the global `WebSocket` unless you pass one. It adds `articollab-protocol=5` to the query and preserves the rest of the URL as written.
- `url` is a `string`, a `URL` or a function returning either, read before each connection. A fixed URL that is not valid throws `TypeError`.
- When the socket closes, waiting requests reject as retryable and the subscription ends. The next request opens a new socket. If a host refuses that one with `authorizeDocument`, closing it with 1008 `"Forbidden"` before any answer, they reject with `SyncRequestError` and status 403, which stops the client.
- A status other than the expected one throws `SyncRequestError`. An invalid message from the server fails the client.

### Presence

#### Server

`createSyncHandler(schema, server, { presence: { schema?, ttl? } })` enables `POST presence` with the JSON body `{ clientId, state }`, exactly those fields. `state` is a JSON value or `null`.

- The handler authorizes it as `presence` for `clientId`.
- It answers 400 for another shape, a non-JSON state or one the optional Standard Schema rejects; 409 when `clientId` is not an open session; and 204 otherwise.
- Without `presence`, the route and the socket `presence` message answer 404.
- States live only in the handler's memory, keyed by client ID. `null` removes one.
- A state not sent again within `ttl` milliseconds (30,000 by default; it must be positive) is removed by a sweep that runs every third of `ttl` while any state exists.
- A state sent over a WebSocket is also removed when that socket closes, unless a later message, from either transport, set it again.
- `server.closeClient()` removes the closed session's state at once, whichever transport sent it.
- Each change is pushed to every subscriber; on an event stream as `event: presence` with the data `{ clientId, state }`, `null` for a removal. Re-sending an identical state only extends its life.
- A new subscriber receives every current state after its commits.
- Presence frames share the stream's queue limit and end the stream like commit frames when it is full.

#### Client

`connectSync(schema, { presence: { schema?, republishInterval? } })` requires a transport with `publishPresence(clientId, state)`. Both built-in transports provide it and pass pushed `presence` events to `onPresence`.

- `presence.set(state)` validates JSON and the optional schema, throwing `TypeError` or `PayloadValidationError`.
- It sends the state, keeping only the newest while a request is in flight. It sends it again every `republishInterval` milliseconds (10,000 by default; keep it well below the handler's `ttl`) and whenever a push channel opens.
- `set(null)` sends `null` and stops the re-sends.
- Send failures are ignored and do not affect document sync.
- `state` is the last value set.
- `peers` is a `ReadonlyMap` from client ID to state for every other writer. It is rebuilt from scratch on each new push channel and emptied when the channel ends. Received states that are not JSON, or that the client's schema rejects, are skipped.
- `on("change", listener)` reports each new `peers` map.
- `close()`, or a failed client, sends `null` once, best-effort, and stops the re-sends. Later valid `set()` calls are ignored.

## React

Import from `"@articollab/react"`; it needs React 18 or later as a peer dependency. Every hook reads through `useSyncExternalStore`, so it also renders on the server.

| Hook | Returns | Re-renders when |
| --- | --- | --- |
| `useCollection(doc, path)` | The collection's visible state, typed from the schema: a Value's value, a List's values as a frozen array, a Text's string, a Map's or `counterMap()`'s frozen object, a Counter's total | That collection's visible state changes |
| `useDocument(doc, selector, isEqual?)` | `selector(doc.state)` | The document changes and the result is not `isEqual` to the previous one |
| `useTextDelta(doc, path)`, `useTextBlocks(doc, path)` | A Text's `toDelta()` runs or `blocks()` paragraphs | Its text, or its marks or paragraphs respectively, change |
| `useSyncStatus(sync)` | A frozen `{ status, push, error, readOnly }` | Any of the four changes |
| `usePeers(sync)` | `sync.presence.peers` | A presence push changes it |
| `useUndoState(history)` | A frozen `{ canUndo, canRedo }` | Either changes |

**Subscriptions and snapshots**

- `useCollection`, `useTextDelta` and `useTextBlocks` share one `observe()` subscription and one snapshot per collection among all mounted components. The subscription starts with the first component and stops when the last one unmounts.
- A snapshot is rebuilt only after a change and keeps its identity until then. A Value's snapshot is its value itself, and a Counter's its number.
- While nothing is subscribed, as during a render before effects run, a read compares a fresh snapshot with the previous one and keeps the previous one when equal: values by `Object.is`, arrays and objects entry by entry, delta runs and paragraphs by JSON value.

**Paths**

- `path` must be a key of the document's schema, or the hook throws `TypeError`. `useTextDelta` and `useTextBlocks` also throw `TypeError` for a path that is not a Text.
- A new `doc`, `sync` or `history`, such as the client `restartFromSnapshot()` returns, makes the hook subscribe to it instead.

**`useDocument`**

- `isEqual` defaults to `shallowEqual`, which is also exported: `Object.is` for values, and for two arrays or two plain objects, the same keys with `Object.is`-equal entries.
- An equal result keeps the previous one's identity.
- `selector` runs again after each document change, and whenever it is a new function, such as an inline one on each render.

**Undo steps**

- The hooks do not change how the undo manager groups steps. Buttons should call `history.stopCapturing()` around their change, so that quick presses stay separate steps.

## ProseMirror

Import from `"@articollab/prosemirror"`; it needs `prosemirror-model`, `prosemirror-state` and `prosemirror-view` as peer dependencies.

| API | Purpose |
| --- | --- |
| `textSync(doc, path, options?)` | A plugin that keeps the editor and the Text at `path` in step. Options: `mapping` (default `basicMapping`), `tables`, `history`, `canEdit`, `onError`, `onUnsentComposition`. |
| `textToDoc(text, schema, mapping?, { tables, document }?)` | The ProseMirror document showing a Text, in the mapping's standard shape. Pass what `defineTables()` returned and the document to show its tables too. |
| `withTableIds(nodes)` | Adds the attributes `tables` needs to the nodes `tableNodes()` from `prosemirror-tables` returns. |
| `basicMapping`, `TextMapping`, `MarkMapping`, `EmbedMapping`, `TaskListMapping` | The mapping for `prosemirror-schema-basic` with `prosemirror-schema-list`, and the types for your own. `basicMapping` maps no embeds and no task lists. |
| `undo(history)`, `redo(history)` | Commands for an undo manager. |
| `isComposing(view)` | Whether an input method composition is open. |
| `selectionCursors(state)`, `resolveSelection(state, cursors)` | The selection as `CursorSelection` cursors, and another writer's cursors as positions in this editor. |
| `remoteSelections(options?)`, `setRemoteSelections(view, selections)` | A plugin that draws other writers' selections, and the function that sets them. |
| `highlights(options?)`, `setHighlights(view, highlights)`, `highlightsAt(state)` | A plugin that marks ranges of the Text, the function that sets them, and the IDs of those at the selection; see [Highlights](#highlights). |
| `TextPath<S>`, `TextSyncOptions`, `CursorSelection`, `RemoteSelection`, `RemoteSelectionStatus`, `RemoteSelectionsOptions`, `Highlight`, `HighlightStatus`, `HighlightsOptions` | Types. |

**Mapping**

- Each top-level node stands for one or more Text lines, joined by `"\n"`. A line's paragraph attributes come from the nodes around its text, and its marks from the mapping's marks.
- The standard shape: lines with the same `quote` share one blockquote; consecutive `code` lines share one code block, and its text has no marks; a list item holds one paragraph, then its nested lists, and a line is nested at most one level deeper than the line before. Inside a list there are no headings; `code` wins over `list` and `heading`.
- A level outside `heading.levels` is read as the nearest one. Nesting deeper than `lists.maxIndent` is read as `maxIndent`.
- With `lists.task`, a task list stands for `list: "task"` lines, and an item whose `checked` attribute (or the one `task.checked` names) is `true` for `checked: true`. Its items hold a paragraph, then nested lists, like other items. Any kind of list nests in any kind of item, so both `lists.item` and the task item must take a paragraph followed by each of the three lists, or the mapping throws `TypeError`. `checked` shows only on a `"task"` line: on another, the editor shows no box and removes it once it writes that line. Without `lists.task`, `"task"` lines are paragraphs, and the mapping neither reads nor writes `checked`.
- A `lineBreak` node ends a line: the text after it is another line with the same paragraph attributes. The standard shape has no line break nodes.
- With `codeBlock.language`, a code block's language is the value of `code`, or `true` without one, and consecutive lines share a block only with the same value. Without it, any `code` value is a code block, and a write keeps the Text's value while the line stays code.
- `embeds` maps each Text embed key to a leaf node, which takes one element and one position. Its value is `value(node)`, by default the node's attributes without those that are `null`; the node's attributes are `attrs(value)`, by default the value. A node that is not a leaf, a block node the document node cannot hold, or the `lineBreak` node throws `TypeError` when the editor state is created.
- A block leaf node stands for a line that holds just its embed: at the top level, or in a blockquote for a `quote` line. Such a line ends a list, and the editor shows no other paragraph attributes or marks for it: once it writes that line, it removes them. A block embed in a line with more in it shows as `"\uFFFC"` in a paragraph.
- An embed of a kind the mapping lacks, on a `code` line, or with a value its node cannot take (such as an image without a required `src`), shows as the text `"\uFFFC"`. It stays in the Text while the text around it changes, and goes when that character is deleted. Once its line is no longer code, the editor shows its node.
- Nodes and marks the mapping does not name are left out. Text paragraph attributes and marks the mapping does not use are never written.
- A schema without a node or mark the mapping names throws `TypeError` when the editor state is created. `textSync` throws `TypeError` for a path that is not a Text.
- Creating the editor state also throws `TypeError` when the editor's document or selection is not an instance of the `prosemirror-model` or `prosemirror-state` this package loads: two copies of ProseMirror cannot share an editor.

**Tables**

With `tables`, a `table` embed of the Text shows as a table; see [Tables](prosemirror.md#tables).

- `textSync` throws `TypeError` if the document lacks the collections of `tables`, or the Text does not declare a `table` embed. Creating the editor state throws `TypeError` if the schema has no nodes with the `tableRole`s `table`, `row`, `cell` and `header_cell`, if they lack the attributes `tableId`, `rowId` and `columnId`, or if the mapping has a `table` embed of its own.
- A table always has its full grid: a cell for each row and column, and at least one. Cells that span others are split, with their content in the first, and missing cells are added. A cell counts as at most 1,000 columns wide.
- New tables, rows and columns get random IDs of 10 characters. A second table with the same ID in the editor is a copy, and gets IDs of its own.
- A row or a column keeps its ID as long as most of its cells do, and pasting over all its cells keeps it too. Reordering writes a new rank only for those that moved.
- A row is a header once all its cells are header cells, and so is a column. It stops being one when none of its cells is, apart from those that are also in a header of the other kind. The editor then shows each cell by its row and column.
- Of a cell's node, only its type is stored. Other attributes, such as `colwidth`, go back to their defaults.
- A cell shows the marks, paragraph attributes and embeds that both the mapping and `defineTables()` have, if the cell's node can hold them. The editor removes others, and tables in cells.
- `filterTransaction` refuses a change that joins cells of a stored table.
- Deleting a table deletes only its embed. Its rows, columns and text stay stored, so undo brings it back.
- A change writes the body, the rows and columns and the cells in one `doc.transact()`.

**Local changes**

- After each transaction that changes the document, the plugin first puts the changed top-level nodes into the standard shape, in an appended transaction that is not added to ProseMirror history.
- When the changed lines, compared by their runs of text, marks and embeds, are the old ones in another order (a rotation, found within eight unchanged lines of each edge of the change), the plugin first writes `moveBlocks()` in the same `doc.transact()`, and compares the rest with the lines as moved. The part the selection is in afterwards is the one moved, or else the shorter part. A change of paragraph attributes alone is no move.
- It then writes the change in one `doc.transact()`: the elements that differ as one delete and one insert, split into `insert` for text and `insertEmbed` for each embed; then `setEmbed` for each embed whose node changed in place; then the marks and paragraph attributes that differ.
- Elements compare as code points, or as an embed's key: an embed of another kind is deleted and inserted, while a new value of the same kind keeps the element. An insertion or deletion within a run of equal elements is placed at the caret.
- It compares only the top-level nodes that differ from the previous document, plus one on each side, and reads only that range of the Text. Each node's lines are cached.
- `filterTransaction` refuses a change to the document while `canEdit()` returns `false`, while `doc.replayConflict` is set or `doc.readOnly` is `true`, or after an error. Selection changes always apply.

**Changes from elsewhere**

- Each `observe()` event replaces the top-level nodes that hold its changed range, plus one on each side, with the Text's lines there, in one transaction that is not added to ProseMirror history. The selection stays on the same text, through cursors.
- An error while writing or showing a change calls `onError` once; then the plugin refuses local changes and stops showing others.

**Compositions**

- A composition starts at `compositionstart`, or at the first transaction ProseMirror marks as part of one. Until it ends, transactions change only the editor, and changes from elsewhere wait.
- It ends after `compositionend`, once ProseMirror has read the final text, or at the next key outside it. <kbd>Esc</kbd> during it cancels it.
- If nothing changed elsewhere, the editor's change is written as usual. Otherwise the replacement is written into the Text as it is now: elements deleted elsewhere stay deleted, and text inserted elsewhere stays. This requires the replacement to stay in the paragraphs the composition started in, without a line break or an embed, and the rest of their marks and attributes to be unchanged.
- A composition that is not written calls `onUnsentComposition` with its text, or `"(a deletion)"`. `history.stopCapturing()` runs before and after one that is.
- The editor then shows the Text again.

**Selections**

- `selectionCursors()` returns `undefined` while composing or without the plugin. A caret is one cursor bound left; a range binds its start right and its end left.
- With `tables`, a selection inside one cell also has `cell`, the string `"<table>/<row>/<column>"`: `from` and `to` are then cursors in `tableCells`. A selection of whole cells has `cells`, `{ from, to }` with two opposite corners in that form: `from` and `to` are then around the table. A schema for presence or comments must let both through.
- `resolveSelection()` returns `undefined` for a cell or corner that is not there. It returns `undefined` while composing, without the plugin, or while a cursor's anchor is unknown here. A selection whose text was deleted collapses instead of inverting.
- `remoteSelections()` places selections from their cursors when they are set and after each change from the Text, and maps them through local changes in between. At `compositionstart`, and for as long as a composition is open, it draws none: a caret next to the composed text makes Chrome keep the first candidate. They are drawn again when the editor shows the Text after the composition.

## Tiptap

Import from `"@articollab/tiptap"`; it needs `@tiptap/core` 3 as a peer dependency, with the ProseMirror packages above.

| API | Purpose |
| --- | --- |
| `ArticollabText` | A Tiptap extension named `articollabText`. Options: `document` and `path` (required), `history`, `mapping` (default `starterKitMapping`), `tables`, `canEdit`, `onError`, `onUnsentComposition`, `remoteSelections` (`RemoteSelectionsOptions` or `false`), `highlights` (`HighlightsOptions` or `false`). |
| `starterKitMapping` | The mapping for StarterKit: its marks, headings, code blocks with `language`, blockquotes, lists and `hardBreak`. It maps no embeds and no task lists. |
| `taskListMapping` | `{ list: "taskList", item: "taskItem" }`, for `lists.task` with TaskList and TaskItem from `@tiptap/extension-list`. TaskItem needs `nested: true`. |
| `basicMapping`, `textToDoc`, `isComposing`, `selectionCursors`, `resolveSelection`, `remoteSelections`, `setRemoteSelections`, `highlights`, `setHighlights`, `highlightsAt` | As in [ProseMirror](#prosemirror). |
| `ArticollabTextOptions`, `CollaborativeDocument`, `TextMapping`, `MarkMapping`, `EmbedMapping`, `TextPath`, `CursorSelection`, `RemoteSelection`, `RemoteSelectionStatus`, `RemoteSelectionsOptions`, `Highlight`, `HighlightStatus`, `HighlightsOptions` | Types. |

- `addProseMirrorPlugins` returns a new `textSync` plugin, then a `remoteSelections` plugin unless `remoteSelections` is `false`, then a `highlights` plugin unless `highlights` is `false`. It throws `TypeError` without a `document`, and as `textSync` does for a path that is not a Text.
- With `tables`, the extension adds the attributes `tableId`, `rowId` and `columnId` to the nodes of TableKit. They are not in the HTML.
- Creating an editor that also has an extension named `undoRedo` or `trailingNode` throws `TypeError`.
- Commands `undo()` and `redo()` run `undo(history)` and `redo(history)`. Without `history` they return `false`. When they change the Text, the command's own transaction is not dispatched (`preventDispatch`), so other commands chained with them are dropped.
- Keys: <kbd>Mod</kbd>+<kbd>Z</kbd> runs `undo`; <kbd>Shift</kbd>+<kbd>Mod</kbd>+<kbd>Z</kbd> and <kbd>Mod</kbd>+<kbd>Y</kbd> run `redo`.
- `starterKitMapping` stores a link's `href` only; building a link from the Text sets only `href`.

## CodeMirror

Import from `"@articollab/codemirror"`; it needs `@codemirror/state` and `@codemirror/view` 6 as peer dependencies.

| API | Purpose |
| --- | --- |
| `textSync(doc, path, options?)` | Extensions that keep the editor and the Text at `path` in step. Options: `history`, `canEdit`, `onError`, `onUnsentComposition`, `decorate`. |
| `textFormatting(state)` | The Text's `marks`, `lines` and `embeds` in UTF-16 offsets; empty without `textSync`. |
| `selectionIndices(state)` | The main selection as Text indices `{ start, end }`. |
| `undo(history)`, `redo(history)` | Commands for an undo manager. |
| `isComposing(view)` | Whether an input method composition is open. |
| `selectionCursors(state)`, `resolveSelection(state, cursors)` | The selection as `CursorSelection` cursors, and another writer's cursors as offsets in this editor. |
| `remoteSelections(options?)`, `setRemoteSelections(view, selections)` | Extensions that draw other writers' selections, and the function that sets them. |
| `highlights(options?)`, `setHighlights(view, highlights)`, `highlightsAt(state)` | Extensions that mark ranges of the Text, the function that sets them, and the IDs of those at the main selection; see [Highlights](#highlights). `setHighlights` throws `TypeError` without both `textSync` and `highlights`. |
| `TextPath<S>`, `TextSyncOptions`, `TextDecorations`, `TextFormatting`, `MarkRange`, `LineAttributes`, `EmbedAt`, `Attributes`, `Embed`, `CursorSelection`, `RemoteSelection`, `RemoteSelectionStatus`, `RemoteSelectionsOptions`, `Highlight`, `HighlightStatus`, `HighlightsOptions` | Types. |

**Local changes**

- After each editor update, each transaction that changes the document is written in one `doc.transact()`: each changed range, widened to whole elements, as a delete and an insert, in descending order. A range whose text is the same afterwards is left out.
- A transaction whose changed lines are the old ones in another order (a rotation, found within eight unchanged lines of each edge of the change) is written as one `moveBlocks()` instead. The part the selection is in afterwards is the one moved, or else the shorter part. The lines between the two places, the line after them and the line break before them then show the Text's formatting.
- Where a transaction replaced text that showed marks, embeds or line attributes, the editor shows the Text's formatting there again.
- A transaction filter refuses a change to the document while `canEdit()` returns `false`, while `doc.replayConflict` is set or `doc.readOnly` is `true`, after an error, or before the editor has been replaced with the Text. Selection changes always apply.
- `textSync` throws `TypeError` for a path that is not a Text. Adding one `textSync()` to two editors at once fails to start in the second; CodeMirror reports that through `EditorView.exceptionSink`.

**Changes from elsewhere**

- Each `observe()` event is shown in one transaction annotated `Transaction.remote` and left out of CodeMirror history; ranges whose text did not change are left out.
- An error while writing or showing a change calls `onError` once; then the extension refuses local changes and stops showing others.

**Formatting**

- `textFormatting` keeps runs with marks, lines with paragraph attributes, and embeds. Edits map them: text inserted at a run's edge is outside it until the Text's change event says otherwise, and an embed or a line whose `"\uFFFC"` or `"\n"` is deleted loses its entry.
- For each change, the marks of the inserted runs, each inserted embed and each paragraph after an inserted `"\n"` are read from the Text, along with what the event lists, so text a rebase put back keeps its formatting.
- The formatting of this writer's own edits is applied after the editor's update, before any later change from elsewhere.
- `decorate` builds decorations from it: `mark(attributes)` over each run, `line(attributes)` at each line's start, `embed(embed)` over the embed's character.

**Compositions**

- A composition starts at `compositionstart`, or at the first change while CodeMirror is composing. Until it ends, its transactions change only the editor, and changes from elsewhere wait.
- It ends a task after `compositionend`, so the browser's final text, which CodeMirror can read after that event, is part of it; or at the next key or composition. <kbd>Esc</kbd> during it cancels it.
- The confirmed replacement is written once into the Text as it is now; the changes that arrived meanwhile are shown before it. A composition that is not written calls `onUnsentComposition` with its text. `history.stopCapturing()` runs before and after one that is.

**Selections**

- `selectionCursors()` and `selectionIndices()` return `undefined` while composing or without `textSync`. A caret is one cursor bound left; a range binds its start right and its end left.
- `resolveSelection()` returns `undefined` while composing, without `textSync`, or while a cursor's anchor is unknown here. A selection whose text was deleted collapses instead of inverting.
- `remoteSelections()` places selections from their cursors when they are set and after each change, and maps them through edits in between. It draws none while a composition is open. `setRemoteSelections` throws `TypeError` without both extensions.

## Highlights

ProseMirror, Tiptap and CodeMirror use the same API to highlight Text ranges. See [Comments](comments.md).

- `setHighlights(view, highlights)` replaces every highlight with `{ id, range, class? }`. It returns `{ id, resolved }` for each one, where `resolved` is `false` while either end of its range is unknown here; such a range is drawn once its text arrives.
- A highlight is placed from its cursors when it is set and whenever the editor shows a change from the Text. In between, edits move it, and text inserted at either edge stays outside.
- Each one is drawn as one inline decoration (ProseMirror) or mark decoration (CodeMirror) with the class `articollab-highlight`, or the plugin's `class` option, then its own `class`, and the attribute `data-highlight-id`. A range with `count: 0` is not drawn.
- Nothing is drawn from `compositionstart` until the editor shows the Text after the composition ends.
- `highlightsAt(state)` returns the IDs of the drawn highlights at the selection, in the order they start, without duplicates. For a caret, those with `from <= caret < to`; for a range, those it overlaps. Without the plugin it returns `[]`.
- Changes from Text reposition the highlights. The cost grows with the number of highlights.

## Boundaries

- The server uses explicit writer sessions.
- Examples show how an application can be built. They are not exported or shipped as production adapters. In particular, browser `documentId` envelopes and headers are example-only lineage markers, not core wire fields or authentication.
- The [sync adapter](sync.md) provides HTTP and WebSocket transports with push, polling and retries, IndexedDB and file checkpoint stores, and file and Postgres server stores.
- `@articollab/prosemirror`, `@articollab/tiptap` and `@articollab/codemirror` bind a Text to ProseMirror, Tiptap and CodeMirror editors and draw other writers' selections. Other editors need their own binding.
- Not provided: snapshot fallback, schema migration, authentication, writer coordination, bulk List editing, or moving elements between Lists.
- Tabs that open one store key with `slots` are separate writers. They exchange edits only through the server, never share undo history or unsent edits, and do not see each other's edits while offline.
- Presence lives in one handler's memory, best-effort. It is not saved or shared between server instances.
- Not promised: same-ID server rollback or forks, power-loss durability, or cross-file transactions.
- These gaps are not a roadmap.

[Previous: Comments](comments.md) · [Next: Upgrading](upgrading.md)
