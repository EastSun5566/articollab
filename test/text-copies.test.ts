import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientBatch, decodeServerCheckpoint, decodeServerLogEntry, defineDocument, text,
  WireDecodeError,
  type ClientBatch, type DocumentOperation, type ServerLogEntry,
} from "@articollab/core";

const Doc = defineDocument({ body: text({ embeds: { image: {} } }), title: text() });
type Shape = typeof Doc.definition;

const id = (counter: number, bunchId = "b") => ({ bunchId, counter });

function insert(copyOf?: unknown, value = "abc") {
  return { type: "text/insert", path: "body", before: null, id: id(0, "x"), value, ...(copyOf === undefined ? {} : { copyOf }) };
}

function batch(...operations: unknown[]) {
  return { clientId: "client-1", seq: 1, baseSeq: 0, operations };
}

function rejects(input: unknown, path: string, message: string) {
  assert.throws(() => decodeClientBatch(Doc, input), (error: unknown) =>
    error instanceof WireDecodeError && error.path === path && error.message.endsWith(message), `${path}: ${message}`);
}

/** A server, its log, and a writer whose batches it receives, holding "ab\ncd". */
function moved() {
  const server = createServer(Doc);
  const log: ServerLogEntry<Shape>[] = [];
  server.on("entry", (entry) => { log.push(entry); });
  const sent: ClientBatch<DocumentOperation<Shape>>[] = [];
  const writer = createClient(Doc, {
    clientId: server.openClient(), snapshot: server.snapshot(), onBatch(change) { sent.push(change); writer.receive(server.receive(change).commit); },
  });
  writer.state.body.insert(0, "ab\ncd");
  writer.state.body.insertEmbed(5, "image", { src: "x.png" });
  writer.state.body.moveBlocks(1, 1, 0);
  return { server, log, sent: sent.at(-1)!, writer };
}

describe("copyOf on the wire", () => {
  it("decodes on text inserts and embeds, and is left out when absent", () => {
    const copyOf = [{ offset: 0, start: id(4), count: 1 }, { offset: 1, start: null, count: 1 }, { offset: 2, start: id(7), count: 1 }];
    const decoded = decodeClientBatch(Doc, batch(insert(copyOf), { type: "text/embed", path: "body", before: null, id: id(9, "x"),
      key: "image", value: { src: "x.png" }, copyOf: [{ offset: 0, start: id(1), count: 1 }] }, insert()));
    assert.deepEqual(decoded.operations.map((operation) => "copyOf" in operation ? operation.copyOf : undefined),
      [copyOf, [{ offset: 0, start: id(1), count: 1 }], undefined]);
    const [first] = decoded.operations;
    assert.ok(first?.type === "text/insert" && Object.isFrozen(first.copyOf?.[0]));
  });

  it("refuses invalid copies with their path", () => {
    const at = "/operations/0/copyOf";
    rejects(batch(insert([])), at, "Text copyOf must not be empty");
    rejects(batch(insert({})), at, "Text copyOf must be an array");
    rejects(batch(insert([null])), `${at}/0`, "Text copy range must be a plain object");
    rejects(batch(insert([{ offset: 0, start: id(0) }])), `${at}/0/count`, "field is required");
    rejects(batch(insert([{ offset: 0, start: id(0), count: 1, extra: 1 }])), `${at}/0/extra`, "field is not allowed");
    rejects(batch(insert([{ offset: -1, start: id(0), count: 1 }])), `${at}/0/offset`, "greater than or equal to 0");
    rejects(batch(insert([{ offset: 0, start: id(0), count: 0 }])), `${at}/0/count`, "greater than or equal to 1");
    rejects(batch(insert([{ offset: 1, start: id(0), count: 3 }])), `${at}/0/count`, "must lie within the insertion");
    rejects(batch(insert([{ offset: 0, start: id(0), count: 2 }, { offset: 1, start: id(5), count: 1 }])),
      `${at}/1/offset`, "must increase without overlapping");
    rejects(batch(insert([{ offset: 0, start: { bunchId: "", counter: 0 }, count: 1 }])), `${at}/0/start/bunchId`, "must not be empty");
    rejects(batch(insert([{ offset: 0, start: null, count: 2 }])), `${at}/0/count`, "Text copy of the text start must have a count of 1");
    rejects(batch(insert([{ offset: 0, start: id(Number.MAX_SAFE_INTEGER), count: 2 }], "ab")), `${at}/0/count`, "range end must be a safe integer");
    // An embed is one element.
    rejects(batch({ type: "text/embed", path: "body", before: null, id: id(0, "x"), key: "image", value: {},
      copyOf: [{ offset: 0, start: id(0), count: 2 }] }), `${at}/0/count`, "must lie within the insertion");
    // Only insertions copy.
    rejects(batch({ type: "text/delete", path: "body", ranges: [{ start: id(0), count: 1 }], copyOf: [] }), "/operations/0/copyOf", "field is not allowed");
  });
});

describe("Copies on the server", () => {
  it("are kept out of commits, so writers before 0.17 can read them", () => {
    const { server, sent, writer } = moved();
    assert.ok(sent.operations.some((operation) => "copyOf" in operation));
    const reader = createClient(Doc, { clientId: "reader", snapshot: { ...server.snapshot(), serverSeq: 0 }, onBatch() {} });
    for (const commit of server.commitsSince(0)!) {
      assert.ok(commit.operations.every((operation) => !("copyOf" in operation)), JSON.stringify(commit.operations));
    }
    assert.equal(reader.state.body.toString(), writer.state.body.toString());
    assert.equal(writer.state.body.toString(), "cd￼\nab");
  });

  it("name each copying insertion and what it copies, in logs and checkpoints", () => {
    const { server, log, sent } = moved();
    const last = log.at(-1)!;
    assert.equal(last.type, "batch");
    const expected = sent.operations.flatMap((operation) =>
      (operation.type === "text/insert" || operation.type === "text/embed") && operation.copyOf !== undefined
        ? [{ path: operation.path, id: operation.id, copyOf: operation.copyOf }] : []);
    // "cd", the image, and the new line break that takes the place of the text start.
    assert.equal(expected.length, 3);
    assert.deepEqual(last.type === "batch" ? last.copies : undefined, expected);
    assert.ok(log.slice(0, -1).every((entry) => !("copies" in entry)));
    const saved = server.checkpoint();
    assert.deepEqual(saved.historyCopies, [[3, expected]]);

    const fromJson = JSON.parse(JSON.stringify(saved)) as unknown;
    assert.deepEqual(createServer(Doc, { checkpoint: decodeServerCheckpoint(Doc, fromJson) }).checkpoint(), saved);
    const entries = log.map((entry) => decodeServerLogEntry(Doc, JSON.parse(JSON.stringify(entry))));
    assert.deepEqual(createServer(Doc, { log: entries }).checkpoint(), saved);
  });

  it("record what a server write copies", () => {
    const server = createServer(Doc);
    const log: ServerLogEntry<Shape>[] = [];
    server.write((state) => { state.body.insert(0, "a\nb"); });
    server.on("entry", (entry) => { log.push(entry); });
    server.write((state) => { state.body.moveBlocks(1, 1, 0); });
    const [entry] = log;
    assert.equal(entry?.type, "write");
    assert.equal(entry?.type === "write" ? entry.copies?.length : 0, 1);
    assert.deepEqual(server.checkpoint().historyCopies?.map(([serverSeq]) => serverSeq), [2]);
    assert.ok(server.commitsSince(1)!.every((commit) => commit.operations.every((operation) => !("copyOf" in operation))));
  });

  it("are kept only for retained history", () => {
    const { server } = moved();
    const saved = server.checkpoint();
    assert.equal(createServer(Doc, { checkpoint: { ...saved, history: saved.history.slice(-1) } }).checkpoint().historyCopies?.length, 1);
    assert.equal("historyCopies" in createServer(Doc, { checkpoint: { ...saved, history: [] } }).checkpoint(), false);
    assert.equal("historyCopies" in createServer(Doc, { checkpoint: saved, maxHistory: 0 }).checkpoint(), false);
    const short = createServer(Doc, { maxHistory: 1, checkpoint: saved });
    short.write((state) => { state.title.insert(0, "t"); });
    assert.equal("historyCopies" in short.checkpoint(), false);
  });

  it("refuse invalid copies in checkpoints and log entries", () => {
    const { server, log } = moved();
    const saved = server.checkpoint();
    const [serverSeq, copies] = saved.historyCopies![0]!;
    const copy = copies[0]!;
    const invalid = [
      ["/historyCopies", [[serverSeq, copies], [serverSeq, copies]]],
      ["/historyCopies/0", [[serverSeq]]],
      ["/historyCopies/0/0", [[0, copies]]],
      ["/historyCopies/0/1", [[serverSeq, []]]],
      ["/historyCopies/0/1/0/path", [[serverSeq, [{ ...copy, path: "nope" }]]]],
      ["/historyCopies/0/1/0/id", [[serverSeq, [{ ...copy, id: id(0, "elsewhere") }]]]],
      ["/historyCopies/0/1/1/id", [[serverSeq, [copy, copy]]]],
      ["/historyCopies/0/1/0/copyOf/0/count", [[serverSeq, [{ ...copy, copyOf: [{ offset: 0, start: id(0), count: 99 }] }]]]],
      ["/historyCopies/0/1/0/extra", [[serverSeq, [{ ...copy, extra: 1 }]]]],
    ] as const;
    for (const [path, historyCopies] of invalid) {
      assert.throws(() => decodeServerCheckpoint(Doc, { ...saved, historyCopies }),
        (error: unknown) => error instanceof WireDecodeError && error.path.startsWith(path), path);
    }
    // A pair for a commit no longer in history is checked for form only, then ignored.
    assert.doesNotThrow(() => decodeServerCheckpoint(Doc, { ...saved, history: [], historyCopies: [[serverSeq, [{ ...copy, id: id(0, "gone") }]]] }));

    const entry = log.at(-1)!;
    assert.throws(() => decodeServerLogEntry(Doc, { ...entry, copies: [] }), WireDecodeError);
    assert.throws(() => decodeServerLogEntry(Doc, { ...entry, copies: [{ ...copy, id: id(0, "elsewhere") }] }), WireDecodeError);
    assert.throws(() => decodeServerLogEntry(Doc, { type: "write", clientId: "client-2", commit: null, copies: [copy] }),
      (error: unknown) => error instanceof WireDecodeError && error.path === "/copies" && error.message.endsWith("Text copies need a commit"));
    assert.throws(() => decodeServerLogEntry(Doc, { type: "open", clientId: "client-2", copies: [copy] }), WireDecodeError);
  });
});
