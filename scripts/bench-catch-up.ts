import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { counter, createClient, createServer, defineDocument } from "@articollab/core";
import { connectSync, createHttpTransport, createSyncHandler } from "@articollab/sync";

const schema = defineDocument({ local: counter(), remote: counter() });

async function trial(edits: number, rttMs: number) {
  const server = createServer(schema);
  const offline = createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
  for (let i = 0; i < edits; i++) {
    offline.state.local.add(1);
    server.write(({ remote }) => { remote.add(1); });
  }
  const checkpoint = offline.checkpoint();
  assert.equal(checkpoint.pendingBatches.length, edits);

  const handler = createSyncHandler(schema, server);
  let posts = 0, gets = 0;
  const transport = createHttpTransport({
    url: "http://sync.test/",
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.method === "POST") posts++;
      else { assert.equal(request.method, "GET"); gets++; }
      if (rttMs) await delay(rttMs / 2);
      const response = await handler(request);
      if (rttMs) await delay(rttMs / 2);
      return response;
    },
  });

  // Restoring a checkpoint with pending edits starts sync during connectSync.
  try {
    const start = performance.now();
    const writer = await connectSync(schema, { checkpoint, transport, pollInterval: 0, push: false });
    try {
      const caughtUp = await writer.sync();
      const elapsedMs = performance.now() - start;
      assert(caughtUp);
      assert.equal(writer.doc.checkpoint().pendingBatches.length, 0);
      assert.equal(writer.doc.state.local.value, edits);
      assert.equal(writer.doc.state.remote.value, edits);
      assert.deepEqual(server.snapshot().data, { local: edits, remote: edits });
      return { elapsedMs, posts, gets };
    } finally {
      writer.close();
    }
  } finally {
    await handler.close();
  }
}

export async function catchUpBench(smoke: boolean) {
  const config = { editsPerSide: smoke ? 3 : 100, rttMs: [0, smoke ? 2 : 100], samples: 3 };
  const results = [];
  await trial(config.editsPerSide, 0);
  for (const rttMs of config.rttMs) {
    const samples = [];
    for (let i = 0; i < config.samples; i++) samples.push(await trial(config.editsPerSide, rttMs));
    const median = samples.toSorted((a, b) => a.elapsedMs - b.elapsedMs)[Math.floor(samples.length / 2)]!;
    results.push({ rttMs, medianMs: median.elapsedMs, posts: median.posts, gets: median.gets, samples });
  }
  return { config, results };
}
