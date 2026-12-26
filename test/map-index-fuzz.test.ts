// Random Map edits, actions and undo from three writers that go offline and come back. Whenever a
// writer or a server check reads an index, it must equal one computed from scratch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineDocument, defineIndex, map,
  type ClientBatch, type DocumentOperation, type MapCollection, type MapIndex,
} from "@articollab/core";
import { fuzzSeeds, seededRandom } from "./random.ts";

type Item = { readonly group: string; readonly rank: number; readonly tags: string[] };
const Doc = defineDocument({ items: map<Item>() });
type Shape = typeof Doc.definition;
const GROUPS = ["a", "b", "c"], TAGS = ["x", "y", "z"];

const byGroup = defineIndex<Item>({ by: (item) => item.group, order: (item) => item.rank });
const byTag = defineIndex<Item>({ by: (item) => item.tags, compare: (left, right) => right.rank - left.rank });
const byBoth = defineIndex<Item>({ by: (item) => item.rank === 0 ? undefined : item.group });

function expected(items: MapCollection<Item>, belongs: (item: Item) => boolean, order: (left: Item, right: Item) => number) {
  // Entries come sorted by key, and sort() is stable.
  return [...items].filter(([, item]) => belongs(item)).sort((left, right) => order(left[1], right[1])).map(([key]) => key);
}

function verify(items: MapCollection<Item>, seed: number) {
  const same = (index: MapIndex<Item>, name: string, keys: string[]) => {
    assert.deepEqual(items.group(index, name), keys, `seed ${seed}, group ${name}`);
  };
  for (const name of GROUPS) {
    same(byGroup, name, expected(items, (item) => item.group === name, (left, right) => left.rank - right.rank));
    same(byBoth, name, expected(items, (item) => item.group === name && item.rank !== 0, () => 0));
  }
  for (const tag of TAGS) same(byTag, tag, expected(items, (item) => item.tags.includes(tag), (left, right) => right.rank - left.rank));
}

function run(seed: number, steps: number, size: number) {
  const pick = seededRandom(seed);
  const item = (): Item => ({ group: GROUPS[pick(3)]!, rank: pick(6), tags: TAGS.filter(() => pick(3) === 0) });
  let checked = 0, refused = 0;
  const server = createServer(Doc, { checks: { some: { paths: ["items"], test({ before, after, reject }) {
    if (pick(3) === 0) verify(before.items, seed);
    if (pick(2) === 0) { verify(after.items, seed); checked++; }
    if (pick(8) === 0) { refused++; reject(); }
  } } } });
  server.write((draft) => { for (let at = 0; at < size; at++) draft.items.set(`k${at}`, item()); });
  const writers = ["ann", "bo", "cy"].map(() => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { outbox.push(batch); } });
    return { doc, outbox, undo: createUndoManager(doc, { captureTimeout: 0 }) };
  });
  const sync = ({ doc, outbox }: typeof writers[number]) => {
    for (const batch of outbox.splice(0, 1 + pick(4))) server.receive(batch);
    for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq) ?? []) doc.receive(commit);
  };
  const edit = (items: MapCollection<Item>) => {
    const key = `k${pick(size + 4)}`, kind = pick(10);
    if (kind < 3) items.set(key, item());
    else if (kind < 5) items.delete(key);
    else if (kind < 7) items.update(key, { rank: pick(6) });
    else if (kind < 9) items.update(key, { group: GROUPS[pick(3)]! });
    else items.update(key, { tags: item().tags });
  };
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(3)]!, kind = pick(12);
    if (kind < 6) edit(writer.doc.state.items);
    else if (kind < 7) writer.doc.transact(() => { for (let count = pick(size); count >= 0; count--) edit(writer.doc.state.items); });
    else if (kind < 9) sync(writer);
    else if (kind < 10) writer.undo.undo();
    else if (kind < 11) writer.undo.redo();
    if (pick(3) === 0) verify(writer.doc.state.items, seed);
  }
  while (writers.some(({ outbox }) => outbox.length > 0)) writers.forEach(sync);
  writers.forEach(sync);
  for (const { doc } of writers) {
    verify(doc.state.items, seed);
    assert.deepEqual(doc.state.items.toObject(), server.snapshot().data.items);
  }
  return { checked, refused };
}

describe("Map group(), random edits", () => {
  let checked = 0, refused = 0;
  for (const seed of fuzzSeeds(150)) it(`equals an index computed from scratch in every version read seed=${seed}`, () => {
    const result = run(seed, 80, seed % 3 === 0 ? 120 : 8);
    checked += result.checked;
    refused += result.refused;
  });

  it("read many versions and refused some batches along the way", () => {
    assert.ok(checked > 1_000 && refused > 200, `${checked} checked, ${refused} refused`);
  });
});
