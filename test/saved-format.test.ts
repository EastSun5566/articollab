import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, decodeClientCheckpoint, decodeServerCheckpoint, decodeServerLogEntry, decodeSnapshot, defineActions, defineDocument,
  list, map, SAVED_DATA_FORMAT, text, value, WireDecodeError, type ClientBatch, type DocumentOperation, type PayloadSchema, type ServerLogEntry,
} from "@articollab/core";
import { connectSync, type SyncTransport } from "@articollab/sync";

// A release reads only its own format. It refuses another with a code an app can act on, before it
// looks at anything else in the data.

const Saved = defineDocument({ title: value("Untitled"), cards: map<{ readonly name: string }>(), items: list<string>(), body: text() });
type Shape = typeof Saved.definition;
type Json = Record<string, unknown>;
const noArgs: PayloadSchema<null> = { "~standard": { version: 1, vendor: "test", validate: () => ({ value: null }) } };
const { rename } = defineActions(Saved, { rename: { args: noArgs, run({ title }) { title.value = "Renamed"; } } });
const json = <T>(input: T) => JSON.parse(JSON.stringify(input)) as T; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Plain JSON in and out.

/** One of everything that is saved: a reason, a moved paragraph, a Map value and a pending action. */
function save() {
  const server = createServer(Saved, { checks: { short: { paths: ["title"], test({ after, reject }) { if (after.title.value.length > 8) reject("Too long"); } } }, actions: { rename } });
  const entries: ServerLogEntry<Shape>[] = [];
  server.on("entry", (entry) => { entries.push(entry); });
  const sent: ClientBatch<DocumentOperation<Shape>>[] = [];
  const doc = createClient(Saved, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { sent.push(batch); } });
  doc.state.body.insert(0, "a\nb");
  doc.state.body.moveBlocks(1, 1, 0);
  doc.state.cards.set("c", { name: "Ann" });
  doc.state.title.value = "Much too long";
  for (const batch of sent.splice(0)) doc.receive(server.receive(batch).commit);
  server.write(({ items }) => { items.push("x"); });
  server.closeClient(server.openClient());
  doc.act(rename, null);
  const checkpoint = server.checkpoint();
  server.write(({ items }) => { items.delete(0); });
  server.clean();
  return json({ client: doc.checkpoint(), server: checkpoint, entries });
}

const saved = save();
const entryOf = (type: string) => {
  const entry = saved.entries.find((candidate) => candidate.type === type);
  assert.ok(entry !== undefined, `the log has a ${type} entry`);
  return entry;
};

/** Each kind of saved data, with its decoder. */
const kinds: readonly [string, Json, (input: unknown) => unknown][] = [
  ["client checkpoint", { ...saved.client }, (input) => decodeClientCheckpoint(Saved, input)],
  ["server checkpoint", { ...saved.server }, (input) => decodeServerCheckpoint(Saved, input)],
  ...["open", "close", "write", "batch", "clean"].map((type): [string, Json, (input: unknown) => unknown] =>
    [`${type} log entry`, { ...entryOf(type) }, (input) => decodeServerLogEntry(Saved, input)]),
];

/** Hands data to a restore as is: createClient and createServer must decode it themselves. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- Deliberately unchecked, typed by where it goes, to test the restore's own decoding.
const unchecked = <T>(input: unknown): T => input as T;

const otherFormat = (code: "newer_format" | "older_format", format?: number) => (error: unknown) => {
  assert.ok(error instanceof WireDecodeError);
  assert.deepEqual([error.code, error.format, error.path], [code, format, "/format"]);
  assert.match(error.message, code === "newer_format" ? /was saved by a newer release/ : /was saved by an older release/);
  return true;
};
const newer = SAVED_DATA_FORMAT + 1;

describe("saved data format", () => {
  // If this fails, the saved shape changed: raise SAVED_DATA_FORMAT, tell of it in docs/upgrading.md, and update this.
  it("4 holds these fields", () => {
    assert.equal(SAVED_DATA_FORMAT, 4);
    const { client, server } = saved;
    const fields = (input: object) => Object.keys(input).join(" ");
    assert.equal(fields(client), "format clientId snapshot lastLocalSeq pendingBatches lastBunchSeqs");
    assert.equal(fields(client.pendingBatches[0]!), "clientId seq baseSeq operations action");
    assert.equal(fields(server), "format snapshot lastClientNumber clients history");
    assert.equal(fields(server.clients[0]!), "clientId replay");
    assert.equal(fields(server.clients[0]!.replay!), "batch commit");
    assert.deepEqual(server.history.map(fields), ["commit baseSeq", "commit baseSeq copies", "commit baseSeq mapBefore", "commit baseSeq", "commit baseSeq"]);
    assert.equal(fields(server.history[1]!.copies![0]!), "path id copyOf");
    assert.deepEqual(server.history[2]!.mapBefore, [{ path: "cards", key: "c" }]);
    assert.deepEqual(server.history[3]!.commit.reason, { code: "short", detail: "Too long" });
    assert.deepEqual(saved.entries.map(fields), [
      "format type clientId", "format type batch commit", "format type batch commit copies", "format type batch commit", "format type batch commit",
      "format type clientId commit", "format type clientId", "format type clientId",
      "format type clientId commit", "format type serverSeq keep",
    ]);
    // A snapshot names none: it holds only the document.
    assert.equal(fields(server.snapshot), "serverSeq data");
    assert.throws(() => decodeSnapshot(Saved, { format: 4, ...server.snapshot }), { name: "WireDecodeError", path: "/format" });
  });

  for (const [name, data, decode] of kinds) {
    describe(name, () => {
      it("is read as it was saved", () => { assert.deepEqual(json(decode(data)), data); });

      it("refuses another format by code, before any other field", () => {
        const { format: _format, ...unnamed } = data;
        assert.throws(() => decode({ ...data, format: newer, addedLater: true }), otherFormat("newer_format", newer));
        assert.throws(() => decode({ format: 7 }), otherFormat("newer_format", 7));
        assert.throws(() => decode({ ...data, format: 3 }), otherFormat("older_format", 3));
        assert.throws(() => decode({ ...unnamed, historyBaseSeqs: [] }), otherFormat("older_format"));
      });

      it("refuses a format that is not a positive integer, without the code", () => {
        for (const format of [0, -1, 1.5, "4", null]) {
          assert.throws(() => decode({ ...data, format }), (error) => {
            assert.ok(error instanceof WireDecodeError);
            assert.deepEqual([error.path, error.code, error.format], ["/format", undefined, undefined]);
            return true;
          });
        }
      });
    });
  }

  it("is checked where a client or server restores the data", () => {
    const { clientId } = saved.client;
    assert.throws(() => createClient(Saved, { clientId, checkpoint: unchecked({ ...saved.client, format: newer }), onBatch() {} }), otherFormat("newer_format", newer));
    assert.throws(() => createServer(Saved, { checkpoint: unchecked({ ...saved.server, format: 2 }) }), otherFormat("older_format", 2));
    assert.throws(() => createServer(Saved, { log: unchecked([...saved.entries.slice(0, 2), { ...saved.entries[2], format: newer }]) }), otherFormat("newer_format", newer));
  });

  it("is checked in connectSync before it contacts the server, and the draft is kept", async () => {
    const calls: string[] = [];
    // Every call is recorded; any but closing the transport would contact the server.
    const transport = new Proxy({}, { get: (_target, name) => () => {
      calls.push(String(name));
      if (name !== "close") throw new Error("the server is not contacted");
    } }) as SyncTransport; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Every method is recorded.
    const { format: _format, ...older } = saved.client;
    for (const [draft, expected] of [[{ ...older, format: newer }, otherFormat("newer_format", newer)], [older, otherFormat("older_format")]] as const) {
      const store = {
        load: () => Promise.resolve(draft), save: () => { calls.push("save"); return Promise.resolve(); },
        clear: () => { calls.push("clear"); return Promise.resolve(); }, close() {},
      };
      await assert.rejects(connectSync(Saved, { transport, store }), expected);
      await assert.rejects(connectSync(Saved, { transport, checkpoint: unchecked(draft) }), expected);
    }
    assert.deepEqual(calls.filter((name) => name !== "close"), []);
  });

  it("lets an older document start again without its sessions and history, as docs/upgrading.md tells", () => {
    const { snapshot, lastClientNumber } = saved.server;
    const server = createServer(Saved, { checkpoint: unchecked({ format: SAVED_DATA_FORMAT, snapshot, lastClientNumber, clients: [], history: [] }) });
    const doc = createClient(Saved, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { server.receive(batch); } });
    assert.equal(doc.state.body.toString(), "b\na");
    // New writers do not take the element IDs of earlier ones.
    doc.state.body.insert(0, "c");
    doc.state.items.push("y");
    assert.deepEqual([server.snapshot().data.body.value, server.snapshot().data.items.values], ["cb\na", ["x", "y"]]);
  });
});
