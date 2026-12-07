// Three writers type, delete and replace text at random, going offline and coming back, under the
// policies built on `concurrent`: text typed into a concurrent deletion goes, and a replacement of
// text another writer already replaced becomes a proposal. Every writer must end with the server's
// document and nothing left pending, and the policies must have acted along the way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createClient, createServer, type ClientBatch, type DocumentOperation, type ServerResolver } from "@articollab/core";

import { Draft, resolveConcurrent } from "./fixtures/concurrent-policies.ts";

type Shape = typeof Draft.definition;

const visible = (doc: { readonly state: { readonly body: { toString(): string }; readonly proposals: { toObject(): unknown } } }) =>
  JSON.stringify([doc.state.body.toString(), doc.state.proposals.toObject()]);

function run(seed: number, steps: number) {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const acted = { stranded: 0, proposals: 0 };
  const resolve: ServerResolver<Shape> = (context) => {
    const operations = resolveConcurrent(context);
    const count = (ops: readonly DocumentOperation<Shape>[], type: string) => ops.filter((operation) => operation.type === type).length;
    if (count(operations, "text/delete") > count(context.batch.operations, "text/delete")) acted.stranded++;
    if (count(operations, "map/set") > count(context.batch.operations, "map/set")) acted.proposals++;
    return operations;
  };
  const server = createServer(Draft, { resolve });
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Draft, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return {
      name, doc, outbox, online: true,
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      /** Sends some batches, catching up before each, as the sync client does. */
      send() {
        for (const batch of outbox.splice(0, 1 + pick(outbox.length))) { this.receive(); server.receive(batch); }
      },
    };
  });
  const seed0 = writers[0]!;
  seed0.doc.state.body.insert(0, "The quick brown fox jumps over the lazy dog.");
  seed0.send();
  for (const writer of writers) writer.receive();

  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    const body = writer.doc.state.body;
    const length = body.length;
    const index = pick(length + 1);
    const count = Math.min(length - index, 1 + pick(6));
    switch (pick(6)) {
      case 0: case 1: body.insert(index, "abcxyz"[pick(6)]!); break;
      case 2: if (count > 0) body.delete(index, count); break;
      case 3: if (count > 0) writer.doc.transact(() => { body.delete(index, count); body.insert(index, ["Mon", "Sun", "Fri"][pick(3)]!); }); break;
      case 4: writer.online = !writer.online; break;
      default: break;
    }
    assert.equal(writer.doc.replayConflict, null, `seed ${seed}: ${writer.name} is never blocked`);
    for (const each of writers) {
      if (each.online && pick(3) === 0) { each.send(); each.receive(); }
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const writer of writers) { while (writer.outbox.length > 0) writer.send(); writer.receive(); }
  }
  const reader = createClient(Draft, { clientId: "check", snapshot: server.snapshot(), onBatch() {} });
  for (const writer of writers) {
    assert.equal(visible(writer.doc), visible(reader), `seed ${seed}: ${writer.name} converges`);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0, `seed ${seed}: ${writer.name} has nothing pending`);
  }
  return acted;
}

// More seeds locally with CONCURRENT_TEXT_FUZZ_SEEDS=200.
const count = Number(process.env.CONCURRENT_TEXT_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 42, 2026];

describe("text policies on concurrent edits, under random edits", () => {
  it("converge every writer to the server without blocking any, and act along the way", () => {
    const acted = { stranded: 0, proposals: 0 };
    for (const seed of seeds) {
      const result = run(seed, 300);
      acted.stranded += result.stranded;
      acted.proposals += result.proposals;
    }
    assert.ok(acted.stranded > 0, `text inside deletions was dropped (${acted.stranded} batches)`);
    assert.ok(acted.proposals > 0, `replacements became proposals (${acted.proposals} batches)`);
  });
});
