# @articollab/core

Define shared data and edit it locally while the server decides which changes to apply.

## Install

Use Node.js 24 or later. Set `"type": "module"` in your project's `package.json`.

```sh
pnpm add @articollab/core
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

The server confirms the edit and the example prints `1`.

## Documentation

See the [Articollab guides](https://eastsun5566.github.io/articollab/) for collections, sync and recovery.

## License

MIT. Articollab uses [articulated](https://github.com/mweidner037/articulated) for stable List and Text identities.
