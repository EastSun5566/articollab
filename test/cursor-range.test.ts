import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeCursorRange, defineDocument, map, text, WireDecodeError,
  type ClientBatch, type CursorRange, type DocumentOperation,
} from "@articollab/core";
import { RuntimeText } from "../packages/core/dist/text.js";

// A range is a JSON value, so a Map can hold one, as comment threads do.
const Note = defineDocument({ body: text(), threads: map<{ readonly range: CursorRange; readonly note: string }>() });
type Shape = typeof Note.definition;

function network() {
  const server = createServer(Note);
  const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
  const writer = () => {
    const doc = createClient(Note, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    let seen = 0;
    return { doc, receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } } };
  };
  const a = writer(), b = writer();
  const deliver = () => { for (const batch of outbox.splice(0)) server.receive(batch); a.receive(); b.receive(); };
  return { a: a.doc, b: b.doc, deliver };
}

/** The text a range covers now, or undefined while it cannot be placed. */
function covered(body: { rangeIndex(range: CursorRange): { index: number; count: number } | undefined; values(): Iterable<string> }, range: CursorRange) {
  const place = body.rangeIndex(range);
  return place === undefined ? undefined : [...body.values()].slice(place.index, place.index + place.count).join("");
}

describe("Text ranges", () => {
  it("keeps text inserted at its edges outside and text inserted inside it", () => {
    const { a } = network();
    a.state.body.insert(0, "Hello world");
    const range = a.state.body.rangeAt(6, 5); // "world"
    assert.deepEqual(a.state.body.rangeIndex(range), { index: 6, count: 5 });
    a.state.body.insert(6, "big ");
    a.state.body.insert(15, "!");
    assert.equal(covered(a.state.body, range), "world", "edges stay outside");
    a.state.body.insert(12, "---");
    assert.equal(covered(a.state.body, range), "wo---rld", "inside joins it");
    assert.equal(a.state.body.toString(), "Hello big wo---rld!");
  });

  it("shrinks when part of it is deleted and is empty once all of it is", () => {
    const { a } = network();
    a.state.body.insert(0, "abcXYZdef");
    const range = a.state.body.rangeAt(3, 3);
    a.state.body.delete(3, 1);
    assert.equal(covered(a.state.body, range), "YZ");
    a.state.body.delete(4, 1);
    assert.equal(covered(a.state.body, range), "Y");
    a.state.body.delete(3, 1);
    assert.deepEqual(a.state.body.rangeIndex(range), { index: 3, count: 0 });
    a.state.body.insert(3, "new");
    assert.equal(a.state.body.rangeIndex(range)?.count, 0, "text typed where it was is not part of it");
  });

  it("stays empty when undo inserts its text again, with new identities", () => {
    const { a } = network();
    a.state.body.insert(0, "keep this");
    const history = createUndoManager(a, { captureTimeout: 0 });
    const range = a.state.body.rangeAt(5, 4);
    a.state.body.delete(5, 4);
    history.undo();
    assert.equal(a.state.body.toString(), "keep this");
    assert.equal(a.state.body.rangeIndex(range)?.count, 0);
  });

  it("is undefined until both ends reach another writer, then follows its edits", () => {
    const { a, b, deliver } = network();
    a.state.body.insert(0, "one two");
    deliver();
    a.state.body.insert(7, " three");
    const range = JSON.parse(JSON.stringify(a.state.body.rangeAt(4, 9))) as unknown; // "two three"
    const decoded = decodeCursorRange(range);
    assert.equal(b.state.body.rangeIndex(decoded), undefined, "three has not arrived");
    deliver();
    b.state.body.insert(0, ">> ");
    b.state.body.delete(7, 4); // " two" goes; "three" stays.
    deliver();
    assert.equal(covered(a.state.body, decoded), "three");
    assert.equal(covered(b.state.body, decoded), "three");
  });

  it("is stored in a Map and read back by another writer", () => {
    const { a, b, deliver } = network();
    a.state.body.insert(0, "Hello world");
    a.state.threads.set("t1", { range: a.state.body.rangeAt(6, 5), note: "Which world?" });
    deliver();
    const stored = b.state.threads.get("t1")!;
    assert.equal(covered(b.state.body, stored.range), "world");
  });

  it("checks its arguments and decodes only exact ranges", () => {
    const { a } = network();
    a.state.body.insert(0, "abc");
    assert.deepEqual(a.state.body.rangeIndex(a.state.body.rangeAt(1, 0)), { index: 1, count: 0 });
    assert.deepEqual(a.state.body.rangeIndex(a.state.body.rangeAt(0, 3)), { index: 0, count: 3 });
    assert.throws(() => a.state.body.rangeAt(2, 2), RangeError);
    assert.throws(() => a.state.body.rangeAt(-1, 1), RangeError);
    // @ts-expect-error A count is a number.
    assert.throws(() => a.state.body.rangeAt(0, "1"), TypeError);
    // @ts-expect-error A range is an object.
    assert.throws(() => a.state.body.rangeIndex(null), TypeError);
    const range = a.state.body.rangeAt(0, 1);
    assert.ok(Object.isFrozen(range));
    assert.throws(() => decodeCursorRange({ ...range, extra: 1 }), WireDecodeError);
    assert.throws(() => decodeCursorRange({ from: range.from }), WireDecodeError);
    assert.throws(() => decodeCursorRange({ from: range.from, to: { anchor: null, bind: "up" } }), WireDecodeError);
    assert.deepEqual(decodeCursorRange(JSON.parse(JSON.stringify(range))), range);
  });

  it("always covers the visible elements between its first and last, under random edits", () => {
    for (const seed of [1, 7, 42, 2026]) {
      let state = seed;
      const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
      const { a, b, deliver } = network();
      a.state.body.insert(0, "abcdefghijklmnop");
      deliver();
      const ranges: { range: CursorRange; elements: Set<string> }[] = [];
      // Each element is a unique letter-number pair, so the model can follow it by value.
      let made = 0;
      for (let step = 0; step < 300; step++) {
        const doc = pick(2) === 0 ? a : b, body = doc.state.body;
        const choice = pick(5);
        if (choice === 0 && body.length > 0) {
          const at = pick(body.length), count = 1 + pick(Math.min(5, body.length - at));
          ranges.push({ range: body.rangeAt(at, count), elements: new Set() });
        } else if (choice <= 2) {
          body.insert(pick(body.length + 1), String.fromCodePoint(0x4e00 + made++));
        } else if (body.length > 0) {
          const at = pick(body.length);
          body.delete(at, 1 + pick(Math.min(3, body.length - at)));
        }
        if (pick(3) === 0) deliver();
      }
      deliver();
      // The model: an element is inside a range when it sits between the range's ends in A's
      // order of all known elements, the deleted ones included.
      const body: unknown = a.state.body;
      assert.ok(body instanceof RuntimeText);
      const known = body.state;
      for (const { range } of ranges) {
        const place: { index: number; count: number } | undefined = a.state.body.rangeIndex(range);
        assert.ok(place !== undefined, `seed ${seed}: both ends are known after delivery`);
        assert.deepEqual(b.state.body.rangeIndex(range), place, `seed ${seed}: both writers agree`);
        const first = range.from.anchor!, last = range.to.anchor!;
        const low = known.knownIndexOf(first), high = known.knownIndexOf(last);
        let expected = 0;
        for (let index = 0; index < known.length; index++) {
          const at = known.knownIndexOf(known.idAt(index));
          if (at >= low && at <= high) expected++;
        }
        assert.equal(place.count, expected, `seed ${seed}: the count of visible elements between the ends`);
      }
    }
  });
});
