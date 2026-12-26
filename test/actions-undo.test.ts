// Undoing an action: one step of its own, which reverts what the server committed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, counterMap, createClient, createServer, createUndoManager, defineActions, defineDocument, list, map, text, value,
  type ClientBatch, type DocumentOperation, type DocumentState, type JsonValue, type PayloadSchema, type ServerDocument, type UndoManagerOptions,
} from "@articollab/core";

const Board = defineDocument({ order: list<string>(), cards: map<{ title: string }>(), body: text(), votes: counter(), color: value("red") });
type Shape = typeof Board.definition;

const any = <T extends JsonValue>(): PayloadSchema<T> => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test passes only its own arguments.
  "~standard": { version: 1, vendor: "test", validate: (input) => ({ value: input as T }) },
});
const actions = defineActions(Board, {
  /** Takes the first free number: writers who do not see each other take the same one. */
  addNumbered: {
    args: any<{ title: string }>(),
    run(state, { title }, { refuse }) {
      if (state.color.value === "closed") refuse("closed");
      let number = 1;
      while (state.cards.has(`#${number}`)) number++;
      state.cards.set(`#${number}`, { title });
      state.order.push(`#${number}`);
    },
  },
  /** The same without the list, so that an undo for the page's number fits the server's state too. */
  nameNumbered: {
    args: any<{ title: string }>(),
    run(state, { title }) {
      let number = 1;
      while (state.cards.has(`#${number}`)) number++;
      state.cards.set(`#${number}`, { title });
    },
  },
  paint: { args: any<string>(), run(state, color) { state.color.set(color); } },
  /** Votes once per card. */
  vote: { args: any<null>(), run(state) { if (state.order.length > 0) state.votes.add(state.order.length); } },
  lastFirst: { args: any<null>(), run(state) { state.body.moveBlocks(state.body.blocks().length - 1, 1, 0); } },
});
const plainCards = (state: { cards: { toObject(): Record<string, { title: string }> } }) =>
  Object.fromEntries(Object.entries(state.cards.toObject()).map(([key, card]) => [key, card.title]));

function writer(server: ServerDocument<Shape>, options: UndoManagerOptions<Shape> = {}) {
  const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
  const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  const undo = createUndoManager(doc, options);
  const catchUp = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
  /** Sends everything; as `rejectConflicting()` does, it cancels what no longer fits. */
  const send = () => {
    catchUp();
    for (let batch = outbox.shift(); batch !== undefined; batch = outbox.shift()) {
      if (doc.replayConflict?.batch.seq === batch.seq) server.reject(batch); else server.receive(batch);
      catchUp();
    }
  };
  return { doc, state: doc.state, undo, outbox, catchUp, send };
}
const setup = () => createServer(Board, { actions });

const gone = new Set<string>();

describe("undoing an action", () => {
  it("drops an early redo when the snapshot skips the action, with or without its undo", () => {
    for (const processed of [1, 2]) {
      const server = setup();
      server.write((state) => { state.order.push("one"); });
      const ann = writer(server);
      ann.doc.act(actions.vote, null);
      ann.undo.undo();
      for (let i = 0; i < processed; i++) server.receive(ann.outbox.shift()!);
      ann.doc.rebase(server.snapshot(), processed);
      assert.equal(ann.undo.canRedo, false);
      ann.send();
      assert.equal(ann.undo.redo(), false);
      assert.equal(server.snapshot().data.votes, 0);
    }
  });

  it("forgets an action with an unknown result even when the snapshot matches the page", async () => {
    const server = createServer(Board, { actions, maxHistory: 1 });
    server.write((state) => { state.order.push("one"); });
    const ann = writer(server);
    const vote = ann.doc.act(actions.vote, null);
    server.write((state) => { state.votes.add(1); });
    server.reject(ann.outbox.shift()!);
    assert.equal(server.commitsSince(1), null);
    let changes = 0;
    ann.undo.on("change", () => { changes++; });
    ann.doc.rebase(server.snapshot(), 1);
    assert.equal((await vote.settled)?.status, "unknown");
    assert.deepEqual([ann.undo.canUndo, changes], [false, 1]);
    assert.equal(ann.undo.undo(), false);
    assert.equal(ann.outbox.length, 0);
    // A missing answer must not prevent later offline undos from finishing.
    ann.doc.act(actions.vote, null);
    ann.undo.undo();
    server.write((state) => { state.order.push("two"); });
    ann.send();
    assert.equal(server.snapshot().data.votes, 1);
  });

  it("is one step of its own, however quickly edits follow each other", () => {
    const { doc, state, undo } = writer(setup(), { captureTimeout: 60_000 });
    state.body.insert(0, "a");
    doc.act(actions.addNumbered, { title: "one" });
    doc.act(actions.addNumbered, { title: "two" });
    state.body.insert(1, "b");
    state.body.insert(2, "c");
    assert.equal(undo.undo(), true);
    assert.equal(state.body.toString(), "a");
    assert.deepEqual(state.order.toArray(), ["#1", "#2"]);
    undo.undo();
    assert.deepEqual(state.order.toArray(), ["#1"]);
    undo.undo();
    assert.deepEqual([state.order.toArray(), state.cards.size, state.body.toString()], [[], 0, "a"]);
    undo.undo();
    assert.deepEqual([state.body.toString(), undo.canUndo], ["", false]);
    while (undo.redo());
    assert.deepEqual([state.order.toArray(), state.body.toString()], [["#1", "#2"], "abc"]);
  });

  it("reverts the server's result, not what the page showed", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.doc.act(actions.addNumbered, { title: "Bob's" });
    bob.send();
    ann.doc.act(actions.addNumbered, { title: "Ann's" });
    ann.send();
    assert.deepEqual(plainCards(ann.state), { "#1": "Bob's", "#2": "Ann's" });
    assert.equal(ann.undo.undo(), true);
    assert.deepEqual([ann.state.order.toArray(), plainCards(ann.state)], [["#1"], { "#1": "Bob's" }]);
    assert.equal(ann.undo.redo(), true);
    assert.deepEqual([ann.state.order.toArray(), plainCards(ann.state)], [["#1", "#2"], { "#1": "Bob's", "#2": "Ann's" }]);
    ann.send();
    bob.catchUp();
    assert.deepEqual(plainCards(bob.state), plainCards(ann.state));
  });

  it("goes back to what the server had before, also when both runs made the same edit", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.state.color.set("blue");
    bob.send();
    ann.doc.act(actions.paint, "green");
    ann.send();
    ann.undo.undo();
    assert.equal(ann.state.color.value, "blue");

    // The same with an undo made before the answer, which went back to what the page had.
    ann.send();
    bob.catchUp();
    ann.doc.act(actions.paint, "green");
    bob.state.color.set("black");
    bob.send();
    ann.undo.undo();
    assert.equal(ann.state.color.value, "blue");
    ann.send();
    assert.equal(ann.state.color.value, "black");
  });

  it("adds the opposite of what the server's run added", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    server.write((state) => { state.order.push("x"); });
    ann.catchUp();
    ann.doc.act(actions.vote, null);
    server.write((state) => { state.order.push("y"); });
    bob.state.votes.add(10);
    bob.send();
    ann.send();
    assert.equal(ann.state.votes.value, 12);
    ann.undo.undo();
    assert.equal(ann.state.votes.value, 10);
  });

  it("finishes an undo made before the answer, once the server's result is known", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.doc.act(actions.addNumbered, { title: "Bob's" });
    bob.send();
    ann.doc.act(actions.addNumbered, { title: "Ann's" });
    ann.undo.undo();
    assert.deepEqual(ann.state.order.toArray(), []);
    ann.send();
    assert.equal(ann.doc.replayConflict, null);
    assert.deepEqual([ann.state.order.toArray(), plainCards(ann.state)], [["#1"], { "#1": "Bob's" }]);
    bob.catchUp();
    assert.deepEqual(plainCards(bob.state), { "#1": "Bob's" }, "the server has it too");
    // One redo brings the action's result back, and the next undo takes it again.
    assert.deepEqual([ann.undo.canUndo, ann.undo.canRedo], [false, true]);
    ann.undo.redo();
    assert.deepEqual(plainCards(ann.state), { "#1": "Bob's", "#2": "Ann's" });
    assert.equal(ann.undo.canRedo, false);
    ann.undo.undo();
    assert.deepEqual(plainCards(ann.state), { "#1": "Bob's" });
  });

  it("finishes an undo made before the answer in Counters, and in Text it had to bring back", () => {
    const { cut } = defineActions(Board, {
      cut: {
        args: any<null>(),
        run(state) {
          // The last line, and a vote for each line that was there.
          const lines = state.body.toString().split("\n");
          state.votes.add(lines.length);
          state.body.delete(state.body.length - lines.at(-1)!.length, lines.at(-1)!.length);
          state.order.delete(0);
          if (state.order.length > 1) state.order.move(0, 1);
        },
      },
    });
    const server = createServer(Board, { actions: { cut } });
    server.write((state) => { state.body.insert(0, "one\ntwo"); for (const item of ["a", "b", "c"]) state.order.push(item); });
    const ann = writer(server);
    ann.doc.act(cut, null);
    server.write((state) => { state.body.insert(7, "\nthree"); state.order.insert(0, "z"); });
    ann.undo.undo();
    assert.deepEqual([ann.state.body.toString(), ann.state.votes.value, ann.state.order.toArray()], ["one\ntwo", 0, ["a", "b", "c"]]);
    ann.send();
    assert.deepEqual([ann.state.body.toString(), ann.state.votes.value, ann.state.order.toArray()], ["one\ntwo\nthree", 0, ["z", "a", "b", "c"]]);
    assert.deepEqual(plainCards(ann.state), {});
    ann.undo.redo();
    assert.deepEqual([ann.state.body.toString(), ann.state.votes.value], ["one\ntwo\n", 3]);
    ann.undo.undo();
    assert.deepEqual([ann.state.body.toString(), ann.state.votes.value, ann.state.order.toArray()], ["one\ntwo\nthree", 0, ["z", "a", "b", "c"]]);
  });

  it("finishes an undo that fit and still missed the server's result", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    ann.state.cards.set("#1", { title: "first" });
    ann.send();
    bob.catchUp();
    bob.state.cards.set("#2", { title: "Bob's" });
    bob.send();
    ann.doc.act(actions.nameNumbered, { title: "Ann's" });
    ann.undo.undo();
    ann.send();
    // The undo deleted the page's "#2", which was Bob's by then: finishing it gives that back.
    assert.deepEqual(plainCards(ann.state), { "#1": "first", "#2": "Bob's" });
    ann.undo.redo();
    assert.deepEqual(plainCards(ann.state), { "#1": "first", "#2": "Bob's", "#3": "Ann's" });
  });

  it("does not undo again what the writer has redone since, nor adds a redo step after new edits", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.doc.act(actions.addNumbered, { title: "Bob's" });
    bob.send();
    ann.doc.act(actions.addNumbered, { title: "Ann's" });
    ann.undo.undo();
    ann.state.body.insert(0, "later");
    ann.send();
    assert.deepEqual(plainCards(ann.state), { "#1": "Bob's" });
    assert.equal(ann.undo.canRedo, false);
    ann.undo.undo();
    assert.deepEqual([ann.state.body.toString(), ann.undo.canUndo], ["", false]);
  });

  it("undoes all of an action whose key another pending action shows as its own", () => {
    const server = setup(), ann = writer(server);
    for (const undoneFirst of [true, false]) {
      server.write((state) => { actions.nameNumbered.run(state, { title: "taken" }, { user: undefined, refuse() { throw new Error("not used"); } }); });
      const before = plainCards(createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state);
      const order = ann.state.order.length;
      ann.doc.act(actions.addNumbered, { title: "one" });
      if (undoneFirst) ann.undo.undo();
      ann.doc.act(actions.addNumbered, { title: "two" });
      if (!undoneFirst) {
        // The server's result for the first, under the key the page shows for the second.
        ann.catchUp();
        server.receive(ann.outbox.shift()!);
        ann.catchUp();
        // The second was made after the first on the page, so it does not fit now: it is undone once it shows.
        assert.deepEqual([ann.undo.undo(), ann.undo.undo()], [true, false]);
        ann.send();
        assert.deepEqual([ann.undo.undo(), ann.undo.canUndo], [true, false]);
      } else ann.undo.undo();
      ann.send();
      assert.deepEqual([plainCards(ann.state), ann.state.order.length], [before, order], String(undoneFirst));
    }
  });

  for (const early of [true, false]) {
    it(`keeps the submitted arguments when redone ${early ? "before" : "after"} the answer`, () => {
      const palette = defineActions(Board, {
        paint: {
          args: any<{ swatches: { color: string }[] }>(),
          run(state, { swatches }) { state.color.set(swatches.map(({ color }) => color).join("/")); },
        },
      });
      const server = createServer(Board, { actions: palette }), ann = writer(server);
      const form = { swatches: [{ color: "blue" }] };
      const { batch } = ann.doc.act(palette.paint, form);
      form.swatches[0]!.color = "green";
      form.swatches.push({ color: "yellow" });
      if (!early) ann.send();
      assert.equal(ann.undo.undo(), true);
      assert.equal(ann.state.color.value, "red");
      assert.equal(ann.undo.redo(), true);
      assert.equal(ann.state.color.value, "blue");
      assert.deepEqual(ann.outbox.at(-1)?.action, early ? batch?.action : undefined);
      ann.send();
      assert.equal(server.snapshot().data.color, "blue");
    });
  }

  it("runs the action again when it is redone before the answer", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.doc.act(actions.addNumbered, { title: "Bob's" });
    bob.send();
    ann.doc.act(actions.addNumbered, { title: "Ann's" });
    for (let round = 0; round < 2; round++) {
      ann.undo.undo();
      assert.equal(ann.state.cards.size, 0);
      ann.undo.redo();
      assert.deepEqual(plainCards(ann.state), { "#1": "Ann's" });
    }
    ann.send();
    // The server ran all three before it heard of the undos, so the number is not the next one.
    assert.deepEqual(plainCards(ann.state), { "#1": "Bob's", "#4": "Ann's" });
    assert.deepEqual(ann.state.order.toArray(), ["#1", "#4"]);
    assert.equal(ann.undo.canRedo, false);
    ann.undo.undo();
    assert.deepEqual([plainCards(ann.state), ann.undo.canUndo], [{ "#1": "Bob's" }, false]);
  });

  it("forgets an action the server refused, and tells listeners", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.state.color.set("closed");
    bob.send();
    for (const undone of [false, true]) {
      const before = plainCards(ann.state);
      let changes = 0;
      ann.doc.act(actions.addNumbered, { title: "too late" });
      if (undone) ann.undo.undo();
      const stop = ann.undo.on("change", () => { changes++; });
      ann.outbox.splice(0).forEach((batch) => {
        ann.catchUp();
        if (ann.doc.replayConflict?.batch.seq === batch.seq) server.reject(batch); else server.receive(batch);
        ann.catchUp();
      });
      stop();
      if (!undone) assert.deepEqual([ann.undo.canUndo, ann.undo.canRedo, changes], [false, false, 1]);
      assert.equal(ann.undo.redo(), false, "nothing to bring back");
      assert.deepEqual(plainCards(ann.state), before);
      // The next round starts from a page that has not seen the refusal's cause.
      if (!undone) {
        server.write((state) => { state.color.set("open"); });
        ann.catchUp();
        server.write((state) => { state.color.set("closed"); });
      }
    }
  });

  it("skips an action that shows nothing while it no longer fits, and undoes its result later", () => {
    const { move } = defineActions(Board, {
      move: {
        args: any<null>(),
        run(state) { if (state.cards.has("a")) state.cards.update("a", { title: "moved" }); else state.cards.set("b", { title: "made" }); },
      },
    });
    const server = createServer(Board, { actions: { move } });
    server.write((state) => { state.cards.set("a", { title: "a" }); });
    const cat = writer(server);
    cat.state.body.insert(0, "text");
    cat.doc.act(move, null);
    server.write((state) => { state.cards.delete("a"); });
    cat.catchUp();
    assert.equal(cat.state.cards.size, 0);
    assert.equal(cat.undo.undo(), true);
    assert.equal(cat.state.body.toString(), "", "the step before it");
    assert.deepEqual([cat.undo.undo(), cat.undo.canUndo], [false, true]);
    cat.send();
    assert.deepEqual(plainCards(cat.state), { b: "made" });
    assert.equal(cat.undo.undo(), true);
    assert.equal(cat.state.cards.size, 0);
  });

  it("undoes a group with an action in it as one step", () => {
    const server = setup(), ann = writer(server), bob = writer(server);
    bob.doc.act(actions.addNumbered, { title: "Bob's" });
    bob.send();
    const end = ann.undo.startGroup();
    ann.state.body.insert(0, "one ");
    ann.doc.act(actions.addNumbered, { title: "Ann's" });
    ann.state.body.insert(4, "two ");
    ann.state.body.delete(0, 4);
    end();
    ann.send();
    assert.equal(ann.state.body.toString(), "two ");
    ann.undo.undo();
    assert.deepEqual([ann.state.body.toString(), plainCards(ann.state), ann.undo.canUndo], ["", { "#1": "Bob's" }, false]);
    ann.undo.redo();
    assert.deepEqual([ann.state.body.toString(), plainCards(ann.state)], ["two ", { "#1": "Bob's", "#2": "Ann's" }]);
  });

  it("takes text typed in a moved paragraph back with it", () => {
    for (const peer of [false, true]) {
      const server = setup();
      server.write((state) => { state.body.insert(0, "one\ntwo\nthree"); });
      const ann = writer(server);
      if (peer) server.write((state) => { state.body.insert(3, "!"); state.order.push("x"); });
      ann.doc.act(actions.lastFirst, null);
      ann.send();
      assert.equal(ann.state.body.toString(), peer ? "three\none!\ntwo" : "three\none\ntwo");
      ann.undo.stopCapturing();
      ann.undo.ignore(() => { ann.state.body.insert(5, "?"); });
      ann.undo.undo();
      assert.equal(ann.state.body.toString(), peer ? "one!\ntwo\nthree?" : "one\ntwo\nthree?");
    }
  });

  it("undoes what the writer added after it undid a move offline", () => {
    type Edit = (body: DocumentState<Shape>["body"], label: string) => void;
    const type: Edit = (body, label) => { body.insert(body.length, label); };
    const line: Edit = (body, label) => { body.insert(0, `${label}\n`); };
    const around: Edit = (body, label) => { body.insert(body.length, `\n${label}\n`); body.moveBlocks(0, 1, 3); };
    const down: Edit = (body) => { body.moveBlocks(0, 1, 2); };
    // The server's run writes the same, or other labels.
    for (const same of [true, false]) for (const steps of [[type, around, type], [line, down, type], [type, around, line]]) {
      const cased = (shown: string) => (same ? shown : shown.toLowerCase());
      const define = (label: (shown: string) => string) => defineActions(Board, {
        edit: { args: any<number>(), run({ body }, step) { steps[step]!(body, label("ABC"[step]!)); } },
      });
      const page = define((shown) => shown), server = createServer(Board, { actions: define(cased) });
      const { doc, state, undo, send } = writer(server);
      doc.act(page.edit, 0);
      const start = state.body.toString();
      doc.act(page.edit, 1);
      undo.undo();
      assert.equal(state.body.toString(), start);
      doc.act(page.edit, 2);
      const all = state.body.toString();
      send();
      if (same) assert.equal(state.body.toString(), all);
      for (const wanted of [start, ""]) {
        assert.equal(undo.undo(), true);
        send();
        assert.equal(state.body.toString(), cased(wanted));
      }
      assert.equal(undo.canUndo, false);
    }
  });

  it("records nothing for ignored actions, other paths, or after clear() and destroy()", () => {
    const server = setup(), ann = writer(server, { paths: ["body"] }), bob = writer(server);
    ann.doc.act(actions.addNumbered, { title: "one" });
    assert.equal(ann.undo.canUndo, false);
    bob.undo.ignore(() => bob.doc.act(actions.addNumbered, { title: "ignored" }));
    assert.equal(bob.undo.canUndo, false);
    bob.send();
    for (const end of ["clear", "destroy"] as const) {
      // Both runs name the next free number, which someone else takes first.
      server.write((state) => { actions.nameNumbered.run(state, { title: "taken" }, { user: undefined, refuse() { throw new Error("not used"); } }); });
      bob.doc.act(actions.nameNumbered, { title: end });
      bob.undo.undo();
      bob.undo[end]();
      bob.send();
      assert.ok(Object.values(plainCards(bob.state)).includes(end), "an undo that was forgotten is not finished");
    }
  });

  it("leaves the document as if the action had not run, in every kind of collection", async () => {
    const Page = defineDocument({
      items: list<string>(), cards: map<{ n: number; by?: string }>(), votes: counter(), scores: counterMap(), color: value("red"),
      body: text({ marks: { bold: { expand: "after" } }, blocks: { type: {} } }),
    });
    const { script } = defineActions(Page, {
      script: {
        args: any<{ seed: number; steps: number }>(),
        run({ items, cards, votes, scores, color, body }, { seed, steps }) {
          let x = seed * 7919 + 1;
          const next = (below: number) => { x = (x * 48271) % 2147483647; return x % below; };
          for (let step = 0; step < steps; step++) {
            const kind = next(12), at = next(1000), key = `c${at % 4}`, label = `${seed}.${step}`;
            if (kind === 0) items.push(`${items.length}:${label}`);
            else if (kind === 1) items.insert(at % (items.length + 1), label);
            else if (kind === 2 && items.length > 0) items.delete(at % items.length);
            else if (kind === 3 && items.length > 0) items.set(at % items.length, label);
            else if (kind === 4) cards.set(key, { n: cards.size + step });
            else if (kind === 5 && cards.has(key)) cards.update(key, { by: label });
            else if (kind === 6 && cards.has(key)) cards.delete(key);
            else if (kind === 7) { votes.add(items.length + 1); scores.add(key, cards.size + 1); }
            else if (kind === 8) color.set(`${color.value.length}${label}`);
            else if (kind === 9) body.insert(at % (body.length + 1), `${body.length} ${label}\n`);
            else if (kind === 10 && body.length > 2) body.delete(at % (body.length - 2), 2);
            else if (kind === 11 && body.length > 2) body.format(at % (body.length - 2), 2, "bold", at % 2 === 0 ? true : null);
          }
        },
      },
    });
    type State = DocumentState<typeof Page.definition>;
    const view = (state: State) => ({
      items: state.items.toArray(), cards: state.cards.toObject(), votes: state.votes.value, color: state.color.value,
      // A counter that is back at 0 is as good as none.
      scores: Object.fromEntries(Object.entries(state.scores.toObject()).filter(([, score]) => score !== 0)),
      body: state.body.toDelta(),
    });
    const refuse = () => { throw new Error("not used"); };
    let changed = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const server = createServer(Page, { actions: { script } });
      server.write((state) => { script.run(state, { seed: seed + 5000, steps: 14 }, { user: undefined, refuse }); });
      const outbox: ClientBatch<DocumentOperation<typeof Page.definition>>[] = [];
      const doc = createClient(Page, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      const undo = createUndoManager(doc);
      const catchUp = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
      const send = () => {
        catchUp();
        for (let batch = outbox.shift(); batch !== undefined; batch = outbox.shift()) {
          if (doc.replayConflict?.batch.seq === batch.seq) server.reject(batch); else server.receive(batch);
          catchUp();
        }
      };
      // Someone else's edits come between the page's run and the server's.
      server.write((state) => { script.run(state, { seed: seed + 9000, steps: 1 + seed % 4 }, { user: undefined, refuse }); });
      const expected = view(createClient(Page, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state);
      const { settled } = doc.act(script, { seed, steps: 1 + seed % 6 });
      void settled.then((outcome) => { if (outcome?.status === "transformed") changed++; });
      const early = seed % 2 === 0;
      if (early) undo.undo();
      send();
      if (!early || undo.canUndo) undo.undo();
      send();
      assert.deepEqual(view(doc.state), expected, `seed ${seed}, undone ${early ? "before" : "after"} the answer`);
    }
    await Promise.resolve();
    assert.ok(changed > 200, `${changed} actions came out differently`);
  });

  it("leaves nothing of an undone action behind, with writers mostly offline", async () => {
    let undone = 0, amended = 0;
    for (let seed = 1; seed <= 150; seed++) {
      let x = seed * 7919;
      const next = (below: number) => { x = (x * 48271) % 2147483647; return x % below; };
      const server = setup();
      const writers = [0, 1, 2].map(() => writer(server, { captureTimeout: 0 }));
      let token = 0;
      for (let step = 0; step < 60; step++) {
        const { doc, undo, send, catchUp } = writers[next(3)]!;
        if (doc.replayConflict === null) {
          const kind = next(10);
          // Each title is used once, so a card tells which action made it.
          if (kind < 6) {
            const title = `t${++token}`;
            const { settled } = doc.act(actions.addNumbered, { title });
            void settled.then((outcome) => { if (outcome?.status === "transformed") amended++; });
            if (kind < 3) {
              assert.equal(undo.undo(), true);
              assert.ok(!Object.values(plainCards(doc.state)).includes(title));
              undone++;
              // Never redone below: it must be gone in the end.
              gone.add(`${seed}:${title}`);
              undo.stopCapturing();
              doc.state.body.insert(0, "x");
            }
          } else if (kind < 8) { if (undo.undo()) undo.redo(); }
          else doc.state.votes.add(1);
        }
        if (next(4) === 0) send(); else if (next(3) === 0) catchUp();
      }
      // An undo finished while sending is itself sent.
      for (const { send } of writers) send();
      for (const { catchUp } of writers) catchUp();
      const cards = plainCards(writers[0]!.state);
      for (const { doc, state } of writers) {
        assert.equal(doc.replayConflict, null);
        assert.deepEqual([plainCards(state), state.order.toArray(), state.body.toString(), state.votes.value],
          [cards, writers[0]!.state.order.toArray(), writers[0]!.state.body.toString(), writers[0]!.state.votes.value], `seed ${seed}`);
      }
      for (const title of Object.values(cards)) assert.ok(!gone.has(`${seed}:${title}`), `seed ${seed}: ${title} was undone`);
      assert.deepEqual(writers[0]!.state.order.toArray().toSorted(), Object.keys(cards).toSorted(), `seed ${seed}: each card is on the board once`);
    }
    await Promise.resolve();
    assert.ok(undone > 1000 && amended > 1000, `${undone} undone, ${amended} came out differently`);
  });

  /** Removes an item, its card and some text. The server's run also votes and logs when `extra` says so. */
  const trim = (extra: () => boolean) => defineActions(Board, {
    add: { args: any<{ title: string }>(), run(state, { title }) { state.order.push(title); state.cards.set(title, { title }); state.body.insert(0, title); } },
    trim: {
      args: any<string>(),
      run(state, title) {
        state.order.delete(state.order.toArray().indexOf(title));
        state.cards.delete(title);
        state.body.delete(0, 2);
        if (!extra()) return;
        state.votes.add(1);
        state.order.push("log");
        state.body.insert(state.body.length, ".");
      },
    },
  });
  for (const more of [false, true]) {
    const result = more ? "more than" : "the same as";
    const start = () => {
      let onServer = false;
      const both = trim(() => more && onServer);
      const server = createServer(Board, { actions: both });
      const ann = writer(server);
      const send = () => { onServer = true; ann.send(); onServer = false; };
      return { ann, both, send, read: () => [ann.state.order.toArray(), plainCards(ann.state), ann.state.body.toString(), ann.state.votes.value] };
    };

    it(`keeps away what a later undo or redo took, when the server did ${result} the page`, () => {
      const { ann, both, send, read } = start();
      ann.doc.act(both.add, { title: "card" });
      ann.doc.act(both.trim, "card");
      ann.undo.undo();
      ann.undo.undo();
      assert.deepEqual(read(), [[], {}, "", 0]);
      send();
      assert.deepEqual(read(), [[], {}, "", 0]);
      assert.equal(ann.undo.canUndo, false);

      const second = start();
      second.ann.doc.act(second.both.add, { title: "card" });
      second.ann.doc.act(second.both.trim, "card");
      second.ann.undo.undo();
      second.ann.undo.redo();
      second.send();
      assert.deepEqual(second.read(), more ? [["log"], {}, "rd.", 1] : [[], {}, "rd", 0]);
      while (second.ann.undo.undo()) second.send();
      assert.deepEqual(second.read(), [[], {}, "", 0]);
    });

    it(`keeps edits of what an undo brought back, when the server did ${result} the page`, () => {
      const { ann, both, send, read } = start();
      ann.doc.act(both.add, { title: "card" });
      ann.doc.act(both.trim, "card");
      ann.undo.undo();
      ann.state.order.set(0, "renamed");
      ann.state.body.insert(1, "-");
      ann.state.body.delete(2, 1);
      send();
      assert.deepEqual(read(), [["renamed"], { card: "card" }, "c-rd", 0]);
      while (ann.undo.undo()) send();
      assert.deepEqual(read(), [[], {}, "", 0]);
    });
  }

  it("leaves nothing of a key that two undone actions wrote, when the server made other values of it", () => {
    const counting = defineActions(Board, {
      count: { args: any<null>(), run(state) { state.cards.set("last", { title: String(state.votes.value) }); state.color.set(`c${state.votes.value}`); state.votes.add(1); } },
    });
    const server = createServer(Board, { actions: counting });
    const ann = writer(server), bob = writer(server);
    ann.doc.act(counting.count, null);
    ann.doc.act(counting.count, null);
    ann.undo.undo();
    ann.undo.undo();
    bob.state.votes.add(5);
    bob.send();
    ann.send();
    assert.deepEqual([plainCards(ann.state), ann.state.color.value, ann.state.votes.value], [{}, "red", 5]);
  });
});
