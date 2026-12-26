// Three writers type, delete and replace text at random, going offline and coming back, under the
// policies built on `concurrent`: text typed into a concurrent deletion goes, and a replacement of
// text another writer already replaced becomes a proposal. Every writer must end with the server's
// document and nothing left pending, and the policies must have acted along the way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, type ClientBatch, type DocumentOperation, type ServerResolver,
} from "@articollab/core";

import { Draft, resolveConcurrent } from "./fixtures/concurrent-policies.ts";
import { seededRandom } from "./random.ts";

type Shape = typeof Draft.definition;

const visible = (doc: { readonly state: { readonly body: { toDelta(): unknown }; readonly proposals: { toObject(): unknown } } }) =>
  JSON.stringify([doc.state.body.toDelta(), doc.state.proposals.toObject()]);

function run(seed: number, steps: number) {
  const pick = seededRandom(seed);
  const acted = { stranded: 0, proposals: 0 };
  const resolve: ServerResolver<Shape> = (context) => {
    const operations = resolveConcurrent(context);
    const count = (ops: readonly DocumentOperation<Shape>[], type: string) => ops.filter((operation) => operation.type === type).length;
    if (count(operations, "text/delete") > count(context.batch.operations, "text/delete")) acted.stranded++;
    if (count(operations, "map/set") > count(context.batch.operations, "map/set")) acted.proposals++;
    return operations;
  };
  const server = createServer(Draft, { resolve });
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Draft, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return {
      name, doc, outbox, online: true,
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      /** Sends some batches, catching up before each, as the sync client does. */
      send() {
        for (const batch of outbox.splice(0, 1 + pick(outbox.length))) { this.receive(); server.receive(batch); }
      },
    };
  });
  const seed0 = writers[0]!;
  seed0.doc.state.body.insert(0, "The quick brown fox jumps over the lazy dog.");
  seed0.send();
  for (const writer of writers) writer.receive();

  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    const body = writer.doc.state.body;
    const length = body.length;
    const index = pick(length + 1);
    const count = Math.min(length - index, 1 + pick(6));
    switch (pick(6)) {
      case 0: case 1: body.insert(index, "abcxyz"[pick(6)]!); break;
      case 2: if (count > 0) body.delete(index, count); break;
      case 3: if (count > 0) writer.doc.transact(() => { body.delete(index, count); body.insert(index, ["Mon", "Sun", "Fri"][pick(3)]!); }); break;
      case 4: writer.online = !writer.online; break;
      default: break;
    }
    assert.equal(writer.doc.replayConflict, null, `seed ${seed}: ${writer.name} is never blocked`);
    for (const each of writers) {
      if (each.online && pick(3) === 0) { each.send(); each.receive(); }
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const writer of writers) { while (writer.outbox.length > 0) writer.send(); writer.receive(); }
  }
  const reader = createClient(Draft, { clientId: "check", snapshot: server.snapshot(), onBatch() {} });
  for (const writer of writers) {
    assert.equal(visible(writer.doc), visible(reader), `seed ${seed}: ${writer.name} converges`);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0, `seed ${seed}: ${writer.name} has nothing pending`);
  }
  return acted;
}

// More seeds locally with CONCURRENT_TEXT_FUZZ_SEEDS=200. Seed 8 types in a paragraph and moves it in one
// batch that loses to another writer's move.
const count = Number(process.env.CONCURRENT_TEXT_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 7, 8, 42, 165, 2026];

describe("text policies on concurrent edits, under random edits", () => {
  it("converge every writer to the server without blocking any, and act along the way", () => {
    const acted = { stranded: 0, proposals: 0 };
    for (const seed of seeds) {
      const result = run(seed, 300);
      acted.stranded += result.stranded;
      acted.proposals += result.proposals;
    }
    assert.ok(acted.stranded > 0, `text inside deletions was dropped (${acted.stranded} batches)`);
    assert.ok(acted.proposals > 0, `replacements became proposals (${acted.proposals} batches)`);
  });
});

interface MoveMode {
  /** Who moves paragraphs: the first writer only, or every writer. */
  readonly movers: "one" | "every";
  /**
   * Whether a writer sends and receives everything before it moves, so it moves the paragraphs
   * the server has. Otherwise it may move with earlier batches pending, among them moves the
   * server took back, and see paragraphs the server does not have.
   */
  readonly current: boolean;
  /**
   * Whether typing or deleting that joins a move's undo step goes in the move's own transaction,
   * before or after it, so one batch moves and edits, as editor bindings may send it.
   */
  readonly transact?: boolean;
}

/**
 * Three writers type in, delete from, mark and move paragraphs at random, under `followMoves` chained with
 * the other policies. Each paragraph starts with its own capital letter, and writers type the
 * lowercase of the letter before them, so typing follows the text it was typed after: a letter in
 * another paragraph is typing left behind by a move. Checked after every commit.
 */
function runMoves(seed: number, steps: number, mode: MoveMode) {
  const pick = seededRandom(seed);
  let followed = 0;
  const resolve: ServerResolver<Shape> = (context) => {
    const operations = context.concurrent?.followMoves("body", context.batch.operations) ?? context.batch.operations;
    if (JSON.stringify(operations) !== JSON.stringify(context.batch.operations)) followed++;
    return resolveConcurrent({ ...context, batch: { ...context.batch, operations } });
  };
  const server = createServer(Draft, { resolve });
  const labels = "ABCDE";
  const check = () => {
    const reader = createClient(Draft, { clientId: "check", snapshot: server.snapshot(), onBatch() {} });
    const paragraphs = reader.state.body.toString().split("\n");
    const at = `seed ${seed} at ${server.snapshot().serverSeq}: ${JSON.stringify(paragraphs)}`;
    // Moved from a copy that differs from the server's, paragraphs may split or join, but their
    // text is neither lost nor doubled.
    assert.deepEqual(Array.from(paragraphs.join("").replace(/[a-e]/g, "")).sort(), Array.from(labels), `${at}: every paragraph's text once`);
    if (!mode.current) return;
    assert.deepEqual(paragraphs.map((paragraph) => paragraph.replace(/[a-e]/g, "")).sort(), Array.from(labels), `${at}: every paragraph once`);
    for (const paragraph of paragraphs) {
      assert.match(paragraph, new RegExp(`^${paragraph[0]}${paragraph[0]!.toLowerCase()}*$`), `${at}: typing stays in its paragraph`);
    }
  };
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Draft, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    // Undo and redo take back and make again only moves: typing and deleting are not recorded.
    const history = createUndoManager(doc, { captureTimeout: 0 });
    return {
      name, doc, outbox, history, online: true,
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      send() {
        for (const batch of outbox.splice(0, 1 + pick(outbox.length))) { this.receive(); server.receive(batch); check(); }
      },
    };
  });
  const seed0 = writers[0]!;
  seed0.history.ignore(() => { seed0.doc.state.body.insert(0, Array.from(labels, (label) => `${label}${label.toLowerCase().repeat(2)}`).join("\n")); });
  seed0.send();
  for (const writer of writers) writer.receive();

  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(writers.length)]!;
    const body = writer.doc.state.body;
    const blocks = body.blocks();
    const block = blocks[pick(blocks.length)]!;
    const text = body.toString();
    const label = text[block.index] ?? "";
    // After the label, inside the paragraph.
    const index = block.index + 1 + pick(block.length);
    // A mover, with its document current when the mode asks for it.
    const mover = () => {
      if (mode.movers === "one" && writer !== seed0) return false;
      if (mode.current) {
        if (!writer.online) return false;
        while (writer.outbox.length > 0) writer.send();
        writer.receive();
      }
      return true;
    };
    switch (pick(9)) {
      case 0: case 1: case 2: {
        const before = text[index - 1] ?? "";
        if (/[A-E]/.test(label)) writer.history.ignore(() => { body.insert(index, (/[A-Ea-e]/.test(before) ? before : label).toLowerCase()); });
        break;
      }
      case 3: if (/[a-e]/.test(text[index] ?? "")) writer.history.ignore(() => { body.delete(index, 1); }); break;
      case 4: case 5: {
        if (!mover()) break;
        const current = body.blocks();
        const from = pick(current.length), moved = 1 + pick(Math.min(2, current.length - from));
        // Sometimes typing or deleting joins the move's undo step.
        const grouped = pick(2) === 0;
        const end = grouped && mode.transact !== true ? writer.history.startGroup() : undefined;
        const to = pick(current.length + 1);
        const edit = () => {
          const now = body.toString(), each = body.blocks(), target = each[pick(each.length)]!;
          const at = target.index + 1 + pick(target.length), first = now[target.index] ?? "", previous = now[at - 1] ?? "";
          if (pick(2) === 0) {
            if (/[A-E]/.test(first)) body.insert(at, (/[A-Ea-e]/.test(previous) ? previous : first).toLowerCase());
          } else if (/[a-e]/.test(now[at] ?? "")) body.delete(at, 1);
        };
        if (!grouped) body.moveBlocks(from, moved, to);
        else if (end === undefined) {
          // Typing or deleting changes no paragraph, so the move's paragraphs stay where they were.
          const editFirst = pick(2) === 0;
          writer.doc.transact(() => {
            if (editFirst) edit();
            body.moveBlocks(from, moved, to);
            if (!editFirst) edit();
          });
        } else {
          body.moveBlocks(from, moved, to);
          edit();
          end();
        }
        break;
      }
      case 6: {
        // Undo knows only its own writer's moves: after several writers moved the same paragraphs,
        // it can join or split them (docs/concurrency.md), so it is not checked for that here.
        if ((mode.movers === "every" && mode.current) || !mover()) break;
        if (pick(3) === 0) writer.history.redo(); else writer.history.undo();
        break;
      }
      case 7: {
        // Marks over typing and moved paragraphs, sometimes to the text start or end.
        const start = pick(text.length), length = 1 + pick(Math.min(12, text.length - start));
        const bold = pick(2) === 0;
        writer.history.ignore(() => {
          if (bold) body.format(start, length, "bold", pick(3) === 0 ? null : true);
          else body.format(start, length, "link", pick(3) === 0 ? null : "u");
        });
        break;
      }
      default: writer.online = !writer.online; break;
    }
    assert.equal(writer.doc.replayConflict, null, `seed ${seed}: ${writer.name} is never blocked`);
    for (const each of writers) {
      if (each.online && pick(3) === 0) { each.send(); each.receive(); }
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const writer of writers) { while (writer.outbox.length > 0) writer.send(); writer.receive(); }
  }
  const reader = createClient(Draft, { clientId: "check", snapshot: server.snapshot(), onBatch() {} });
  for (const writer of writers) {
    assert.equal(visible(writer.doc), visible(reader), `seed ${seed}: ${writer.name} converges`);
    assert.equal(writer.doc.checkpoint().pendingBatches.length, 0, `seed ${seed}: ${writer.name} has nothing pending`);
  }
  return followed;
}

/**
 * Three writers press Enter, type and move paragraphs at random between syncs, one move each. Nobody deletes text, so
 * letters of two paragraphs in one are paragraphs the server joined. Moves are undone only while
 * one writer makes them: docs/concurrency.md tells what undo does after several.
 */
function runSplits(seed: number, rounds: number, movers: "one" | "every") {
  const pick = seededRandom(seed);
  const resolve: ServerResolver<Shape> = ({ batch, concurrent }) => concurrent?.followMoves("body", batch.operations) ?? batch.operations;
  const server = createServer(Draft, { resolve });
  const writers = ["ann", "bo", "cy"].map((name) => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Draft, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return {
      name, doc, history: createUndoManager(doc, { captureTimeout: 0 }),
      receive() { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); },
      send() { for (const batch of outbox.splice(0)) server.receive(batch); },
    };
  });
  const seed0 = writers[0]!;
  seed0.history.ignore(() => { seed0.doc.state.body.insert(0, "Aaa\nBbb\nCcc\nDdd"); });
  seed0.send();
  for (let round = 0; round < rounds; round++) {
    for (const writer of writers) {
      writer.receive();
      const { body } = writer.doc.state;
      const moving = movers === "every" || writer === seed0 ? pick(3) : -1;
      for (let step = 0; step < 2; step++) {
        if (step === moving) {
          const { length } = body.blocks(), from = pick(length);
          if (movers === "one" && pick(3) === 0) writer.history.undo();
          else body.moveBlocks(from, 1 + pick(Math.min(2, length - from)), pick(length + 1));
        } else writer.history.ignore(() => { body.insert(pick(body.length + 1), pick(3) === 0 ? "x" : "\n"); });
      }
    }
    const first = pick(writers.length);
    for (const writer of [...writers.slice(first), ...writers.slice(0, first)]) writer.send();
    for (const writer of writers) writer.receive();
    const result = seed0.doc.state.body.toString(), at = `seed ${seed}, round ${round}: ${JSON.stringify(result)}`;
    for (const writer of writers) assert.equal(writer.doc.state.body.toString(), result, `${at}: ${writer.name} converges`);
    assert.equal(Array.from(result.replace(/[x\n]/g, "")).sort().join(""), "ABCDaabbccdd", `${at}: every paragraph's text once`);
    for (const paragraph of result.replaceAll("x", "").split("\n")) {
      assert.ok(new Set(paragraph.toLowerCase()).size <= 1, `${at}: paragraphs stay apart`);
    }
  }
}

describe("followMoves on concurrent edits, under random edits and moves", () => {
  const runAll = (mode: MoveMode) => {
    let followed = 0;
    for (const seed of seeds) followed += runMoves(seed, 300, mode);
    assert.ok(followed > 0, `moves were followed (${followed} batches)`);
  };

  it("keeps typing in its paragraph while one writer moves paragraphs, converging every writer", () => {
    runAll({ movers: "one", current: true });
  });

  it("keeps typing in its paragraph and every paragraph once while every writer moves", () => {
    runAll({ movers: "every", current: true });
  });

  it("keeps every paragraph's text once, converging every writer, when writers move with batches pending", () => {
    runAll({ movers: "every", current: false });
  });

  it("keeps typing in its paragraph while writers move and edit in one batch, undoing one writer's", () => {
    runAll({ movers: "one", current: true, transact: true });
    runAll({ movers: "every", current: true, transact: true });
  });

  it("keeps paragraphs apart while writers split them, moved by one or by every writer", () => {
    for (const seed of seeds) for (let index = 0; index < 50; index++) {
      runSplits(seed * 1000 + index, 4, "one");
      runSplits(seed * 1000 + index, 4, "every");
    }
  });
});
