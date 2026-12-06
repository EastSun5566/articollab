import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, defineDocument, list, text, value,
  type ClientBatch, type ClientDocument, type DocumentOperation,
} from "@articollab/core";

const Note = defineDocument({ title: value(""), items: list<string>(), body: text({ marks: { bold: { expand: "after" } } }) });
type Shape = typeof Note.definition;
type Doc = ClientDocument<Shape>;

const visible = (doc: Doc) => JSON.stringify([doc.state.title.value, doc.state.items.toArray(), doc.state.body.toDelta()]);

async function run(seed: number, steps: number) {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  // Short history, so writers that are away often come back past it.
  const server = createServer(Note, { maxHistory: 1 + pick(4) });
  let rebases = 0;
  const outcomes: Promise<string>[] = [];
  const writers = [0, 1, 2].map(() => {
    const clientId = server.openClient();
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc: Doc = createClient(Note, { clientId, snapshot: server.snapshot(), onBatch(batch) {
      outbox.push(batch);
      outcomes.push(doc.settled(batch).then(({ status }) => status));
    } });
    return {
      clientId, doc, outbox, online: true,
      send() { for (const batch of outbox.splice(0, 1 + pick(outbox.length))) server.receive(batch); },
      receive() {
        const commits = server.commitsSince(doc.checkpoint().snapshot.serverSeq);
        if (commits !== null) { for (const commit of commits) doc.receive(commit); return; }
        // Past history: start again from the server, as connectSync does.
        const session = server.listClients().find((each) => each.clientId === clientId)!;
        doc.rebase(server.snapshot(), session.lastSeq);
        rebases++;
      },
    };
  });
  const words = ["a", "bc", "😀", " ", "中"];
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    const { title, items, body } = writer.doc.state;
    switch (pick(9)) {
      case 0: title.value = words[pick(words.length)]!; break;
      case 1: items.insert(pick(items.length + 1), words[pick(words.length)]!); break;
      case 2: if (items.length > 0) items.delete(pick(items.length)); break;
      case 3: if (items.length > 1) items.move(pick(items.length), pick(items.length)); break;
      case 4: if (items.length > 0) items.set(pick(items.length), "set" + String(pick(9))); break;
      case 5: body.insert(pick(body.length + 1), words[pick(words.length)]!); break;
      case 6: if (body.length > 0) { const at = pick(body.length); body.delete(at, 1 + pick(Math.min(3, body.length - at))); } break;
      case 7: if (body.length > 0) { const at = pick(body.length); body.format(at, 1 + pick(body.length - at), "bold", pick(2) === 0 ? true : null); } break;
      default: writer.online = !writer.online; // Going away or coming back.
    }
    // Online writers talk to the server now and then; one away may still get a batch out.
    for (const each of writers) {
      if (each.online && pick(3) === 0) { each.send(); each.receive(); }
      else if (!each.online && pick(8) === 0) each.send();
    }
  }
  // Everyone comes back: send everything, and catch up or rebase until all are current.
  for (let round = 0; round < 3; round++) {
    for (const writer of writers) { while (writer.outbox.length > 0) writer.send(); writer.receive(); }
  }
  const expected = visible(createClient(Note, { clientId: "check", snapshot: server.snapshot(), onBatch() {} }));
  for (const writer of writers) {
    assert.equal(visible(writer.doc), expected, `seed ${seed}: ${writer.clientId} converges`);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0, `seed ${seed}: ${writer.clientId} has nothing pending`);
    // Every batch it made reached the server once, in order: server.receive throws on a gap or repeat.
    const session = server.listClients().find((each) => each.clientId === writer.clientId)!;
    assert.equal(session.lastSeq, writer.doc.checkpoint().lastLocalSeq, `seed ${seed}: ${writer.clientId} sent every batch`);
  }
  // Every batch settles: acknowledged ones with what the server did, dropped ones as unknown.
  const statuses = await Promise.race([Promise.all(outcomes), new Promise<null>((done) => { setTimeout(done, 1000, null); })]);
  assert.ok(statuses !== null, `seed ${seed}: every batch settles`);
  return { rebases, unknown: statuses.filter((status) => status === "unknown").length };
}

// More seeds locally with REBASE_FUZZ_SEEDS=200.
const count = Number(process.env.REBASE_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 42, 2026];

describe("rebasing after history gaps under random edits", () => {
  it("converges every writer to the server, with every batch applied once and settled", async () => {
    let rebases = 0, unknown = 0;
    for (const seed of seeds) { const result = await run(seed, 200); rebases += result.rebases; unknown += result.unknown; }
    assert.ok(rebases > seeds.length, `writers came back past history (${rebases} rebases)`);
    assert.ok(unknown > 0, `some batches were dropped by a rebase (${unknown})`);
  });
});
