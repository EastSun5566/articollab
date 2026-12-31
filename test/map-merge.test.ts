import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type ServerDocument,
  type SchemaShape,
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

/** What a server keeps of the Map values before its retained commits. */
const mapBefore = <S extends SchemaShape>(server: ServerDocument<S>) =>
  server.checkpoint().history.flatMap(({ commit, mapBefore: values }) => values === undefined ? [] : [[commit.serverSeq, values] as const]);

describe("the value of each Map key before a commit", () => {
  it("is kept for each retained commit, in checkpoints and from logs", () => {
    const { server, log } = edited();
    const saved = server.checkpoint();
    assert.deepEqual(mapBefore(server), [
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
    const { history } = saved, first = history[0]!, values = first.mapBefore!;
    assert.deepEqual(mapBefore(server), [[1, [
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
    assert.deepEqual(mapBefore(server).at(-1), [2, [{ path: "cards", key: "e" }]]);
    // Sent operations must be Map operations on their key.
    const own = values[2]!;
    const other = { type: "map/set", path: "cards", key: "d", value: { title: "T", owner: "O" } };
    for (const [path, sent] of [
      ["/history/0/mapBefore/2/sent/0", [other]],
      ["/history/0/mapBefore/2/sent/0", [{ type: "text/insert", path: "notes", after: null, text: "x" }]],
      ["/history/0/mapBefore/2/sent", "nope"],
    ] as const) {
      assert.throws(() => decodeServerCheckpoint(Doc, { ...saved, history: [{ ...first, mapBefore: [values[0], values[1], { ...own, sent }] }, ...history.slice(1)] }),
        (error: unknown) => error instanceof WireDecodeError && error.path.startsWith(path), path);
    }
  });

  it("is kept only for retained history", () => {
    const { server } = edited();
    const saved = server.checkpoint();
    assert.deepEqual(mapBefore(createServer(Doc, { checkpoint: { ...saved, history: saved.history.slice(-3) } })).map(([serverSeq]) => serverSeq), [3]);
    assert.deepEqual(mapBefore(createServer(Doc, { checkpoint: saved, maxHistory: 0 })), []);
    const short = createServer(Doc, { maxHistory: 1, checkpoint: saved });
    short.write((state) => { state.notes.insert(0, "t"); });
    assert.deepEqual(mapBefore(short), []);
  });

  it("is refused when invalid or missing in a checkpoint", () => {
    const { server } = edited();
    const saved = server.checkpoint(), [first, entry, ...later] = saved.history;
    const { mapBefore: values, ...bare } = entry!;
    const value = values![0]!, at = "/history/1/mapBefore";
    const invalid: readonly (readonly [path: string, entry: unknown])[] = [
      [at, bare],
      ...([
        [at, []],
        [at, [{ path: "cards", key: "elsewhere", sent: [] }]],
        [`${at}/0/path`, [{ ...value, path: "notes" }]],
        [`${at}/0/path`, [{ ...value, path: "votes" }]],
        [`${at}/0/key`, [{ ...value, key: "elsewhere" }]],
        [`${at}/1/key`, [value, value]],
        [`${at}/0/value`, [{ ...value, value: Number.NaN }]],
        [`${at}/0/extra`, [{ ...value, extra: 1 }]],
      ] as const).map(([path, changed]) => [path, { ...bare, mapBefore: changed }] as const),
    ];
    for (const [path, changed] of invalid) {
      assert.throws(() => decodeServerCheckpoint(Doc, { ...saved, history: [first, changed, ...later] }),
        (error: unknown) => error instanceof WireDecodeError && error.path === path, path);
    }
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
