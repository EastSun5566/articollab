# Quick start

Edit a shared score with two clients and see when the server confirms the edit.

## Before you start

Use Node.js 24 or later. Set `"type": "module"` in your project's `package.json`.

## Install and run

Install the core package.

```sh
pnpm add @articollab/core
```

Save this example as `score.ts` and run `node score.ts`.

<!-- checked-quick-start:start -->
```ts
import {
  createClient, createServer, defineDocument, value,
  type ClientBatch, type DocumentOperation,
} from "@articollab/core";

const Score = defineDocument({ points: value(0) });
type Batch = ClientBatch<DocumentOperation<typeof Score.definition>>;
const outgoing: Batch[] = [];
const server = createServer(Score);
const doc = createClient(Score, {
  clientId: server.openClient(),
  onBatch: (batch) => { outgoing.push(batch); },
});
const peer = createClient(Score, { clientId: server.openClient(), onBatch() {} });

doc.transact(() => {
  doc.state.points.value = 2;
  doc.state.points.value = 3;
});
console.log("Optimistic:", doc.state.points.value);
console.log("Server before submission:", server.snapshot().data.points);

const batch = outgoing.shift();
if (batch === undefined) throw new Error("Expected one transaction batch");
const { commit } = server.receive(batch);
doc.receive(commit);
peer.receive(commit);

console.log("Server commit:", commit.serverSeq);
console.log("Confirmed:", doc.state.points.value);
console.log("Peer:", peer.state.points.value);
console.log("Pending:", doc.checkpoint().pendingBatches.length);
```
<!-- checked-quick-start:end -->

Expected output:

```text
Optimistic: 3
Server before submission: 0
Server commit: 1
Confirmed: 3
Peer: 3
Pending: 0
```

## Follow the data

`openClient()` gives each writer its own session. The two assignments update the local score and produce one batch. The server still shows `0`.

`server.receive(batch)` applies the batch and returns a receipt with the commit. Deliver the commit to both clients in server order. The peer now shows `3`, and the writer clears its pending batch.

This example sets a score. To add to a score that several writers share, use a [Counter](collections.md#counter-additions-that-all-count) so every addition counts.

## Start from a template

Copy the [Tiptap and React starter](https://github.com/EastSun5566/articollab/tree/main/templates/tiptap-react#readme) for a shared note editor with a Node.js server.

```sh
npx degit EastSun5566/articollab/templates/tiptap-react my-notes
cd my-notes
npm install
npm run dev
```

For changes that wait for someone else's approval, such as replacing text or moving a card, see the [review app](https://github.com/EastSun5566/articollab/tree/main/templates/review-react#readme). It builds on the starter.

[Previous: Overview](README.md) · [Next: Concepts](concepts.md)
