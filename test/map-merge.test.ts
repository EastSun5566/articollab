import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counterMap, createClient, createServer, decodeServerCheckpoint, decodeServerLogEntry, defineDocument, map, text,
  WireDecodeError,
  type ClientBatch, type DocumentOperation, type PayloadSchema, type ServerLogEntry, type ServerResolver,
} from "@articollab/core";
import { concurrent } from "./fixtures/concurrency.ts";

const Doc = defineDocument({ cards: map<{ title: string; owner: string }>(), votes: counterMap(), notes: text() });
type Shape = typeof Doc.definition;

/** A server and its log, after a writer set, updated and deleted cards, voted and typed. */
function edited() {
  const server = createServer(Doc);
  const log: ServerLogEntry<Shape>[] = [];
  server.on("entry", (entry) => { log.push(entry); });
  const sent: Parameters<typeof server.receive>[0][] = [];
  const writer = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { sent.push(batch); } });
  writer.state.cards.set("c", { title: "Draft", owner: "Ann" });
  writer.state.cards.update("c", { owner: "Bo" });
  writer.transact(() => {
    writer.state.cards.set("d", { title: "Other", owner: "Cy" });
    writer.state.cards.delete("c");
    writer.state.cards.set("d", { title: "Again", owner: "Cy" });
  });
  writer.state.votes.add("c", 1);
  writer.state.notes.insert(0, "hi");
  for (const batch of sent) server.receive(batch);
  return { server, log };
}

describe("the value of each Map key before a commit", () => {
  it("is kept for each retained commit, in checkpoints and from logs", () => {
    const { server, log } = edited();
    const saved = server.checkpoint();
    assert.deepEqual(saved.historyMapBefore, [
      [1, [{ path: "cards", key: "c" }]],
      [2, [{ path: "cards", key: "c", value: { title: "Draft", owner: "Ann" } }]],
      // Each key once, with its value before the commit.
      [3, [{ path: "cards", key: "d" }, { path: "cards", key: "c", value: { title: "Draft", owner: "Bo" } }]],
    ]);
    const fromJson = JSON.parse(JSON.stringify(saved)) as unknown;
    assert.deepEqual(createServer(Doc, { checkpoint: decodeServerCheckpoint(Doc, fromJson) }).checkpoint(), saved);
    // Logs do not hold them: replaying the log finds them again.
    assert.ok(log.every((entry) => !("mapBefore" in entry)));
    const entries = log.map((entry) => decodeServerLogEntry(Doc, JSON.parse(JSON.stringify(entry))));
    assert.deepEqual(createServer(Doc, { log: entries }).checkpoint(), saved);
  });

  it("keeps the batch's own operations on a key where the commit differs from them", () => {
    // The resolver turns each set of "c" into a set of "x": the writer still holds its "c".
    const server = createServer(Doc, { resolve: ({ batch }) => batch.operations.map((operation) =>
      operation.type === "map/set" && operation.key === "c" ? { ...operation, key: "x" } : operation) });
    const log: ServerLogEntry<Shape>[] = [];
    server.on("entry", (entry) => { log.push(entry); });
    const writer = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    writer.transact(() => {
      writer.state.cards.set("c", { title: "Draft", owner: "Ann" });
      writer.state.cards.set("d", { title: "Other", owner: "Bo" });
    });
    const saved = server.checkpoint();
    const pairs = saved.historyMapBefore ?? [];
    assert.deepEqual(saved.historyMapBefore, [[1, [
      { path: "cards", key: "x", sent: [] },
      { path: "cards", key: "d" },
      { path: "cards", key: "c", sent: [{ type: "map/set", path: "cards", key: "c", value: { title: "Draft", owner: "Ann" } }] },
    ]]]);
    const fromJson = JSON.parse(JSON.stringify(saved)) as unknown;
    assert.deepEqual(createServer(Doc, { checkpoint: decodeServerCheckpoint(Doc, fromJson) }).checkpoint(), saved);
    const entries = log.map((entry) => decodeServerLogEntry(Doc, JSON.parse(JSON.stringify(entry))));
    assert.deepEqual(createServer(Doc, { log: entries }).checkpoint(), saved);
    // Trusted writes are committed as made.
    server.write((state) => { state.cards.set("e", { title: "New", owner: "Cy" }); });
    assert.deepEqual(server.checkpoint().historyMapBefore?.at(-1), [2, [{ path: "cards", key: "e" }]]);
    // Sent operations must be Map operations on their key.
    const [serverSeq, values] = pairs[0]!;
    const own = values[2]!;
    const other = { type: "map/set", path: "cards", key: "d", value: { title: "T", owner: "O" } };
    for (const [path, sent] of [
      ["/historyMapBefore/0/1/2/sent/0", [other]],
      ["/historyMapBefore/0/1/2/sent/0", [{ type: "text/insert", path: "notes", after: null, text: "x" }]],
      ["/historyMapBefore/0/1/2/sent", "nope"],
    ] as const) {
      assert.throws(() => decodeServerCheckpoint(Doc, { ...saved, historyMapBefore: [[serverSeq, [values[0], values[1], { ...own, sent }]]] }),
        (error: unknown) => error instanceof WireDecodeError && error.path.startsWith(path), path);
    }
  });

  it("is kept only for retained history", () => {
    const { server } = edited();
    const saved = server.checkpoint();
    assert.deepEqual(createServer(Doc, { checkpoint: { ...saved, history: saved.history.slice(-3) } }).checkpoint().historyMapBefore?.map(([serverSeq]) => serverSeq), [3]);
    assert.equal("historyMapBefore" in createServer(Doc, { checkpoint: { ...saved, history: [] } }).checkpoint(), false);
    assert.equal("historyMapBefore" in createServer(Doc, { checkpoint: saved, maxHistory: 0 }).checkpoint(), false);
    const short = createServer(Doc, { maxHistory: 1, checkpoint: saved });
    short.write((state) => { state.notes.insert(0, "t"); });
    assert.equal("historyMapBefore" in short.checkpoint(), false);
    // A checkpoint from before 0.17 has none; the server records them from then on.
    const { historyMapBefore: _values, ...older } = saved;
    const upgraded = createServer(Doc, { checkpoint: older });
    upgraded.write((state) => { state.cards.set("e", { title: "New", owner: "Di" }); });
    assert.deepEqual(upgraded.checkpoint().historyMapBefore, [[6, [{ path: "cards", key: "e" }]]]);
    assert.deepEqual(createServer(Doc, { checkpoint: upgraded.checkpoint() }).checkpoint(), upgraded.checkpoint());
  });

  it("is refused when invalid in a checkpoint", () => {
    const { server } = edited();
    const saved = server.checkpoint();
    const [serverSeq, values] = saved.historyMapBefore![1]!;
    const value = values[0]!;
    const invalid = [
      ["/historyMapBefore", [[serverSeq, values], [serverSeq, values]]],
      ["/historyMapBefore/0", [[serverSeq]]],
      ["/historyMapBefore/0/0", [[0, values]]],
      ["/historyMapBefore/0/1", [[serverSeq, []]]],
      ["/historyMapBefore/0/1/0/path", [[serverSeq, [{ ...value, path: "notes" }]]]],
      ["/historyMapBefore/0/1/0/path", [[serverSeq, [{ ...value, path: "votes" }]]]],
      ["/historyMapBefore/0/1/0/key", [[serverSeq, [{ ...value, key: "elsewhere" }]]]],
      ["/historyMapBefore/0/1/1/key", [[serverSeq, [value, value]]]],
      ["/historyMapBefore/0/1/0/value", [[serverSeq, [{ ...value, value: Number.NaN }]]]],
      ["/historyMapBefore/0/1/0/extra", [[serverSeq, [{ ...value, extra: 1 }]]]],
    ] as const;
    for (const [path, historyMapBefore] of invalid) {
      assert.throws(() => decodeServerCheckpoint(Doc, { ...saved, historyMapBefore }),
        (error: unknown) => error instanceof WireDecodeError && error.path.startsWith(path), path);
    }
    // A pair for a commit no longer in history is checked for form only, then ignored.
    assert.doesNotThrow(() => decodeServerCheckpoint(Doc, { ...saved, history: [], historyMapBefore: [[serverSeq, [{ ...value, key: "gone" }]]] }));
  });
});

describe("concurrent.mergeMapSets", () => {
  const Cards = defineDocument({ cards: map<Readonly<Record<string, string>>>(), votes: counterMap() });
  type Cards = typeof Cards.definition;
  const merge: ServerResolver<Cards> = ({ batch, concurrent: changes }) => changes?.mergeMapSets("cards", batch.operations) ?? batch.operations;

  /** A server where Ann made card "c"; then Ann retitles it and Bo changes its owner, both offline. */
  function offline(options: { readonly resolve?: ServerResolver<Cards> } = { resolve: merge }) {
    const server = createServer(Cards, options);
    const log: ServerLogEntry<Cards>[] = [];
    server.on("entry", (entry) => { log.push(entry); });
    const writer = () => {
      const outbox: ClientBatch<DocumentOperation<Cards>>[] = [];
      const doc = createClient(Cards, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      return { doc, outbox };
    };
    const ann = writer();
    ann.doc.state.cards.set("c", { title: "Draft", owner: "Ann" });
    server.receive(ann.outbox.shift()!);
    ann.doc.receive(server.commitsSince(0)![0]!);
    const bo = writer();
    ann.doc.state.cards.set("c", { ...ann.doc.state.cards.get("c")!, title: "Final" });
    bo.doc.state.cards.set("c", { ...bo.doc.state.cards.get("c")!, owner: "Bo" });
    return { server, log, ann: ann.outbox, bo: bo.outbox };
  }

  it("merges after a restart, from a checkpoint or the log", () => {
    const { server, log, ann, bo } = offline();
    server.receive(bo[0]!);
    for (const restored of [
      createServer(Cards, { resolve: merge, checkpoint: decodeServerCheckpoint(Cards, JSON.parse(JSON.stringify(server.checkpoint()))) }),
      createServer(Cards, { resolve: merge, log: log.map((entry) => decodeServerLogEntry(Cards, JSON.parse(JSON.stringify(entry)))) }),
    ]) {
      restored.receive(ann[0]!);
      assert.deepEqual(restored.snapshot().data.cards, { c: { title: "Final", owner: "Bo" } });
    }
  });

  it("leaves sets as they are where history is from before 0.17", () => {
    const { server, ann, bo } = offline();
    server.receive(bo[0]!);
    const { historyMapBefore: _values, ...older } = server.checkpoint();
    const restored = createServer(Cards, { resolve: merge, checkpoint: older });
    restored.receive(ann[0]!);
    assert.deepEqual(restored.snapshot().data.cards, { c: { title: "Final", owner: "Ann" } });
    // Only the commits before the restart are unknown.
    const later = createServer(Cards, { resolve: merge, checkpoint: older });
    later.write((state) => { state.cards.set("c", { title: "Draft", owner: "Cy" }); });
    assert.deepEqual(later.checkpoint().historyMapBefore?.map(([serverSeq]) => serverSeq), [3]);
  });

  it("merges several operations of one batch on one key in order", () => {
    const result = concurrent(Cards, {
      setup: (doc) => { doc.state.cards.set("c", { title: "Draft", owner: "Ann" }); }, view: (doc) => doc.state.cards.get("c"), resolve: merge,
      a: (doc) => { doc.transact(() => {
        doc.state.cards.set("c", { ...doc.state.cards.get("c")!, title: "X" });
        doc.state.cards.update("c", { note: "n" });
        doc.state.cards.set("c", { ...doc.state.cards.get("c")!, title: "Y" });
      }); },
      b: (doc) => { doc.state.cards.set("c", { ...doc.state.cards.get("c")!, owner: "Bo" }); } });
    assert.deepEqual([result.ab.view, result.ba.view], Array(2).fill({ title: "Y", owner: "Bo", note: "n" }));
  });

  it("keeps the set where the merged value fails the payload schema", () => {
    // A value holds "a" or "b", never both.
    const OneOf: PayloadSchema<Readonly<Record<string, string>>> = { "~standard": { version: 1, vendor: "test", validate: (value) =>
      typeof value === "object" && value !== null && "a" in value && "b" in value ? { issues: [{ message: "a or b" }] } : { value } } };
    const Choice = defineDocument({ cards: map(OneOf) });
    const result = concurrent(Choice, {
      setup: (doc) => { doc.state.cards.set("c", { a: "1" }); }, view: (doc) => doc.state.cards.get("c"),
      resolve: ({ batch, concurrent: changes }) => changes?.mergeMapSets("cards", batch.operations) ?? batch.operations,
      a: (doc) => { doc.state.cards.set("c", { b: "2" }); }, b: (doc) => { doc.state.cards.set("c", { a: "3" }); } });
    // B's change merged into {b: "2"} would hold both: B's set stays as it is.
    assert.deepEqual(result.ab, { view: { a: "3" }, rejected: { a: 0, b: 0 } });
    assert.deepEqual(result.ba, { view: { b: "2" }, rejected: { a: 0, b: 0 } });
  });

  it("throws a TypeError for a path that is not a Map", () => {
    const errors: unknown[] = [];
    const { server, ann, bo } = offline({ resolve: ({ batch, concurrent: changes }) => {
      // @ts-expect-error -- "votes" is a CounterMap.
      try { changes?.mergeMapSets("votes", batch.operations); } catch (error) { errors.push(error); }
      assert.deepEqual(changes?.mergeMapSets("cards", []) ?? [], []);
      return batch.operations;
    } });
    server.receive(bo[0]!);
    server.receive(ann[0]!);
    // One for each batch, the first one's included.
    assert.equal(errors.length, 3);
    assert.ok(errors.every((error) => error instanceof TypeError));
  });
});
