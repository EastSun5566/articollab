import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";

import { counter, createClient, createServer, decodeServerCheckpoint, defineDocument } from "@articollab/core";
import { createHttpTransport, createSyncHandler } from "@articollab/sync";

const schema = defineDocument({ edits: counter() });

async function write(edits: number, writers: number, saveDelayMs: number) {
  // One outstanding submission per writer. Measure from authorization to the resolver,
  // including work on earlier batches in the same group but excluding this batch's save.
  const waiting = new Map<string, number>(), waits: number[] = [];
  let maxWaiting = 0, saves = 0, saved = "";
  const server = createServer(schema, {
    resolve({ batch }) {
      const start = waiting.get(batch.clientId);
      assert.ok(start !== undefined);
      waits.push(performance.now() - start);
      waiting.delete(batch.clientId);
      return batch.operations;
    },
  });
  const workloads = Array.from({ length: writers }, () => {
    const doc = createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    for (let i = 0; i < edits / writers; i++) doc.state.edits.add(1);
    return doc.checkpoint().pendingBatches;
  });
  const handler = createSyncHandler(schema, server, {
    authorize(_request, { action, clientId }) {
      assert.equal(action, "submit");
      assert.ok(clientId && !waiting.has(clientId));
      waiting.set(clientId, performance.now());
      maxWaiting = Math.max(maxWaiting, waiting.size);
      return true;
    },
    async saveCheckpoint(checkpoint) {
      saved = JSON.stringify(checkpoint);
      saves++;
      await delay(saveDelayMs);
    },
  });
  const transport = createHttpTransport({ url: "http://sync.test/", fetch: (input, init) => handler(new Request(input, init)) });
  try {
    const start = performance.now();
    await Promise.all(workloads.map(async (batches, index) => {
      // Stagger the first requests so writes can arrive during a save.
      if (index % 2) await setImmediate();
      for (const batch of batches) await transport.submit(batch);
    }));
    const elapsedMs = performance.now() - start;
    assert.equal(waiting.size, 0);
    assert.equal(waits.length, edits);
    assert.equal(server.snapshot().data.edits, edits);
    waits.sort((a, b) => a - b);
    return { saved, elapsedMs, maxWaiting, waitP95Ms: waits[Math.ceil(edits * 0.95) - 1]!, saves };
  } finally {
    await handler.close();
  }
}

async function trial(edits: number, writers: number, saveDelayMs: number) {
  const { saved, ...writes } = await write(edits, writers, saveDelayMs);
  // Let the completed writes unwind before measuring the restored server.
  await setImmediate();
  assert.ok(globalThis.gc, "Run the benchmark with node --expose-gc");
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const restored = createServer(schema, { checkpoint: decodeServerCheckpoint(schema, JSON.parse(saved)) });
  const recoveryMs = performance.now() - start;
  globalThis.gc();
  const retainedBytes = process.memoryUsage().heapUsed - before;
  const checkpointBytes = Buffer.byteLength(saved);
  const checkpoint = restored.checkpoint();
  assert.equal(checkpoint.snapshot.serverSeq, edits);
  assert.equal(checkpoint.snapshot.data.edits, edits);
  assert.equal(checkpoint.clients.length, writers);
  return { ...writes, checkpointBytes, recoveryMs, retainedBytes };
}

export async function busyDocumentBench(smoke: boolean) {
  const config = { edits: smoke ? 16 : 512, writers: smoke ? [1, 4] : [1, 8, 32], saveDelayMs: 5, samples: 3 };
  const results = [];
  await trial(config.edits, config.writers.at(-1)!, config.saveDelayMs);
  for (const writers of config.writers) {
    const samples: Awaited<ReturnType<typeof trial>>[] = [];
    for (let i = 0; i < config.samples; i++) samples.push(await trial(config.edits, writers, config.saveDelayMs));
    const median = (field: keyof typeof samples[number]) =>
      samples.map(sample => sample[field]).sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
    results.push({ writers, elapsedMs: median("elapsedMs"), maxWaiting: median("maxWaiting"), waitP95Ms: median("waitP95Ms"),
      saves: median("saves"), checkpointBytes: median("checkpointBytes"), recoveryMs: median("recoveryMs"),
      retainedBytes: median("retainedBytes"), samples });
  }
  return { config, results };
}
