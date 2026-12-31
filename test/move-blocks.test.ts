import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeClientBatch, decodeServerCommit, defineDocument, text,
  type ClientBatch, type ClientDocument, type DocumentOperation, type TextCopyRange,
} from "@articollab/core";
import { seededRandom } from "./random.ts";

const Doc = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, link: { expand: "none" }, ["__proto__"]: { expand: "none" } },
    blocks: { heading: {}, list: {}, constructor: {} },
    embeds: { image: {} },
  }),
});
type Shape = typeof Doc.definition;

/** Each paragraph as its attributes and its characters with their marks, line breaks left out. */
function paragraphs(doc: ClientDocument<Shape>) {
  const body = doc.state.body;
  return body.blocks().map((block) => ({
    attributes: block.attributes,
    content: body.toDelta(block.index, block.length).flatMap((op) =>
      (typeof op.insert === "string" ? Array.from(op.insert) : [op.insert]).map((insert) => ({ insert, attributes: op.attributes ?? {} }))),
  }));
}

/** A document of `count` paragraphs, some empty, with marks across paragraphs, attributes and embeds. */
function build(seed: number, count: number, onBatch: (batch: ClientBatch<DocumentOperation<Shape>>) => void = () => {}) {
  const pick = seededRandom(seed);
  const doc = createClient(Doc, { clientId: "client-1", onBatch });
  const body = doc.state.body;
  doc.transact(() => {
    for (let paragraph = 0; paragraph < count; paragraph++) {
      if (paragraph > 0) body.insert(body.length, "\n");
      const length = pick(4);
      for (let index = 0; index < length; index++) {
        if (pick(5) === 0) body.insertEmbed(body.length, "image", `${String(pick(9))}.png`);
        else body.insert(body.length, ["a", "b", "😀", "中"][pick(4)]!);
      }
    }
    body.blocks().forEach((block) => {
      if (pick(2) === 0) body.formatBlocks(block.index, 0, "heading", 1 + pick(3));
      if (pick(3) === 0) body.formatBlocks(block.index, 0, "list", "bullet");
    });
    for (let mark = 0; mark < 3 && body.length > 0; mark++) {
      const at = pick(body.length), length = 1 + pick(body.length - at);
      if (pick(2) === 0) body.format(at, length, "bold", true);
      else body.format(at, length, "link", `https://example.com/${String(pick(3))}`);
    }
  });
  return doc;
}

describe("Text moveBlocks", () => {
  for (const change of ["heading", "bold", "image"]) {
    for (const order of ["before", "after"]) {
      it(`undoes and redoes the ${change} edit made ${order} a move in the same transaction`, () => {
        for (const count of [2, 3, 4]) {
          for (let from = 0; from < count; from++) for (let to = 0; to <= count; to++) {
            if (to === from || to === from + 1) continue;
            for (let paragraph = 0; paragraph < count; paragraph++) {
              const doc = createClient(Doc, { clientId: "writer", onBatch() {} }), { body } = doc.state;
              body.insert(0, Array.from("ABCD".slice(0, count)).join("\n"));
              if (change === "image") {
                for (let i = count - 1; i >= 0; i--) body.insertEmbed(body.blocks()[i]!.index, "image", "old.png");
              }
              const before = paragraphs(doc);
              const history = createUndoManager(doc, { captureTimeout: 0 });
              const edit = () => {
                const index = body.blocks()[paragraph]!.index;
                if (change === "heading") body.formatBlocks(index, 0, "heading", 1);
                else if (change === "bold") body.format(index, 1, "bold", true);
                else body.setEmbed(index, "new.png");
              };
              doc.transact(() => {
                if (order === "before") edit();
                body.moveBlocks(from, 1, to);
                if (order === "after") edit();
              });
              const after = paragraphs(doc), name = JSON.stringify({ count, from, to, paragraph });
              for (const [direction, expected] of [["undo", before], ["redo", after], ["undo", before]] as const) {
                assert.equal(history[direction](), true, name);
                assert.deepEqual(paragraphs(doc), expected, `${direction} ${name}`);
              }
            }
          }
        }
      });
    }
  }

  it("keeps a peer’s changes on a moved paragraph while reverting only the grouped edits", () => {
    const server = createServer(Doc), batches: ClientBatch<DocumentOperation<Shape>>[] = [];
    const connect = () => createClient(Doc, { clientId: server.openClient(), onBatch(batch) { batches.push(batch); } });
    const doc = connect(), peer = connect(), { body } = doc.state;
    const sync = () => {
      for (const batch of batches.splice(0)) {
        const { commit } = server.receive(batch);
        doc.receive(commit);
        peer.receive(commit);
      }
    };
    body.insert(0, "A\nB");
    body.insertEmbed(1, "image", "old.png");
    const history = createUndoManager(doc, { captureTimeout: 0 });
    const end = history.startGroup();
    body.format(0, 1, "bold", true);
    body.format(0, 1, "link", "mine");
    body.formatBlocks(0, 0, "heading", 1);
    body.setEmbed(1, "mine.png");
    body.moveBlocks(0, 1, 2);
    end();
    sync();
    peer.transact(() => {
      peer.state.body.format(2, 1, "link", "theirs");
      peer.state.body.formatBlocks(2, 0, "list", "bullet");
      peer.state.body.setEmbed(3, "theirs.png");
    });
    sync();
    const after = paragraphs(doc);
    assert.equal(history.undo(), true);
    assert.deepEqual(body.attributesAt(0), { link: "theirs" });
    assert.deepEqual(body.blockAt(0), { list: "bullet" });
    assert.deepEqual(body.embedAt(1), { image: "theirs.png" });
    sync();
    assert.deepEqual(paragraphs(peer), paragraphs(doc));
    assert.equal(history.redo(), true);
    sync();
    assert.deepEqual(paragraphs(peer), after);
    assert.deepEqual(paragraphs(doc), after);
  });

  it("is undone and redone exactly, also past empty paragraphs", () => {
    const texts = (count: number): string[][] =>
      count === 0 ? [[]] : texts(count - 1).flatMap((lines) => ["", "ABCD"[count - 1]!].map((line) => [...lines, line]));
    for (const lines of [2, 3, 4].flatMap(texts)) for (const headings of [false, true]) {
      const size = lines.length;
      for (let index = 0; index < size; index++) for (let count = 1; index + count <= size; count++) for (let to = 0; to <= size; to++) {
        if (to >= index && to <= index + count) continue;
        const doc = createClient(Doc, { clientId: "client-1", onBatch() {} }), { body } = doc.state;
        body.insert(0, lines.join("\n"));
        if (headings) body.blocks().forEach((block, at) => { body.formatBlocks(block.index, 0, "heading", at + 1); });
        const undo = createUndoManager(doc), before = paragraphs(doc), name = JSON.stringify({ lines, headings, index, count, to });
        body.moveBlocks(index, count, to);
        const after = paragraphs(doc);
        for (const [direction, wanted] of [["undo", before], ["redo", after], ["undo", before]] as const) {
          assert.equal(undo[direction](), true, name);
          assert.deepEqual(paragraphs(doc), wanted, `${direction} ${name}`);
        }
      }
    }
  });

  it("restores paragraph boundaries through undo, redo and undo after two moves in one transaction", () => {
    for (const size of [3, 4]) {
      const moves: [number, number, number][] = [];
      for (let from = 0; from < size; from++) for (let to = 0; to <= size; to++) {
        if (to !== from && to !== from + 1) moves.push([from, 1, to]);
      }
      for (let mask = 0; mask < 2 ** size; mask++) for (const first of moves) for (const second of moves) {
        const lines = Array.from({ length: size }, (_, i) => (mask & (1 << i)) === 0 ? "" : "ABCD"[i]!);
        const doc = createClient(Doc, { clientId: "client-1", onBatch() {} }), { body } = doc.state;
        const before = lines.join("\n");
        body.insert(0, before);
        const history = createUndoManager(doc, { captureTimeout: 0 });
        doc.transact(() => {
          for (const move of [first, second]) {
            body.moveBlocks(...move);
            const [from, , to] = move;
            const line = lines.splice(from, 1)[0]!;
            lines.splice(to > from ? to - 1 : to, 0, line);
          }
        });
        const after = lines.join("\n");
        assert.equal(body.toString(), after);
        const steps = [["undo", before], ["redo", after], ["undo", before]] as const;
        for (const [direction, expected] of steps) {
          history[direction]();
          assert.equal(body.toString(), expected, JSON.stringify({ before, first, second, direction }));
        }
      }
    }
  });

  it("keeps later typing with an empty paragraph moved twice to become the first", () => {
    const doc = createClient(Doc, { clientId: "client-1", onBatch() {} }), { body } = doc.state;
    body.insert(0, "A\nB\n\nD\nE");
    const history = createUndoManager(doc, { captureTimeout: 0 });
    doc.transact(() => {
      body.moveBlocks(1, 2, 4);
      body.moveBlocks(3, 1, 0);
    });
    history.ignore(() => { body.insert(0, "!"); });
    assert.equal(body.toString(), "!\nA\nD\nB\nE");
    history.undo();
    assert.equal(body.toString(), "A\nB\n!\nD\nE");
    history.redo();
    assert.equal(body.toString(), "!\nA\nD\nB\nE");
  });

  it("moves and restores own formatting keys without copying inherited values", () => {
    const server = createServer(Doc);
    const batches: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), onBatch(batch) { batches.push(batch); } });
    const peer = createClient(Doc, { clientId: server.openClient(), onBatch() {} });
    const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
    const submit = () => {
      assert.equal(batches.length, 1);
      const { commit } = server.receive(decodeClientBatch(Doc, wire(batches.shift())));
      const decoded = decodeServerCommit(Doc, wire(commit));
      doc.receive(decoded);
      peer.receive(decoded);
      return decoded;
    };
    doc.transact(() => {
      doc.state.body.insert(0, "One\nTwo");
      doc.state.body.formatBlocks(0, 0, "constructor", 1);
      doc.state.body.format(4, 3, "__proto__", { level: 2 });
    });
    submit();
    const before = paragraphs(doc);
    const moved = before.toReversed();
    const history = createUndoManager(doc, { captureTimeout: 0 });
    doc.state.body.moveBlocks(1, 1, 0);
    const { operations } = submit();
    assert.ok(operations.some((op) => op.type === "text/block" && op.id === null && op.key === "constructor" && op.value === null));
    assert.deepEqual(paragraphs(peer), moved);
    assert.equal(history.undo(), true);
    submit();
    assert.deepEqual(paragraphs(peer), before);
    assert.equal(history.redo(), true);
    submit();
    assert.deepEqual(paragraphs(peer), moved);
    assert.deepEqual(paragraphs(doc), moved);
  });

  it("moves paragraphs with their text, marks, embeds and attributes, for every index, count and target", () => {
    for (let seed = 1; seed <= 40; seed++) {
      for (let count = 1; count <= 4; count++) {
        for (let index = 0; index < count; index++) {
          for (let moved = 1; index + moved <= count; moved++) {
            for (let to = 0; to <= count; to++) {
              const doc = build(seed, count);
              const before = paragraphs(doc);
              doc.state.body.moveBlocks(index, moved, to);
              const order = [...before.keys()];
              const block = order.splice(index, moved);
              order.splice(to > index ? to - moved : to, 0, ...block);
              const label = `seed ${seed}, ${count} paragraphs, move ${index}+${moved} to ${to}`;
              assert.deepEqual(paragraphs(doc), to >= index && to <= index + moved ? before : order.map((at) => before[at]), label);
            }
          }
        }
      }
    }
  });

  it("moves in one batch that names each copied element, and changes nothing when moved next to itself", () => {
    const batches: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = build(7, 3, (batch) => { batches.push(batch); });
    const body = doc.state.body;
    body.insert(body.length, "\nlast");
    const sent = batches.length;
    for (const [index, count, to] of [[1, 1, 1], [1, 1, 2], [0, 2, 0], [0, 2, 2], [2, 0, 0]] as const) body.moveBlocks(index, count, to);
    assert.equal(batches.length, sent);

    // The element at each index: the anchor of the gap after it, bound to it.
    const idAt = (at: number) => body.cursorAt(at + 1, "left").anchor;
    const old = Array.from(body.toString()), oldIds = Array.from({ length: body.length }, (_, at) => idAt(at));
    body.moveBlocks(3, 1, 0);
    assert.equal(batches.length, sent + 1);
    const operations = batches.at(-1)!.operations;
    assert.equal(operations[0]!.type, "text/delete");
    // Each copied element names the element at the same place in the moved paragraph. The new line
    // break after it, before the old first paragraph, takes the place of the text start.
    const copies = operations.flatMap((operation) => operation.type === "text/insert" || operation.type === "text/embed"
      ? (operation.copyOf ?? []).flatMap((range: TextCopyRange) => Array.from({ length: range.count }, (_, offset) =>
        [{ bunchId: operation.id.bunchId, counter: operation.id.counter + range.offset + offset },
          range.start === null ? null : { bunchId: range.start.bunchId, counter: range.start.counter + offset }] as const))
      : []);
    const lastStart = old.lastIndexOf("\n") + 1;
    assert.deepEqual(copies.map(([, source]) => source), [...oldIds.slice(lastStart), null]);
    assert.deepEqual(copies.map(([copy]) => body.cursorIndex({ anchor: copy, bind: "left" })! - 1), [0, 1, 2, 3, 4]);
    assert.equal(body.toString(), `last\n${old.slice(0, lastStart - 1).join("")}`);
  });

  it("keeps surrogate halves written apart as separate elements, for this writer and another", () => {
    const server = createServer(Doc);
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    const replica = createClient(Doc, { clientId: server.openClient(), onBatch() {} });
    const body = doc.state.body;
    // Each half on its own is an element of its own; together in one insertion they would be one emoji.
    doc.transact(() => {
      body.insert(0, "x\n\ud83dy");
      body.insert(3, "\ude00");
      body.format(2, 3, "bold", true);
    });
    body.moveBlocks(1, 1, 0);
    for (const batch of outbox.splice(0)) {
      const { commit } = server.receive(batch);
      doc.receive(commit);
      replica.receive(commit);
    }
    for (const writer of [doc, replica]) {
      assert.deepEqual(Array.from(writer.state.body), ["\ud83d", "\ude00", "y", "\n", "x"]);
      assert.deepEqual(writer.state.body.toDelta(), [{ insert: "😀y", attributes: { bold: true } }, { insert: "\nx" }]);
    }
  });

  it("undoes and redoes a move as one step", (t) => {
    const doc = build(11, 4);
    const history = createUndoManager(doc);
    t.after(() => { history.destroy(); });
    const before = paragraphs(doc);
    doc.state.body.moveBlocks(0, 2, 4);
    const after = paragraphs(doc);
    assert.notDeepEqual(after, before);
    assert.equal(history.undo(), true);
    assert.deepEqual(paragraphs(doc), before);
    assert.equal(history.redo(), true);
    assert.deepEqual(paragraphs(doc), after);
  });

  it("checks its arguments", () => {
    const body = build(3, 3).state.body;
    assert.throws(() => { body.moveBlocks(4, 0, 0); }, RangeError);
    assert.throws(() => { body.moveBlocks(1, 3, 0); }, RangeError);
    assert.throws(() => { body.moveBlocks(0, 1, 4); }, RangeError);
    assert.throws(() => { body.moveBlocks(0.5, 1, 2); }, RangeError);
    assert.throws(() => { body.moveBlocks(0, -1, 2); }, RangeError);
    // @ts-expect-error -- Checked at runtime.
    assert.throws(() => { body.moveBlocks("0", 1, 2); }, TypeError);
  });
});
