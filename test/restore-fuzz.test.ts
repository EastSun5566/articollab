import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, counterMap, createClient, createServer, decodeSnapshot, defineDocument, list, map, restoreSnapshot, text, value,
  type ClientBatch, type ClientDocument, type DocumentOperation,
} from "@articollab/core";

const Board = defineDocument({
  title: value(""),
  likes: counter(),
  votes: counterMap(),
  tags: map<string>(),
  items: list<{ readonly name: string }>(),
  body: text({
    marks: { bold: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {} },
    embeds: { image: {} },
  }),
});
type Shape = typeof Board.definition;
type Doc = ClientDocument<Shape>;

/** Everything a reader can see, as JSON. */
function visible(doc: Doc): string {
  const { title, likes, votes, tags, items, body } = doc.state;
  return JSON.stringify({
    title: title.value, likes: likes.value, votes: votes.toObject(),
    tags: [...tags.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
    items: items.toArray(), body: body.toDelta(), blocks: body.blocks().map(({ attributes }) => attributes),
  });
}

function run(seed: number, steps: number) {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const server = createServer(Board);
  const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
  const writers = [0, 1].map(() => {
    const doc = createClient(Board, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    let seen = 0;
    return { doc, receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } } };
  });
  const deliver = () => { for (const batch of outbox.splice(0)) server.receive(batch); for (const writer of writers) writer.receive(); };
  const words = ["a", "bc", "😀", "\n", "中文", " "];
  /** One random edit by `doc`. */
  function edit(doc: Doc) {
    const { title, likes, votes, tags, items, body } = doc.state;
    switch (pick(12)) {
      case 0: title.value = words[pick(words.length)]!; break;
      case 1: likes.add(pick(5) - 2 || 1); break;
      case 2: votes.add(["x", "y", "z"][pick(3)]!, pick(5) - 2 || 1); break;
      case 3: if (pick(3) === 0) tags.delete(["p", "q", "r"][pick(3)]!); else tags.set(["p", "q", "r"][pick(3)]!, words[pick(words.length)]!); break;
      case 4: items.insert(pick(items.length + 1), { name: words[pick(words.length)]! }); break;
      case 5: if (items.length > 0) items.delete(pick(items.length)); break;
      case 6: if (items.length > 1) items.move(pick(items.length), pick(items.length)); break;
      case 7: if (items.length > 0) items.set(pick(items.length), { name: "set " + String(pick(9)) }); break;
      case 8: body.insert(pick(body.length + 1), words[pick(words.length)]!); break;
      case 9: if (body.length > 0) { const at = pick(body.length); body.delete(at, 1 + pick(Math.min(3, body.length - at))); } break;
      case 10: {
        if (body.length === 0) { body.insertEmbed(0, "image", "a.png"); break; }
        const at = pick(body.length), count = 1 + pick(Math.min(4, body.length - at));
        const choice = pick(5);
        if (choice === 0) body.format(at, count, "bold", pick(2) === 0 ? true : null);
        else if (choice === 1) body.format(at, count, "link", pick(2) === 0 ? "https://example.com/" + String(pick(3)) : null);
        else if (choice === 2) body.formatBlocks(at, 0, "heading", pick(2) === 0 ? 1 + pick(2) : null);
        else if (choice === 3) body.formatBlocks(at, count, "list", pick(2) === 0 ? "bullet" : null);
        else body.insertEmbed(at, "image", `${String(pick(9))}.png`);
        break;
      }
      default: {
        for (let index = 0; index < body.length; index++) {
          if (body.embedAt(index) !== undefined) { body.setEmbed(index, `${String(pick(9))}-new.png`); break; }
        }
      }
    }
  }
  const randomEdits = (count: number) => {
    for (let step = 0; step < count; step++) {
      const writer = writers[pick(2)]!;
      edit(writer.doc);
      if (pick(4) === 0) deliver();
    }
    deliver();
  };

  for (let round = 0; round < steps; round++) {
    randomEdits(5 + pick(30));
    const version = server.snapshot();
    const expected = visible(createClient(Board, { clientId: "version", snapshot: version, onBatch() {} }));
    // Read back from JSON, as a store gives it, the snapshot restores the same state and saves the same snapshot.
    const stored = createClient(Board, { clientId: "stored", snapshot: decodeSnapshot(Board, JSON.parse(JSON.stringify(version))), onBatch() {} });
    assert.equal(visible(stored), expected, `seed ${seed} round ${round}: restored from JSON`);
    assert.equal(JSON.stringify(stored.checkpoint().snapshot), JSON.stringify(version), `seed ${seed} round ${round}: saved again`);
    randomEdits(pick(40));
    const [a, b] = writers;
    const before = outbox.length;
    restoreSnapshot(a!.doc, version);
    assert.equal(visible(a!.doc), expected, `seed ${seed} round ${round}: the restoring writer`);
    deliver();
    assert.equal(visible(a!.doc), expected, `seed ${seed} round ${round}: after the commit`);
    assert.equal(visible(b!.doc), expected, `seed ${seed} round ${round}: the other writer`);
    // Restoring again changes nothing.
    restoreSnapshot(a!.doc, version);
    assert.equal(outbox.length, 0, `seed ${seed} round ${round}: a second restore sends nothing (${before})`);
  }
}

// More seeds locally with RESTORE_FUZZ_SEEDS=300.
const count = Number(process.env.RESTORE_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 42, 2026];

describe("restoring snapshots under random edits", () => {
  for (const seed of seeds) it(`reads as the snapshot after restoring, on every writer, for seed ${seed}`, () => { run(seed, 20); });
});
