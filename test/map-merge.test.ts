import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counterMap, createClient, createServer, decodeServerCheckpoint, decodeServerLogEntry, defineDocument, map, text,
  WireDecodeError,
  type ServerLogEntry,
} from "@articollab/core";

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
