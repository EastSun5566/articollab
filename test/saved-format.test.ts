import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as api from "@articollab/core";
import { SAVED_DATA_FORMAT, WireDecodeError } from "@articollab/core";
import { connectSync, type SyncTransport } from "@articollab/sync";
import { savedSchema } from "../scripts/saved-data.ts";

// Saved data names its format only once it needs a newer reader. A release refuses a newer format
// with a code an app can act on, before it looks at anything the newer release may have added.

const Saved = savedSchema(api);
type Json = Record<string, unknown>;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Written by scripts/saved-data.ts; each part is decoded by the code under test.
const saved = JSON.parse(readFileSync(join(import.meta.dirname, "saved", "0.17.1.json"), "utf8")) as {
  readonly snapshot: Json;
  readonly clientCheckpoint: Json;
  readonly serverCheckpoint: Json;
  readonly serverLog: { readonly base: Json; readonly entries: readonly Json[] };
};

const entryOf = (type: string): Json => {
  const entry = saved.serverLog.entries.find((candidate) => candidate.type === type);
  assert.ok(entry !== undefined, `the saved log has a ${type} entry`);
  return entry;
};

/** Each kind of saved data, with its decoder. */
const kinds: readonly [string, Json, (input: unknown) => unknown][] = [
  ["snapshot", saved.snapshot, (input) => api.decodeSnapshot(Saved, input)],
  ["client checkpoint", saved.clientCheckpoint, (input) => api.decodeClientCheckpoint(Saved, input)],
  ["server checkpoint", saved.serverCheckpoint, (input) => api.decodeServerCheckpoint(Saved, input)],
  ...["open", "close", "write", "batch"].map((type): [string, Json, (input: unknown) => unknown] =>
    [`${type} log entry`, entryOf(type), (input) => api.decodeServerLogEntry(Saved, input)]),
];

/** Hands data to a restore as is: createClient and createServer must decode it themselves. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- Deliberately unchecked, typed by where it goes, to test the restore's own decoding.
const unchecked = <T>(value: unknown): T => value as T;

function newerFormat(format: number) {
  return (error: unknown) => {
    assert.ok(error instanceof WireDecodeError);
    assert.equal(error.code, "newer_format");
    assert.equal(error.format, format);
    assert.equal(error.path, "/format");
    assert.match(error.message, new RegExp(`format ${format} was saved by a newer release`));
    return true;
  };
}

describe("saved data format", () => {
  it("reads format 3, which adds the actions of pending batches, format 2, which adds the reasons of commits, and format 1, which 0.18 and earlier wrote without naming it", () => {
    assert.equal(SAVED_DATA_FORMAT, 3);
  });

  for (const [name, data, decode] of kinds) {
    describe(name, () => {
      it("refuses a newer format by code, before fields this release does not know", () => {
        // A newer release may add fields and change values; the format is still reported first.
        assert.throws(() => decode({ ...data, format: 4, addedLater: true }), newerFormat(4));
        assert.throws(() => decode({ format: 7 }), newerFormat(7));
      });

      it("reads a format it knows as if none were named", () => {
        for (const format of [1, 2, 3]) assert.deepEqual(decode({ ...data, format }), decode(data));
      });

      it("refuses a format that is not a positive integer, without the code", () => {
        for (const format of [0, -1, 1.5, "2", null]) {
          assert.throws(() => decode({ ...data, format }), (error) => {
            assert.ok(error instanceof WireDecodeError);
            assert.equal(error.path, "/format");
            assert.equal(error.code, undefined);
            assert.equal(error.format, undefined);
            return true;
          });
        }
      });
    });
  }

  it("names no format inside saved data, only at its top", () => {
    const nested = { ...saved.clientCheckpoint, snapshot: { ...saved.snapshot, format: 1 } };
    assert.throws(() => api.decodeClientCheckpoint(Saved, nested), { name: "WireDecodeError", path: "/snapshot/format" });
    const server = { ...saved.serverCheckpoint, snapshot: { ...saved.snapshot, format: 1 } };
    assert.throws(() => api.decodeServerCheckpoint(Saved, server), { name: "WireDecodeError", path: "/snapshot/format" });
  });

  it("refuses newer data where a client or server restores it", () => {
    const client = { ...saved.clientCheckpoint, format: 4 };
    assert.throws(
      () => api.createClient(Saved, { clientId: String(saved.clientCheckpoint.clientId), checkpoint: unchecked(client), onBatch() {} }),
      newerFormat(4),
    );
    assert.throws(() => api.createServer(Saved, { checkpoint: unchecked({ ...saved.serverCheckpoint, format: 4 }) }), newerFormat(4));
    assert.throws(() => api.createServer(Saved, {
      checkpoint: unchecked(saved.serverLog.base),
      log: unchecked([...saved.serverLog.entries.slice(0, 2), { ...saved.serverLog.entries[2], format: 4 }]),
    }), newerFormat(4));
  });

  it("refuses a newer checkpoint in connectSync before contacting the server", async () => {
    const calls: string[] = [];
    // Every call is recorded; any but closing the transport would contact the server.
    const transport = new Proxy({}, { get: (_target, name) => () => {
      calls.push(String(name));
      if (name !== "close") throw new Error("the server is not contacted");
    } }) as SyncTransport; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Every method is recorded.
    const newer = { ...saved.clientCheckpoint, format: 4 };
    let cleared = false;
    const store = { load: () => Promise.resolve(newer), save: () => Promise.resolve(), clear: () => { cleared = true; return Promise.resolve(); }, close() {} };
    await assert.rejects(connectSync(Saved, { transport, store }), newerFormat(4));
    await assert.rejects(connectSync(Saved, { transport, checkpoint: unchecked(newer) }), newerFormat(4));
    assert.deepEqual(calls.filter((name) => name !== "close"), []);
    assert.equal(cleared, false);
  });

  it("writes no format while the data needs no newer reader", () => {
    const server = api.createServer(Saved, { checkpoint: api.decodeServerCheckpoint(Saved, saved.serverCheckpoint) });
    const entries: unknown[] = [];
    server.on("entry", (entry) => { entries.push(entry); });
    const clientId = server.openClient();
    const client = api.createClient(Saved, { clientId, snapshot: server.snapshot(), onBatch: (batch) => server.receive(batch) });
    client.state.title.set("Written after the restore");
    server.closeClient(clientId);
    for (const value of [server.snapshot(), server.checkpoint(), client.checkpoint(), ...entries]) {
      assert.ok(typeof value === "object" && value !== null && !Object.hasOwn(value, "format"));
    }
    assert.ok(entries.length > 0);
  });
});
