# Concepts

Your edits appear immediately. The server confirms which edits become part of the shared document.

## Why a server decides

Each client shows its own edits before the server responds. This is optimistic editing. The server puts batches in order and can change or reject them. Clients apply the same server commits to agree on the shared state.

## Four stages of an edit

| Stage | What happens | What it does not prove |
| --- | --- | --- |
| Local mutation | Visible state changes and a pending batch is created. | The server has not necessarily seen it. |
| Submission | The application sends the original batch. | Sending, or an HTTP success response, is not an acknowledgement. |
| Authoritative commit | The server accepts, transforms or rejects the effect and assigns `serverSeq`. | Clients may not have received it yet. |
| Acknowledgement | The source receives the commit in order and removes its earliest pending batch. | It does not imply a change event or durable storage. |

In the [quick start](quick-start.md), this assignment changes only the local view until the application submits its batch:

```ts
doc.state.points.value = 5;
// Visible: 5. The batch stays pending until its commit is received.
```

Keep the original batch while it is pending. Do not rewrite it when retrying or restoring.

## One order, two sequences

`seq` counts batches per client, starting at 1. `serverSeq` counts new authoritative commits across all clients, also starting at 1. A snapshot records the latest global sequence, called its watermark; initially it is 0.

```text
writer seq 1 → serverSeq 1
peer   seq 1 → serverSeq 2
writer seq 2 → serverSeq 3
```

A client must receive commits 1, 2, 3 in order, exactly once. Its own commit 3 cannot skip the peer's commit 2. An empty authoritative result still consumes a sequence and acknowledges a batch.

## Replay keeps unconfirmed edits visible

A client keeps the last confirmed server state and its pending batches. To show the current document, it starts with the server state and applies pending batches in order until one fails.

Suppose the authoritative score is 1 and you locally set it to 5:

| Received result | Authoritative score | Visible score |
| --- | --- | --- |
| No result yet | 1 | 5 |
| A peer sets the score to 2 | 2 | 5 |
| The server rejects your pending write | 2 | 2 |

Replay applies the recorded operations. A pending `set(5)` still sets the score to `5`, even when the server has a newer score. To add to the latest score, record `add(1)` with a [Counter](collections.md#counter-additions-that-all-count).

## Why List and Text use stable IDs

An index changes when another writer inserts or deletes before it. List/Text convert local indices to stable insertion anchors and deletion targets when you edit, so the operation still refers to the intended element during replay.

The document remembers positions of deleted elements as tombstones, so they can still anchor an insertion. If the server rejected an insertion, its ID may be unknown. A pending deletion targeting that ID can [block replay](recovery.md#blocked-pending).

When two writers change the same element or word at once, see [Concurrent edits](concurrency.md) for what each kind of edit produces.

## Core and application responsibilities

The core applies edits, checks their order and replays pending work. The [sync adapter](sync.md) can deliver edits and save checkpoints. Your app decides who can edit, what edits to accept and which writer session belongs to each caller.

[Previous: Quick start](quick-start.md) · [Next: Concurrent edits](concurrency.md)
