# FAQ

## Why do nested object edits not synchronize?

Assign a new JSON value, for example `task.value = { done: true }`. To let writers edit fields independently, put each field under its own [Map key](collections.md#map-keyed-values).

## Does a change event mean my edit was saved?

A local change event can fire before the server sees your edit. Use [`doc.track()`](server-wire.md#accept-transform-or-reject) and await `settled` to see what the server did. To keep unsent edits across a reload, [save client checkpoints](sync.md#persist-checkpoints).

## Can I resend a batch after a lost response?

[Catch up first](recovery.md#catch-up-before-resubmitting). The result may already be in history. An identical retry of the writer's latest processed batch returns the original result. Older or changed retries fail.

## What if history is too short?

The [sync adapter](sync.md#status-and-failures) normally resumes the same writer from a fresh snapshot and keeps its unsent edits. If it stops in `gap`, keep the checkpoint. With a custom transport, follow the [manual recovery steps](recovery.md#coming-back-after-a-long-time-offline).

## Does cancelling pending undo accepted work?

Accepted changes stay in the document. [Cancelling pending work](recovery.md#cancel-a-range-of-pending-work) only skips batches the server has yet to process.

## Does the namespace check authenticate a writer?

Authenticate the caller in your application and bind them to a writer session. The [namespace check](server-wire.md#incoming-insertion-namespaces) validates the ownership of insertion IDs within the batch.

[Previous: Performance](performance.md) · [Back to Overview](README.md)
