// Articollab and Yjs on the same fragmented text: the seeded edits from fragmented-text.ts, replayed
// into each library in the same two transactions. Yjs has no server, so remote edits arrive as
// updates from another document, and there is no acknowledgement or pending replay to measure.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";

import type { ClientBatch, DocumentOperation, ServerCommit, TextSchema } from "@articollab/core";

import { fragmentedEdits } from "./fragmented-text.ts";

type Api = typeof import("@articollab/core");
type Yjs = typeof import("yjs");
type Shape = { body: TextSchema };

export const yjsLibraries = ["articollab", "yjs"] as const;
export type YjsLibrary = typeof yjsLibraries[number];
export const yjsScenarios = ["local-insert", "remote-replace", "restore", "retained-heap"] as const;
export type YjsScenario = typeof yjsScenarios[number];

export interface YjsResult {
  readonly library: YjsLibrary;
  readonly size: number;
  readonly scenario: YjsScenario;
  readonly unit: "ms/op" | "bytes";
  readonly operationsPerSample: number;
  readonly samples: readonly number[];
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** The same in both libraries: the text, and how much of it was deleted. */
  readonly fixture: { readonly textSha256: string; readonly visibleCodePoints: number; readonly deletedCodePoints: number };
  /** The saved document, in each of the library's formats. */
  readonly saved: readonly { readonly format: string; readonly rawBytes: number; readonly gzipBytes: number }[];
}

export function yjsSettings(smoke: boolean) {
  return smoke
    ? { sizes: [32], samples: 2, iterations: 2, warmups: 1 }
    : { sizes: [10_000, 50_000, 100_000], samples: 5, iterations: 10, warmups: 1 };
}

/** Code point positions to UTF-16 offsets as text changes, in blocks so each edit costs about √n. */
class CodeUnits {
  private readonly blocks: number[][] = [[]];

  /** The UTF-16 offset of the code point at `index`. */
  offset(index: number): number {
    let units = 0;
    for (const block of this.blocks) {
      if (index <= block.length) {
        for (let at = 0; at < index; at++) units += block[at]!;
        return units;
      }
      index -= block.length;
      for (const width of block) units += width;
    }
    throw new RangeError("Index past the text");
  }

  insert(index: number, width: number): void {
    for (const [number, block] of this.blocks.entries()) {
      if (index <= block.length) {
        block.splice(index, 0, width);
        if (block.length > 512) this.blocks.splice(number, 1, block.slice(0, 256), block.slice(256));
        return;
      }
      index -= block.length;
    }
    throw new RangeError("Index past the text");
  }

  delete(index: number): number {
    for (const [number, block] of this.blocks.entries()) {
      if (index < block.length) {
        const [width] = block.splice(index, 1);
        if (block.length === 0 && this.blocks.length > 1) this.blocks.splice(number, 1);
        return width!;
      }
      index -= block.length;
    }
    throw new RangeError("Index past the text");
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function saved(format: string, bytes: Uint8Array | string) {
  const raw = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return { format, rawBytes: raw.byteLength, gzipBytes: gzipSync(raw).byteLength };
}

function summary(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b), midpoint = Math.floor(sorted.length / 2);
  return { samples, min: sorted[0]!, max: sorted.at(-1)!,
    median: sorted.length % 2 === 0 ? (sorted[midpoint - 1]! + sorted[midpoint]!) / 2 : sorted[midpoint]! };
}

function collect(): void {
  assert.ok(globalThis.gc !== undefined, "Run with --expose-gc");
  globalThis.gc();
  globalThis.gc();
}

/** The middle of the text, in code points. */
const middle = (value: string) => Math.floor(Array.from(value).length / 2);

function articollab(api: Api, size: number) {
  const schema = api.defineDocument({ body: api.text() });
  const server = api.createServer(schema, { maxHistory: 0 });
  const author = api.createClient(schema, { clientId: server.openClient(),
    onBatch(batch) { author.receive(server.receive(batch).commit); } });
  const { inserts, deletes, value } = fragmentedEdits(size);
  author.transact(() => { for (const insert of inserts) author.state.body.insert(insert.position, insert.value); });
  author.transact(() => { for (const position of deletes) author.state.body.delete(position); });
  assert.equal(author.state.body.toString(), value);
  const snapshotJson = JSON.stringify(server.snapshot());
  const restore = () => api.createClient(schema, { clientId: "reader", snapshot: api.decodeSnapshot(schema, JSON.parse(snapshotJson)), onBatch() {} });
  return {
    value,
    saved: [saved("snapshot JSON", snapshotJson)],
    // Articollab keeps an ID per code point.
    deleted: { unit: "code points", count: server.snapshot().data.body.idList.filter((range) => range.isDeleted)
      .reduce((sum, range) => sum + range.count, 0) },
    localInsert(iterations: number): number {
      const batches: ClientBatch<DocumentOperation<Shape>>[] = [];
      const doc = api.createClient(schema, { clientId: server.openClient(), snapshot: api.decodeSnapshot(schema, JSON.parse(snapshotJson)),
        onBatch(batch) { batches.push(batch); } });
      const at = middle(value);
      const start = performance.now();
      for (let index = 0; index < iterations; index++) doc.state.body.insert(at, "y");
      const elapsed = performance.now() - start;
      assert.equal(batches.length, iterations);
      return elapsed / iterations;
    },
    remoteReplace(iterations: number): number {
      const restored = api.createServer(schema, { maxHistory: 0, checkpoint: server.checkpoint() });
      const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
      const writer = api.createClient(schema, { clientId: restored.openClient(), snapshot: restored.snapshot(),
        onBatch(batch) { outbox.push(batch); } });
      const reader = restore();
      const at = middle(value), commits: ServerCommit<DocumentOperation<Shape>>[] = [];
      for (let index = 0; index < iterations; index++) {
        writer.transact(() => { writer.state.body.delete(at, 1); writer.state.body.insert(at, "R"); });
        const commit = restored.receive(outbox.shift()!).commit;
        writer.receive(commit);
        commits.push(commit);
      }
      const start = performance.now();
      for (const commit of commits) reader.receive(commit);
      const elapsed = performance.now() - start;
      assert.equal(reader.state.body.toString(), writer.state.body.toString());
      return elapsed / iterations;
    },
    restore(): number {
      const input: unknown = JSON.parse(snapshotJson);
      const start = performance.now();
      const doc = api.createClient(schema, { clientId: "reader", snapshot: api.decodeSnapshot(schema, input), onBatch() {} });
      const elapsed = performance.now() - start;
      assert.equal(doc.state.body.toString(), value);
      return elapsed;
    },
    retainedHeap(): number {
      const input: unknown = JSON.parse(snapshotJson);
      collect();
      const baseline = process.memoryUsage().heapUsed;
      const doc = api.createClient(schema, { clientId: "reader", snapshot: api.decodeSnapshot(schema, input), onBatch() {} });
      collect();
      const retained = process.memoryUsage().heapUsed - baseline;
      assert.equal(doc.state.body.toString(), value);
      return retained;
    },
  };
}

function yjs(Y: Yjs, size: number) {
  const author = new Y.Doc(), body = author.getText("body"), units = new CodeUnits();
  const { inserts, deletes, value } = fragmentedEdits(size);
  author.transact(() => {
    for (const insert of inserts) {
      body.insert(units.offset(insert.position), insert.value);
      units.insert(insert.position, insert.value.length);
    }
  });
  author.transact(() => {
    for (const position of deletes) {
      const offset = units.offset(position);
      body.delete(offset, units.delete(position));
    }
  });
  assert.equal(body.toJSON(), value);
  const state = Y.encodeStateAsUpdate(author);
  const restore = () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    return doc;
  };
  const deleteSet = Y.createDeleteSetFromStructStore(author.store);
  // A code point's offset in UTF-16, for edits in the middle.
  const offset = Array.from(value).slice(0, middle(value)).join("").length;
  return {
    value,
    saved: [saved("update v1", state), saved("update v2", Y.encodeStateAsUpdateV2(author))],
    // Yjs counts UTF-16 code units.
    deleted: { unit: "code units", count: [...deleteSet.clients.values()].flat().reduce((sum, item) => sum + item.len, 0) },
    localInsert(iterations: number): number {
      const doc = restore(), updates: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => { updates.push(update); });
      const text = doc.getText("body");
      const start = performance.now();
      for (let index = 0; index < iterations; index++) text.insert(offset, "y");
      const elapsed = performance.now() - start;
      assert.equal(updates.length, iterations);
      return elapsed / iterations;
    },
    remoteReplace(iterations: number): number {
      const writer = restore(), reader = restore(), updates: Uint8Array[] = [];
      writer.on("update", (update: Uint8Array) => { updates.push(update); });
      const text = writer.getText("body");
      // The code point at the middle may be an emoji: delete its whole width.
      const width = Array.from(value)[middle(value)]!.length;
      for (let index = 0; index < iterations; index++) {
        writer.transact(() => { text.delete(offset, index === 0 ? width : 1); text.insert(offset, "R"); });
      }
      const start = performance.now();
      for (const update of updates) Y.applyUpdate(reader, update);
      const elapsed = performance.now() - start;
      assert.equal(reader.getText("body").toJSON(), text.toJSON());
      return elapsed / iterations;
    },
    restore(): number {
      const start = performance.now();
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      const elapsed = performance.now() - start;
      assert.equal(doc.getText("body").toJSON(), value);
      return elapsed;
    },
    retainedHeap(): number {
      collect();
      const baseline = process.memoryUsage().heapUsed;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      collect();
      const retained = process.memoryUsage().heapUsed - baseline;
      assert.equal(doc.getText("body").toJSON(), value);
      return retained;
    },
  };
}

export async function yjsWorker(library: YjsLibrary, size: number, scenario: YjsScenario, smoke: boolean): Promise<YjsResult> {
  const config = yjsSettings(smoke);
  const fixture = library === "articollab"
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The built self-package has the API checked against source types.
    ? articollab(await import(import.meta.resolve("@articollab/core")) as Api, size)
    : yjs(await import("yjs"), size);
  const { inserts, deletes, value } = fragmentedEdits(size);
  // Each library deleted exactly what the edits deleted, counted in its own units.
  const deletedCodeUnits = inserts.reduce((sum, insert) => sum + insert.value.length, 0) - value.length;
  assert.equal(fixture.deleted.count, fixture.deleted.unit === "code points" ? deletes.length : deletedCodeUnits,
    `${library} deleted what the edits deleted`);
  const once = scenario === "restore" || scenario === "retained-heap";
  const operationsPerSample = once ? 1 : config.iterations;
  const trials: Record<YjsScenario, () => number> = {
    "local-insert": () => fixture.localInsert(operationsPerSample),
    "remote-replace": () => fixture.remoteReplace(operationsPerSample),
    restore: () => fixture.restore(),
    "retained-heap": () => fixture.retainedHeap(),
  };
  const trial = trials[scenario];
  for (let index = 0; index < config.warmups; index++) trial();
  const samples = Array.from({ length: config.samples }, trial);
  assert.ok(samples.every((sample) => Number.isFinite(sample) && (scenario === "retained-heap" || sample >= 0)));
  return { library, size, scenario, unit: scenario === "retained-heap" ? "bytes" : "ms/op", operationsPerSample,
    ...summary(samples), fixture: { textSha256: sha256(fixture.value), visibleCodePoints: Array.from(fixture.value).length, deletedCodePoints: deletes.length },
    saved: fixture.saved };
}
