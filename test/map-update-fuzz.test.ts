// Random Map field updates, expectations, deletes and undo from three writers that go offline and
// come back. Every writer must end with the server's document, every value the server holds must
// pass the payload schema, and some batches must be rejected along the way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineDocument, list, map, PayloadValidationError,
  type ClientBatch, type DocumentOperation, type PayloadSchema,
} from "@articollab/core";

type Card = { title: string; column: "todo" | "done"; owner: string | null; note?: string };

function isCard(input: unknown): input is Card {
  if (typeof input !== "object" || input === null) return false;
  const { title, column, owner, note } = { title: undefined, column: undefined, owner: undefined, note: undefined, ...input };
  // A done card needs an owner: a rule across two fields.
  return typeof title === "string" && (column === "todo" || column === "done") &&
    (owner === null || typeof owner === "string") && (note === undefined || typeof note === "string") &&
    (column === "todo" || typeof owner === "string");
}

const cardSchema: PayloadSchema<Card> = { "~standard": { version: 1, vendor: "test",
  validate: (input) => isCard(input) ? { value: input } : { issues: [{ message: "Not a valid card" }] } } };
const Board = defineDocument({ cards: map(cardSchema), log: list<string>() });
type Shape = typeof Board.definition;

const visible = (doc: { readonly state: { readonly cards: { toObject(): unknown }; readonly log: { toArray(): unknown } } }) =>
  JSON.stringify([doc.state.cards.toObject(), doc.state.log.toArray()]);

async function run(seed: number, steps: number) {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const server = createServer(Board);
  const outcomes: Promise<string>[] = [];
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) {
      outbox.push(batch);
      outcomes.push(doc.settled(batch).then(({ status }) => status));
    } });
    return {
      name, doc, outbox, online: true, history: createUndoManager(doc, { captureTimeout: 0 }),
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      /** Sends some batches, catching up before each, as the sync client does. */
      send() {
        for (const batch of outbox.splice(0, 1 + pick(outbox.length))) {
          this.receive();
          // A batch that builds on one the server rejected, such as a log entry after a rejected
          // claim's, cannot apply: the app rejects it, as with rejectPending().
          if (doc.replayConflict?.batch.seq === batch.seq) server.reject(batch);
          else server.receive(batch);
        }
      },
    };
  });
  const keys = ["a", "b", "c"];
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    // A blocked writer cannot edit until it rejects the batch that no longer applies.
    if (writer.doc.replayConflict !== null) { writer.send(); continue; }
    const { cards, log } = writer.doc.state;
    const key = keys[pick(keys.length)]!;
    try {
      switch (pick(10)) {
        case 0: cards.set(key, { title: `t${pick(9)}`, column: "todo", owner: null }); break;
        case 1: if (pick(3) === 0) cards.delete(key); break;
        case 2: cards.update(key, { title: `t${pick(9)}` }); break;
        case 3: cards.update(key, pick(2) === 0 ? { note: `n${pick(9)}` } : { note: undefined }); break;
        case 4: cards.update(key, { column: pick(2) === 0 ? "todo" : "done" }); break;
        case 5: cards.update(key, { owner: pick(3) === 0 ? null : writer.name }); break;
        case 6:
          // Claim a card, and log it in the same batch: both land or neither does.
          writer.doc.transact(() => {
            if (cards.update(key, { owner: writer.name }, { expect: { owner: null } })) log.push(`${writer.name}:${key}`);
          });
          break;
        case 7: writer.history.undo(); break;
        case 8: writer.history.redo(); break;
        default: writer.online = !writer.online;
      }
    } catch (error) {
      // A field change that the schema refuses here, such as "done" without an owner.
      if (!(error instanceof PayloadValidationError)) throw error;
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
  for (const writer of writers) {
    assert.equal(visible(writer.doc), expected, `seed ${seed}: ${writer.name} converges`);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0, `seed ${seed}: ${writer.name} has nothing pending`);
  }
  for (const [key, card] of reader.state.cards) assert.ok(isCard(card), `seed ${seed}: card ${key} passes the schema`);
  // A claim and its log entry land together or not at all. (A redo logs again without a claim.)
  for (const commit of server.commitsSince(0)!) {
    const claimed = commit.operations.some((operation) => operation.type === "map/update" && operation.expect !== undefined);
    const logged = commit.operations.some((operation) => operation.type === "list/insert");
    if (claimed) assert.ok(logged, `seed ${seed}: commit ${commit.serverSeq} claims with its log entry`);
  }
  const statuses = await Promise.all(outcomes);
  return { rejected: statuses.filter((status) => status === "rejected").length, batches: statuses.length };
}

// More seeds locally with MAP_UPDATE_FUZZ_SEEDS=200.
const count = Number(process.env.MAP_UPDATE_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 42, 2026];

describe("Map field updates under random concurrent edits", () => {
  it("converge every writer to the server, keep every value valid and reject some batches", async () => {
    let rejected = 0, batches = 0;
    for (const seed of seeds) { const result = await run(seed, 300); rejected += result.rejected; batches += result.batches; }
    assert.ok(rejected > 0, `some batches were rejected (${rejected} of ${batches})`);
    assert.ok(rejected < batches / 2, `most batches applied (${rejected} rejected of ${batches})`);
  });
});
