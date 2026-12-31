// What the server commits for an action has the content of its own run, whichever IDs of the writer
// it keeps; and writers with pending actions converge.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import {
  CollectionConflictError, createClient, createServer, createUndoManager, defineActions, defineDocument, list, map, text,
  type Action, type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentState, type JsonValue, type PayloadSchema,
} from "@articollab/core";
import { fuzzSeeds } from "./random.ts";

const any = <T extends JsonValue>(): PayloadSchema<T> => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test passes only its own arguments.
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as T }) },
});
const Page = defineDocument({
  items: list<string>(), cards: map<{ n: number }>(),
  body: text({ marks: { bold: { expand: "after" } }, blocks: { type: {} }, embeds: { image: {} } }),
});
type Shape = typeof Page.definition;
type State = DocumentState<Shape>;
type Batch = ClientBatch<DocumentOperation<Shape>>;

function random(seed: number) {
  let state = seed * 7919 + 1;
  return (below: number) => { state = (state * 48271) % 2147483647; return state % below; };
}
/** Everything a reader sees: List items, Map entries, and Text with its marks, embeds and paragraphs. */
const view = (state: State) => ({
  items: state.items.toArray(), cards: [...state.cards].sort(([a], [b]) => a < b ? -1 : 1),
  body: state.body.toDelta(), blocks: state.body.blocks(),
});

/** Several edits whose places and values come from the state, so two runs on two states differ in part. */
const { script } = defineActions(Page, {
  script: {
    args: any<{ seed: number; steps: number }>(),
    run({ items, cards, body }, { seed, steps }) {
      const next = random(seed);
      for (let step = 0; step < steps; step++) {
        const kind = next(14), at = next(1000), size = next(4) + 1, label = `${seed}.${step}`;
        const spot = body.length === 0 ? 0 : at % (body.length + 1), count = Math.min(size, body.length - spot);
        if (kind === 0) items.push(`${items.length}:${label}`);
        else if (kind === 1) items.insert(at % (items.length + 1), label);
        else if (kind === 2 && items.length > 0) items.move(at % items.length, size % items.length);
        else if (kind === 3 && items.length > 1) items.delete(at % items.length);
        else if (kind === 4 && items.length > 0) items.set(items.length - 1, `set ${label}`);
        else if (kind === 5) cards.set(`c${at % 5}`, { n: cards.size });
        else if (kind === 6) body.insert(spot, `${body.toString().split("\n").length}. 😀${label}\n`);
        else if (kind === 7) body.insert(body.length, "same");
        else if (kind === 8 && count > 0) body.delete(spot, count);
        else if (kind === 9 && count > 0) body.format(spot, count, "bold", at % 2 === 0 ? true : null);
        else if (kind === 10) body.insertEmbed(spot, "image", { label });
        else if (kind === 11 && body.length > 0) body.formatBlocks(spot === body.length ? spot - 1 : spot, 1, "type", label);
        else if (kind === 12) body.insert(spot, "\n");
        else if (kind === 13) {
          // Moves the first paragraph to the end.
          const lines = body.toString().split("\n");
          if (lines.length > 2) body.moveBlocks(0, 1, lines.length);
        }
      }
    },
  },
});
const actions: Readonly<Record<string, Action<Shape>>> = { script };

describe("action fuzz", () => {
  let withoutPeerWrite = 0, peerWrites = 0, changedOperations = 0, changedViews = 0;
  for (const seed of fuzzSeeds(400)) it(`commits the content of the server's run, and all sent IDs when both runs agree seed=${seed}`, () => {
    const server = createServer(Page, { actions }), twin = createServer(Page);
    const both = (edit: (state: State) => void) => {
      const { commit } = server.write(edit);
      twin.write(edit);
      return commit !== undefined;
    };
    const run = (state: State, from: number, steps: number) => { script.run(state, { seed: from, steps }, { user: undefined, refuse() { throw new Error("not used"); } }); };
    both((state) => { run(state, seed + 5000, 8); });
    const outbox: Batch[] = [];
    const doc = createClient(Page, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    const peerWrote = seed % 3 !== 0 && both((state) => { run(state, seed + 9000, 1 + seed % 3); });
    doc.act(script, { seed, steps: 1 + seed % 12 });
    if (outbox.length === 0) return;
    const mine = view(doc.state);
    const { commit } = server.receive(outbox[0]!);
    twin.write((state) => { run(state, seed, 1 + seed % 12); });
    const expected = view(createClient(Page, { clientId: "reader", snapshot: twin.snapshot(), onBatch() {} }).state);
    for (const later of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(later);
    assert.deepEqual(view(doc.state), expected, `seed ${seed}`);
    // A peer can make no edits, or the action can overwrite what it wrote.
    // Compare the actual operations and visible results separately.
    const sent = outbox[0]!.operations.map((operation) => {
      if (!("copyOf" in operation)) return operation;
      const { copyOf: _copyOf, ...rest } = operation;
      return rest;
    });
    if (!peerWrote) {
      assert.deepEqual(expected, mine);
      assert.deepEqual(commit.operations, sent);
      withoutPeerWrite++;
    } else {
      peerWrites++;
      if (!isDeepStrictEqual(commit.operations, sent)) changedOperations++;
      if (!isDeepStrictEqual(expected, mine)) changedViews++;
    }
  });
  it("covers peer edits that change the committed operations and the visible result", (t) => {
    t.diagnostic(JSON.stringify({ withoutPeerWrite, peerWrites, changedOperations, changedViews }));
    assert.ok(withoutPeerWrite > 0 && changedOperations > 0 && changedViews > 0);
  });

  let hidden = 0, refused = 0;
  for (const knows of ["all", "half"]) for (const seed of fuzzSeeds(25)) it(`converges with writers mostly offline, when the server knows ${knows} of the actions seed=${seed}`, () => {
    const next = random(seed);
    const server = createServer(Page, { actions: knows === "all" ? actions : {
      // The server refuses the arguments of every other action, as after a change of their schema.
      script: { ...script, args: { "~standard": { version: 1, vendor: "test", validate: (value: unknown) =>
        typeof value === "object" && value !== null && "seed" in value && Number(value.seed) % 2 === 0 ? { value: { seed: 0, steps: 0 } } : { issues: [{ message: "old" }] } } } },
    } });
    const writers = [0, 1, 2].map(() => {
      const outbox: Batch[] = [];
      const doc: ClientDocument<Shape> = createClient(Page, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      const catchUp = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
      const send = () => {
        catchUp();
        while (outbox.length > 0) {
          const batch = outbox.shift()!;
          // Only plain edits can conflict; the app cancels those, as `rejectConflicting()` does.
          if (doc.replayConflict?.batch.seq === batch.seq) {
            assert.equal(batch.action, undefined);
            server.reject(batch);
            refused++;
          } else {
            try { server.receive(batch); } catch (error) { assert.ok(!(error instanceof CollectionConflictError), "a sent batch fits"); throw error; }
          }
          catchUp();
        }
      };
      // An independent copy built only from events.
      const cards = new Map(doc.state.cards);
      doc.state.cards.observe(({ changes }) => { for (const change of changes) { if (change.type === "set") cards.set(change.key, change.value); else cards.delete(change.key); } });
      return { doc, outbox, send, catchUp, cards };
    });
    for (let step = 0; step < 60; step++) {
      const { doc, send, cards } = writers[next(3)]!;
      if (doc.replayConflict === null) {
        if (next(3) > 0) doc.act(script, { seed: next(100_000), steps: 1 + next(3) });
        else if (doc.state.items.length > 0) doc.state.items.set(next(doc.state.items.length), `edit ${step}`);
        else doc.state.body.insert(doc.state.body.length, "x");
      }
      const before = view(doc.state), restored = doc.checkpoint();
      if (next(5) === 0) send();
      else if (next(3) === 0) {
        for (const commit of server.commitsSince(restored.snapshot.serverSeq)!) doc.receive(commit);
        if (doc.checkpoint().pendingBatches.length > 0 && before.items.length > view(doc.state).items.length) hidden++;
      }
      assert.deepEqual(Object.fromEntries(cards), Object.fromEntries(doc.state.cards), "observers saw every change");
    }
    for (const { send } of writers) send();
    for (const { catchUp } of writers) catchUp();
    const final = view(createClient(Page, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state);
    for (const { doc } of writers) { assert.equal(doc.replayConflict, null); assert.deepEqual(view(doc.state), final, `seed ${seed}`); }
  });
  it("had pending work that stopped fitting", () => { assert.ok(hidden + refused > 0); });

  let earlyUndos = 0;
  // 50663 left a line break after undoing a step with multiple moves.
  const undoSeeds = fuzzSeeds([...Array.from({ length: 300 }, (_, i) => i + 1), 50663]);
  for (const more of [false, true]) for (const seed of undoSeeds) it(`undoes everything one writer did offline, when the server did ${more ? "more than" : "the same as"} the page seed=${seed}`, () => {
    const next = random(seed);
    const server = createServer(Page, { actions: more ? { script: { ...script, run(state: State, args: { seed: number; steps: number }, { refuse }) {
      script.run(state, args, { user: undefined, refuse });
      // So the undo made on the page cannot have reverted all of it.
      if (args.seed % 2 === 0) state.cards.set(`server ${args.seed}`, { n: 1 });
    } } } : actions });
    const outbox: Batch[] = [];
    const doc = createClient(Page, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); } });
    const undo = createUndoManager(doc, { captureTimeout: 0 }), empty = view(doc.state);
    const send = (most = Infinity) => { for (; most > 0 && outbox.length > 0; most--) doc.receive(server.receive(outbox.shift()!).commit); };
    for (let step = 0; step < 14; step++) {
      const kind = next(10);
      // An edit made on top of what an unfinished undo wrote goes back to that: here each is finished first.
      if (more && (kind < 5 || kind === 8)) send();
      if (kind < 5) doc.act(script, { seed: next(100_000), steps: 1 + next(3) });
      else if (kind < 8) {
        const pending = outbox.at(-1)?.action !== undefined;
        if (undo.undo() && pending) earlyUndos++;
      } else if (kind === 8) undo.redo();
      else send(1 + next(3));
    }
    send();
    for (let left = 100; left > 0 && undo.undo(); left--) send();
    assert.deepEqual(view(doc.state), empty, `seed ${seed}`);
  });
  it("undid actions before the server answered", (t) => {
    t.diagnostic(`${earlyUndos} successful undos immediately following a pending action`);
    assert.ok(earlyUndos > 0);
  });
});
