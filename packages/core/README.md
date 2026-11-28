# @articollab/core

Articollab is a TypeScript library for collaborative state. Clients show edits immediately. The server orders commits and decides their effect.

## Install

The scoped packages start with Articollab 0.12. Use Node.js 24 or later and an ESM project (`"type": "module"`).

```sh
pnpm add @articollab/core@beta
```

## Quick start

Save this example as `score.ts` and run `node score.ts`.

```ts
import { createClient, createServer, defineDocument, value } from "@articollab/core";

const Score = defineDocument({ points: value(0) });
const server = createServer(Score);
const doc = createClient(Score, {
  clientId: server.openClient(),
  onBatch(batch) {
    doc.receive(server.receive(batch).commit);
  },
});

doc.state.points.value = 1;
console.log(doc.state.points.value); // 1
```

The example opens a writer session, submits one edit and delivers the server commit back to the writer. It prints `1`.

## Documentation

Visit the [Articollab documentation](https://eastsun5566.github.io/articollab/) for collections, sync and recovery.

## License

MIT. Articollab uses [articulated](https://github.com/mweidner037/articulated) for stable List and Text identities.
