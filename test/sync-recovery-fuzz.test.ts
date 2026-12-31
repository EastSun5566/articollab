import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, createServer, decodeClientCheckpoint, decodeServerCheckpoint, defineActions, defineDocument, type PayloadSchema,
} from "@articollab/core";
import { connectSync, createHttpTransport, createSyncHandler } from "@articollab/sync";
import { fuzzSeeds, seededRandom } from "./random.ts";

const Shop = defineDocument({ stock: counter(10), visits: counter() });
const quantity: PayloadSchema<number> = {
  "~standard": {
    version: 1, vendor: "test",
    validate: (value) => typeof value === "number" ? { value } : { issues: [{ message: "expected a number" }] },
  },
};
const actions = defineActions(Shop, {
  buy: {
    args: quantity,
    run({ stock }, count, { refuse }) {
      if (stock.value < count) refuse("soldOut");
      stock.add(-count);
    },
  },
});

describe("pending actions across storage failures and restarts", () => {
  for (const seed of fuzzSeeds(80)) it(`deducts stock once or refuses after recovery seed=${seed}`, { timeout: 5000 }, async (t) => {
    const pick = seededRandom(seed * 7919);
    const count = 1 + pick(10), available = pick(11), maxHistory = 2 + pick(4);
    const landed = pick(2) === 1, reopen = pick(2) === 1, visits = 1 + pick(7);
    const options = { actions, maxHistory };
    let server = createServer(Shop, options);
    let saved: unknown, fail = false, failed = false;
    let handle = createSyncHandler(Shop, server, {
      persist: { async flush() {
        if (!fail || landed) saved = JSON.parse(JSON.stringify(server.checkpoint()));
        if (fail) {
          failed = true;
          throw new Error("Storage unavailable");
        }
      } },
    });
    t.after(() => handle.close());
    const transport = createHttpTransport({ url: "http://sync.test/", fetch: (input, init) => handle(new Request(input, init)) });
    const submissions = t.mock.method(transport, "submit");
    const connection = { transport, pollInterval: 0, push: false, retry: { initialDelay: 3_600_000 } };
    let writer = await connectSync(Shop, connection);
    t.after(() => writer.close());

    // The buyer still sees all ten units. Another order may have exhausted the stock.
    if (available < 10) server.write(({ stock }) => { stock.add(available - 10); });
    await handle.notify();
    fail = true;
    const purchase = writer.doc.act(actions.buy, count);
    assert.equal(writer.doc.state.stock.value, 10 - count);
    assert.equal(await writer.sync(), false);
    assert.ok(failed);
    assert.equal(writer.status, "retrying");
    writer.doc.state.visits.add(1);
    const draft = writer.doc.checkpoint();
    assert.equal(draft.pendingBatches.length, 2);
    await handle.close();

    // Only the durable checkpoint survives. Force both retained and evicted acknowledgements.
    server = createServer(Shop, { ...options, checkpoint: decodeServerCheckpoint(Shop, saved) });
    for (let i = 0; i < visits; i++) server.write((state) => { state.visits.add(1); });
    const gap = visits + Number(landed) > maxHistory;
    assert.equal(server.commitsSince(draft.snapshot.serverSeq) === null, gap);
    handle = createSyncHandler(Shop, server);
    if (reopen) {
      writer.close();
      writer = await connectSync(Shop, { ...connection, checkpoint: decodeClientCheckpoint(Shop, JSON.parse(JSON.stringify(draft))) });
    }
    assert.equal(await writer.sync(), true);
    const accepted = count <= available;
    if (!reopen) {
      const status = landed && gap ? "unknown" : accepted ? "accepted" : "rejected";
      assert.equal((await purchase.settled)?.status, status);
    }
    assert.deepEqual(writer.doc.checkpoint().pendingBatches, []);
    assert.deepEqual(submissions.mock.calls.map((call) => call.arguments[0].seq), landed ? [1, 2] : [1, 1, 2]);
    const reader = await connectSync(Shop, connection);
    t.after(() => reader.close());
    for (const client of [writer, reader]) {
      assert.equal(client.doc.state.stock.value, accepted ? available - count : available);
      assert.equal(client.doc.state.visits.value, visits + 1);
    }
  });
});
