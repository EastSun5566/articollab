// Random Map sets, updates and deletes from three writers that go offline and come back, under the
// policy that merges sets (concurrent.mergeMapSets), with server restarts from checkpoints between
// them. Every writer must end with the server's document. Where each writer sets whole values but
// changes only its own field, no writer's last value may be lost, and the shared title is one
// writer's last.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeServerCheckpoint, defineDocument, map,
  type ClientBatch, type DocumentOperation, type ServerResolver,
} from "@articollab/core";

const Board = defineDocument({ cards: map<Readonly<Record<string, string>>>() });
type Shape = typeof Board.definition;
const merge: ServerResolver<Shape> = ({ batch, concurrent }) => concurrent?.mergeMapSets("cards", batch.operations) ?? batch.operations;

const visible = (doc: { readonly state: { readonly cards: { toObject(): unknown } } }) => JSON.stringify(doc.state.cards.toObject());

/** "own": writers only change their own field and "title", by set or update, of keys that all exist. */
function run(seed: number, steps: number, mode: "own" | "all") {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  let server = createServer(Board, { resolve: merge });
  const keys = ["a", "b", "c"];
  server.write((cards) => { for (const key of keys) cards.cards.set(key, { title: "t" }); });
  // The last value each writer gave its own field of each key.
  const last = new Map<string, { key: string; name: string; value: string }>();
  // The last title each writer set for each key.
  const titles = new Map<string, Map<string, string>>(keys.map((key) => [key, new Map()]));
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return {
      name, doc, outbox, online: true, history: createUndoManager(doc, { captureTimeout: 0 }),
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      send() {
        for (const batch of outbox.splice(0, 1 + pick(outbox.length))) {
          this.receive();
          if (doc.replayConflict?.batch.seq === batch.seq) server.reject(batch);
          else server.receive(batch);
        }
      },
    };
  });
  for (const writer of writers) writer.receive();
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    if (writer.doc.replayConflict !== null) { writer.send(); continue; }
    const { cards } = writer.doc.state;
    const key = keys[pick(keys.length)]!;
    const value = `${writer.name}${step}`;
    const own = mode === "own" ? 6 : 9;
    switch (pick(own + 1)) {
      case 0: case 1: {
        // Set the whole value as this writer has it, with its own field changed.
        const current = cards.get(key);
        if (current !== undefined || mode === "all") {
          cards.set(key, { ...current, [writer.name]: value });
          if (mode === "own") last.set(`${key}/${writer.name}`, { key, name: writer.name, value });
        }
        break;
      }
      case 2:
        if (cards.update(key, { [writer.name]: value }) && mode === "own") last.set(`${key}/${writer.name}`, { key, name: writer.name, value });
        break;
      case 3: {
        const current = cards.get(key);
        if (current !== undefined) {
          cards.set(key, { ...current, title: `t${step}` });
          titles.get(key)!.set(writer.name, `t${step}`);
        }
        break;
      }
      case 4: {
        // A set that changes nothing, as a form saved again does.
        const current = cards.get(key);
        if (current !== undefined) cards.set(key, current);
        break;
      }
      case 5: if (pick(20) === 0) server = restart(server); break;
      case 7: if (pick(3) === 0) cards.delete(key); break;
      case 8: if (pick(2) === 0) writer.history.undo(); else writer.history.redo(); break;
      default: writer.online = !writer.online;
    }
    for (const each of writers) {
      if (each.online && pick(3) === 0) { each.send(); each.receive(); }
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const writer of writers) { while (writer.outbox.length > 0) writer.send(); writer.receive(); }
  }
  const reader = createClient(Board, { clientId: "check", snapshot: server.snapshot(), onBatch() {} });
  const expected = visible(reader);
  for (const writer of writers) assert.equal(visible(writer.doc), expected, `seed ${seed}: ${writer.name} converges`);
  if (mode === "own") {
    for (const { key, name, value } of last.values()) {
      assert.equal(reader.state.cards.get(key)?.[name], value, `seed ${seed}: ${name}'s last value of ${key} is kept`);
    }
    // A set that does not change the title never takes it back to an older one.
    for (const [key, byWriter] of titles) {
      const title = reader.state.cards.get(key)?.title;
      assert.ok(byWriter.size === 0 ? title === "t" : [...byWriter.values()].includes(title!), `seed ${seed}: the title of ${key} is a writer's last, ${title}`);
    }
  }
  return last.size;
}

/** The server restarted from its checkpoint, as JSON. */
function restart(server: ReturnType<typeof createServer<Shape>>) {
  return createServer(Board, { resolve: merge, checkpoint: decodeServerCheckpoint(Board, JSON.parse(JSON.stringify(server.checkpoint()))) });
}

// More seeds locally with MAP_MERGE_FUZZ_SEEDS=200.
const count = Number(process.env.MAP_MERGE_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 42, 2026];

describe("Map sets merged under random concurrent edits", () => {
  it("keep each writer's last value of its own field", () => {
    for (const seed of seeds) assert.ok(run(seed, 300, "own") > 0);
  });

  it("converge every writer to the server with deletes, undo and redo", () => {
    for (const seed of seeds) run(seed, 300, "all");
  });
});
