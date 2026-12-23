import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeClientBatch, decodeServerCommit, defineDocument, list, map, text, value,
  type ClientBatch, type ClientDocument, type DocumentOperation, type ServerCommit, type UndoManager,
  type UndoManagerOptions,
} from "@articollab/core";

const Doc = defineDocument({ count: value(0), items: list<string>(), body: text(), tags: map<string>() });
type Shape = typeof Doc.definition;
type Operation = DocumentOperation<Shape>;
type Batch = ClientBatch<Operation>;
type Commit = ServerCommit<Operation>;
const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
const view = (doc: ClientDocument<Shape>) => JSON.stringify([doc.state.count.value, doc.state.items.toArray(),
  doc.state.body.toString(), doc.state.tags.toObject()]);

function setup(resolve?: (batch: Batch) => readonly Operation[]) {
  const server = createServer(Doc, resolve === undefined ? {} : { resolve: ({ batch }) => resolve(batch) });
  const log: Commit[] = [];
  const writer = (options: UndoManagerOptions<typeof Doc.definition> = {}) => {
    const batches: Batch[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { batches.push(batch); } });
    let received = server.snapshot().serverSeq;
    const history = createUndoManager(doc, { captureTimeout: 0, ...options });
    return {
      doc, history, batches,
      /** Sends every pending batch, as the sync engine would. */
      send() { for (const batch of batches.splice(0)) log.push(server.receive(batch).commit); },
      /** Receives every commit it has not seen, decoded as over the wire. */
      receive() {
        for (const commit of log) {
          if (commit.serverSeq <= received) continue;
          doc.receive(decodeServerCommit(Doc, json(commit)));
          received = commit.serverSeq;
        }
      },
    };
  };
  return { server, writer };
}

describe("Undo manager", () => {
  it("undoes and redoes each kind of change, one transaction per step", () => {
    const { writer } = setup();
    const a = writer();
    const views = [view(a.doc)];
    const edits: (() => void)[] = [
      () => { a.doc.state.count.set(3); },
      () => { a.doc.transact(() => { for (const item of ["a", "b", "c", "d"]) a.doc.state.items.push(item); }); },
      () => { a.doc.state.items.move(0, 3); },
      () => { a.doc.state.items.set(1, "C"); },
      () => { a.doc.transact(() => { a.doc.state.items.delete(0); a.doc.state.items.delete(0); }); },
      () => { a.doc.state.body.insert(0, "hello world"); },
      () => { a.doc.state.body.delete(2, 6); },
      () => { a.doc.state.tags.set("x", "1"); },
      () => { a.doc.transact(() => { a.doc.state.tags.set("x", "2"); a.doc.state.tags.set("y", "3"); }); },
      () => { a.doc.state.tags.delete("x"); },
    ];
    for (const edit of edits) { edit(); views.push(view(a.doc)); }
    assert.deepEqual([a.history.canUndo, a.history.canRedo], [true, false]);
    for (let index = views.length - 1; index > 0; index--) {
      assert.equal(a.history.undo(), true);
      assert.equal(view(a.doc), views[index - 1], `undo back to step ${index - 1}`);
    }
    assert.deepEqual([a.history.undo(), a.history.canUndo, a.history.canRedo], [false, false, true]);
    for (let index = 1; index < views.length; index++) {
      assert.equal(a.history.redo(), true);
      assert.equal(view(a.doc), views[index], `redo to step ${index}`);
    }
    assert.equal(a.history.redo(), false);
    a.send(); a.receive();
    assert.equal(view(a.doc), views.at(-1));
  });

  it("reinserts deleted elements at their place and follows them through later steps", () => {
    const { writer, server } = setup();
    const a = writer();
    a.doc.transact(() => { for (const item of ["a", "b", "c"]) a.doc.state.items.push(item); });
    a.doc.state.body.insert(0, "abc");
    a.history.stopCapturing();
    a.doc.state.items.set(1, "B");
    a.doc.state.items.delete(1);
    a.doc.state.body.delete(1, 1);
    a.history.undo(); a.history.undo();
    assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.body.toString()], [["a", "B", "c"], "abc"]);
    a.history.undo();
    assert.deepEqual(a.doc.state.items.toArray(), ["a", "b", "c"], "the set is undone on the reinserted element");
    a.history.undo(); a.history.undo();
    assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.body.toString()], [[], ""], "the reinserted elements are removed");
    for (let index = 0; index < 5; index++) a.history.redo();
    assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.body.toString()], [["a", "c"], "ac"]);
    a.send();
    assert.deepEqual(server.snapshot().data.items.values, ["a", "c"]);
  });

  it("skips what another writer changed since, and moves on to the next step that still applies", () => {
    const { writer } = setup();
    const a = writer(), b = writer();
    a.doc.transact(() => { a.doc.state.items.push("x"); a.doc.state.items.push("y"); a.doc.state.tags.set("k", "a"); });
    a.send(); a.receive(); b.receive();
    a.doc.state.count.set(1);
    a.doc.state.tags.set("k", "mine");
    a.doc.state.items.set(0, "X");
    a.doc.state.items.move(1, 0);
    a.send(); b.receive();
    b.doc.transact(() => {
      b.doc.state.tags.set("k", "theirs");
      b.doc.state.items.set(1, "theirs");
      b.doc.state.items.move(0, 1);
    });
    b.send(); a.receive();
    assert.deepEqual(a.doc.state.items.toArray(), ["theirs", "y"]);
    // The move, the set and the tag were all changed since: undo skips those steps and reverts the count.
    assert.equal(a.history.undo(), true);
    assert.equal(view(a.doc), JSON.stringify([0, ["theirs", "y"], "", { k: "theirs" }]));
    assert.equal(a.history.canUndo, true, "the first step still applies");
    // The first step inserted x and y and set the tag: both elements are still visible, so they go;
    // the tag was changed since, so it stays.
    assert.equal(a.history.undo(), true);
    assert.deepEqual([a.doc.state.items.toArray(), a.doc.state.tags.toObject()], [[], { k: "theirs" }]);
    assert.deepEqual([a.history.undo(), a.history.canUndo], [false, false]);
    // Steps that a peer's later change voided entirely are dropped on the way to one that applies.
    a.doc.state.count.set(7);
    a.doc.state.items.push("p");
    a.doc.state.items.set(0, "P");
    a.send(); b.receive();
    b.doc.state.items.delete(0); b.send(); a.receive();
    assert.equal(a.history.undo(), true);
    assert.deepEqual([a.doc.state.count.value, a.doc.state.items.toArray(), a.history.canUndo], [0, [], false]);
  });

  it("merges local changes within captureTimeout, until stopCapturing or an undo", () => {
    mock.timers.enable({ apis: ["Date"], now: 1000 });
    try {
      const { writer } = setup();
      const a = writer({ captureTimeout: 500 });
      a.doc.state.body.insert(0, "a");
      mock.timers.tick(400);
      a.doc.state.body.insert(1, "b");
      mock.timers.tick(499);
      a.doc.state.body.insert(2, "c");
      mock.timers.tick(500);
      a.doc.state.body.insert(3, "d");
      a.history.stopCapturing();
      a.doc.state.body.insert(4, "e");
      a.history.undo();
      a.doc.state.body.insert(4, "f");
      a.doc.state.body.insert(5, "g");
      assert.equal(a.doc.state.body.toString(), "abcdfg");
      assert.equal(a.history.canRedo, false, "a new change clears redo");
      const steps: string[] = [];
      while (a.history.undo()) steps.push(a.doc.state.body.toString());
      assert.deepEqual(steps, ["abcd", "abc", ""], "f and g merged; d alone; a, b and c merged");
    } finally {
      mock.timers.reset();
    }
  });

  it("records only its own tracked paths, and undoes through server transformations", () => {
    const { writer } = setup((batch) => batch.operations.map((operation) =>
      operation.type === "value/set" ? { ...operation, value: Math.min(operation.value, 10) } : operation));
    const a = writer({ paths: ["count", "items"] }), b = writer();
    a.doc.state.tags.set("ignored", "1");
    assert.equal(a.history.canUndo, false, "untracked paths are not recorded");
    b.doc.state.count.set(5); b.send(); a.receive();
    assert.equal(a.history.canUndo, false, "peers' changes are not recorded");
    a.doc.state.count.set(12);
    a.send(); a.receive();
    assert.equal(a.doc.state.count.value, 10, "the server clamped it");
    assert.equal(a.history.undo(), false, "the value is no longer what this writer set");
    assert.equal(a.doc.state.count.value, 10);
    assert.throws(() => createUndoManager(a.doc), /already has an undo manager/);
    assert.throws(() => b.doc.transact(() => createUndoManager(b.doc)), /inside a transaction/);
    // @ts-expect-error Paths are the document's keys; the runtime check covers untyped callers.
    assert.throws(() => createUndoManager(b.doc, { paths: ["nope"] }), /Unknown document path: nope/);
  });

  it("throws while blocked or inside a transaction, leaving its steps, and stops after destroy", () => {
    const { writer, server } = setup();
    const a = writer();
    const changes: number[] = [];
    const stop = a.history.on("change", () => changes.push(changes.length));
    a.doc.state.items.push("x");
    a.doc.state.items.set(0, "y");
    assert.throws(() => a.doc.transact(() => a.history.undo()), /inside a transaction/);
    // Reject the insertion: the pending set now targets an unknown element and blocks.
    a.doc.receive(server.reject(a.batches.shift()!).commit);
    assert.notEqual(a.doc.replayConflict, null);
    assert.throws(() => a.history.undo(), /blocked/);
    assert.equal(a.history.canUndo, true);
    assert.equal(changes.length, 2);
    stop();
    a.history.destroy();
    assert.throws(() => a.history.undo(), /destroyed/);
    assert.doesNotThrow(() => { a.history.startGroup()(); }, "only undo() and redo() throw after destroy()");
    const again: UndoManager = createUndoManager(a.doc);
    assert.equal(again.canUndo, false);
    again.destroy(); again.destroy();
  });

  it("undoes past a mark that was cancelled with the text it was on", () => {
    const Marked = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });
    const server = createServer(Marked);
    const batches: ClientBatch<DocumentOperation<typeof Marked.definition>>[] = [];
    const doc = createClient(Marked, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { batches.push(batch); } });
    const history = createUndoManager(doc, { captureTimeout: 0 });
    const next = (cancel: boolean) => { const batch = batches.shift()!; doc.receive((cancel ? server.reject(batch) : server.receive(batch)).commit); };
    doc.state.body.insert(0, "kept");
    doc.state.body.format(0, 4, "bold", true);
    next(false);
    next(false);
    doc.state.body.insert(4, " refused");
    doc.state.body.format(5, 7, "bold", null);
    next(true);
    assert.equal(doc.replayConflict?.batch.seq, 4, "the mark names text that never was");
    next(true);
    assert.deepEqual(doc.state.body.toDelta(), [{ insert: "kept", attributes: { bold: true } }]);
    assert.equal(history.undo(), true);
    assert.deepEqual(doc.state.body.toDelta(), [{ insert: "kept" }]);
    assert.equal(history.undo(), true, "skips the steps without an effect");
    assert.equal(doc.state.body.toString(), "");
    assert.equal(history.canUndo, false);
    assert.equal(history.redo(), true);
    assert.equal(history.redo(), true);
    assert.deepEqual(doc.state.body.toDelta(), [{ insert: "kept", attributes: { bold: true } }]);
  });

  it("returns to every earlier view for one writer under random edits, undos and redos", () => {
    for (let seed = 1; seed <= 30; seed++) {
      let state = seed;
      const random = () => { state = (state * 1103515245 + 12345) % 2 ** 31; return state / 2 ** 31; };
      const pick = (length: number) => Math.floor(random() * length);
      const { writer } = setup();
      const a = writer();
      const done = [view(a.doc)], undone: string[] = [];
      for (let round = 0; round < 60; round++) {
        const roll = random();
        if (roll < 0.15 && done.length > 1) {
          assert.equal(a.history.undo(), true);
          undone.push(done.pop()!);
          assert.equal(view(a.doc), done.at(-1), `seed ${seed} round ${round}: undo`);
        } else if (roll < 0.25 && undone.length > 0) {
          assert.equal(a.history.redo(), true);
          done.push(undone.pop()!);
          assert.equal(view(a.doc), done.at(-1), `seed ${seed} round ${round}: redo`);
        } else {
          let recorded = false;
          const stop = a.history.on("change", () => { recorded = true; });
          a.doc.transact(() => {
            for (let count = 1 + pick(3); count > 0; count--) randomEdit(a.doc, pick, random);
          });
          stop();
          // A batch that left the view unchanged with new IDs, such as retyping a deleted letter, is still a step.
          if (!recorded) { assert.equal(view(a.doc), done.at(-1), `seed ${seed} round ${round}: unrecorded change`); continue; }
          done.push(view(a.doc));
          undone.length = 0;
        }
        if (random() < 0.3) { a.send(); a.receive(); }
      }
    }
  });

  it("converges two writers that edit, undo and redo concurrently", () => {
    for (let seed = 1; seed <= 30; seed++) {
      let state = seed;
      const random = () => { state = (state * 1103515245 + 12345) % 2 ** 31; return state / 2 ** 31; };
      const pick = (length: number) => Math.floor(random() * length);
      const { writer, server } = setup();
      const writers = [writer(), writer()];
      for (let round = 0; round < 80; round++) {
        const w = writers[pick(2)]!;
        const roll = random();
        if (roll < 0.2) w.history.undo();
        else if (roll < 0.3) w.history.redo();
        else w.doc.transact(() => { randomEdit(w.doc, pick, random); });
        if (random() < 0.4) w.send();
        if (random() < 0.4) w.receive();
      }
      for (const w of writers) w.send();
      for (const w of writers) w.receive();
      const { data } = server.snapshot();
      const expected = JSON.stringify([data.count, data.items.values, data.body.value, data.tags]);
      for (const w of writers) assert.equal(view(w.doc), expected, `seed ${seed}`);
    }
  });
});

describe("Undo limits, groups and exclusions", () => {
  it("keeps at most maxSteps undo and redo steps, dropping the oldest", () => {
    const { writer } = setup();
    const a = writer({ maxSteps: 3 });
    for (let count = 1; count <= 5; count++) a.doc.state.count.set(count);
    let undone = 0;
    while (a.history.undo()) undone++;
    assert.deepEqual([undone, a.doc.state.count.value], [3, 2], "steps 1 and 2 were dropped");
    let redone = 0;
    while (a.history.redo()) redone++;
    assert.deepEqual([redone, a.doc.state.count.value], [3, 5]);
    for (const maxSteps of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createUndoManager(createClient(Doc, { clientId: "x", onBatch() {} }), { maxSteps }), RangeError);
    }
    // @ts-expect-error Options are numbers; a wrong type is a TypeError, a wrong number a RangeError.
    assert.throws(() => createUndoManager(createClient(Doc, { clientId: "x", onBatch() {} }), { captureTimeout: "0" }), TypeError);
    const unlimited = createUndoManager(createClient(Doc, { clientId: "y", onBatch() {} }), { maxSteps: Infinity });
    unlimited.destroy();
  });

  it("defaults to 1000 steps", () => {
    const doc = createClient(Doc, { clientId: "z", onBatch() {} });
    const history = createUndoManager(doc, { captureTimeout: 0 });
    for (let count = 1; count <= 1001; count++) doc.state.count.set(count);
    let undone = 0;
    while (history.undo()) undone++;
    assert.deepEqual([undone, doc.state.count.value], [1000, 1]);
  });

  it("merges a group's changes into one step however far apart, and nests", () => {
    mock.timers.enable({ apis: ["Date"], now: 1000 });
    try {
      const { writer } = setup();
      const a = writer({ captureTimeout: 500 });
      a.doc.state.items.push("before");
      const end = a.history.startGroup();
      a.doc.state.items.push("a");
      mock.timers.tick(10_000);
      const inner = a.history.startGroup();
      a.doc.state.items.push("b");
      inner(); inner();
      mock.timers.tick(10_000);
      a.doc.state.items.push("c");
      end(); end();
      a.doc.state.items.push("after");
      assert.equal(a.history.undo(), true);
      assert.deepEqual(a.doc.state.items.toArray(), ["before", "a", "b", "c"], "the change after a group is its own step");
      assert.equal(a.history.undo(), true);
      assert.deepEqual(a.doc.state.items.toArray(), ["before"], "the group is one step, apart from the change before it");
    } finally {
      mock.timers.reset();
    }
  });

  it("ends open groups on undo, so a stale end does not reopen them", () => {
    const { writer } = setup();
    const a = writer();
    a.doc.state.count.set(1);
    const end = a.history.startGroup();
    a.doc.state.count.set(2);
    a.history.undo();
    assert.equal(a.doc.state.count.value, 1);
    a.doc.state.count.set(3);
    const next = a.history.startGroup();
    a.doc.state.count.set(4);
    end(); // Stale: must not end the new group, so 5 still joins 4's step (captureTimeout is 0 here).
    a.doc.state.count.set(5);
    next();
    a.history.undo();
    assert.equal(a.doc.state.count.value, 3, "4 and 5 formed one group step");
    a.history.stopCapturing();
    assert.doesNotThrow(() => { a.history.startGroup()(); });
  });

  it("does not record ignored changes or clear redo, but still sends them", () => {
    const { writer, server } = setup();
    const a = writer();
    a.doc.state.count.set(1);
    a.doc.state.tags.set("k", "mine");
    a.history.undo();
    assert.equal(a.history.canRedo, true);
    const result = a.history.ignore(() => { a.doc.state.tags.set("k", "layout"); a.doc.state.items.push("auto"); return 42; });
    assert.equal(result, 42);
    assert.equal(a.history.canRedo, true, "ignored changes keep redo");
    a.send();
    assert.deepEqual(server.snapshot().data.items.values, ["auto"], "ignored changes are still sent");
    assert.equal(a.history.redo(), false, "the tag was changed since by the ignored change, so redo skips it");
    assert.equal(a.doc.state.tags.get("k"), "layout");
    assert.equal(a.history.undo(), true);
    assert.deepEqual([a.doc.state.count.value, a.doc.state.items.toArray()], [0, ["auto"]], "the ignored insert is not undone");
    const failure = new Error("callback failed");
    assert.throws(() => a.history.ignore(() => { throw failure; }), (error) => error === failure);
    a.doc.state.count.set(5);
    assert.equal(a.history.canUndo, true, "recording resumes after a throwing callback");
    assert.throws(() => a.doc.transact(() => a.history.ignore(() => {})), /inside a transaction/);
  });
});

function randomEdit(doc: ClientDocument<Shape>, pick: (length: number) => number, random: () => number): void {
  const { items, body, tags, count } = doc.state;
  switch (pick(8)) {
    case 0: count.set(pick(5)); break;
    case 1: items.insert(pick(items.length + 1), `i${pick(100)}`); break;
    case 2: if (items.length > 0) items.delete(pick(items.length)); break;
    case 3: if (items.length > 0) items.set(pick(items.length), `s${pick(100)}`); break;
    case 4: if (items.length > 1) items.move(pick(items.length), pick(items.length)); break;
    case 5: body.insert(pick(body.length + 1), random() < 0.2 ? "😀" : "xyz".slice(0, 1 + pick(3))); break;
    case 6: if (body.length > 0) { const at = pick(body.length); body.delete(at, 1 + pick(Math.min(3, body.length - at))); } break;
    default: if (random() < 0.5) tags.set(`k${pick(3)}`, `v${pick(10)}`); else tags.delete(`k${pick(3)}`);
  }
}

describe("Undo Text formatting", () => {
  const Rich = defineDocument({
    body: text({ marks: { bold: { expand: "after" }, italic: { expand: "both" }, link: { expand: "none" },
      toString: { expand: "none" }, ["__proto__"]: { expand: "none" } },
      blocks: { heading: {}, list: {}, constructor: {} } }),
  });
  type RichShape = typeof Rich.definition;
  type RichBatch = ClientBatch<DocumentOperation<RichShape>>;
  const delta = (doc: ClientDocument<RichShape>) => JSON.stringify(doc.state.body.toDelta());
  const paragraphs = (doc: ClientDocument<RichShape>) => JSON.stringify(doc.state.body.blocks().map(({ attributes }) => attributes));
  const both = (doc: ClientDocument<RichShape>) => delta(doc) + paragraphs(doc);

  function richSetup() {
    const server = createServer(Rich);
    const log: ServerCommit<DocumentOperation<RichShape>>[] = [];
    return () => {
      const batches: RichBatch[] = [];
      const doc = createClient(Rich, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { batches.push(batch); } });
      let received = server.snapshot().serverSeq;
      const history = createUndoManager(doc, { captureTimeout: 0 });
      return {
        doc, history, batches,
        send() { for (const batch of batches.splice(0)) log.push(server.receive(decodeClientBatch(Rich, json(batch))).commit); },
        receive() {
          for (const commit of log) {
            if (commit.serverSeq <= received) continue;
            doc.receive(decodeServerCommit(Rich, json(commit)));
            received = commit.serverSeq;
          }
        },
      };
    };
  }

  it("undoes and redoes formatting whose keys are also on Object.prototype", () => {
    const open = richSetup();
    const a = open(), b = open();
    const body = a.doc.state.body;
    body.insert(0, "Line");
    a.send(); a.receive(); b.receive();
    const plain = both(a.doc);
    a.doc.transact(() => {
      body.format(0, 4, "toString", true);
      body.format(0, 4, "__proto__", "own");
      body.formatBlocks(0, 0, "constructor", 1);
    });
    a.send(); a.receive(); b.receive();
    const formatted = both(a.doc);
    assert.notEqual(formatted, plain);
    assert.equal(a.history.undo(), true);
    assert.equal(a.batches.length, 1);
    const { operations } = decodeClientBatch(Rich, json(a.batches[0]));
    assert.equal(operations.length, 3);
    assert.ok(operations.every((op) => (op.type === "text/mark" || op.type === "text/block") && op.value === null));
    a.send(); a.receive(); b.receive();
    assert.equal(both(a.doc), plain);
    assert.equal(both(b.doc), plain);
    assert.equal(a.history.redo(), true);
    a.send(); a.receive(); b.receive();
    assert.equal(both(a.doc), formatted);
    assert.equal(both(b.doc), formatted);
  });

  it("undoes and redoes a mark, restoring each element's earlier value", () => {
    const a = richSetup()();
    a.doc.state.body.insert(0, "Hello world");
    a.doc.state.body.format(0, 11, "link", "https://a");
    const linked = delta(a.doc);
    a.doc.state.body.format(6, 5, "link", "https://b");
    a.doc.state.body.format(0, 11, "bold", true);
    const views = [linked, delta(a.doc)];
    assert.equal(a.history.undo(), true);
    assert.equal(a.history.undo(), true);
    assert.equal(delta(a.doc), views[0]);
    assert.equal(a.history.redo(), true);
    assert.equal(a.history.redo(), true);
    assert.equal(delta(a.doc), views[1]);
    let recorded = false;
    a.history.on("change", () => { recorded = true; });
    a.doc.state.body.format(0, 5, "bold", true);
    assert.equal(recorded, false, "a mark that changes nothing is no step");
  });

  it("keeps what another writer formatted since", () => {
    const writer = richSetup();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "Hello world");
    a.send(); b.receive();
    a.doc.state.body.format(0, 11, "link", "https://a");
    a.send(); b.receive();
    b.doc.state.body.format(6, 5, "link", "https://b");
    b.send(); a.receive();
    assert.equal(a.history.undo(), true);
    assert.equal(delta(a.doc), JSON.stringify([{ insert: "Hello " }, { insert: "world", attributes: { link: "https://b" } }]));
  });

  it("stops an undone mark from expanding, and redo makes it expand again", () => {
    const a = richSetup()();
    const body = a.doc.state.body;
    body.insert(0, "Hello world");
    body.format(6, 5, "bold", true); // Ends at the end of the text, so typing there continues it.
    body.format(0, 5, "italic", true);
    a.history.undo();
    a.history.undo();
    a.history.redo();
    a.history.redo();
    body.insert(11, "!");
    body.insert(5, "X");
    assert.equal(delta(a.doc), JSON.stringify([{ insert: "HelloX", attributes: { italic: true } }, { insert: " " },
      { insert: "world!", attributes: { bold: true } }]));
    for (let step = 0; step < 4; step++) a.history.undo(); // The insertions, then the marks.
    body.insert(11, "!");
    body.insert(5, "X");
    assert.equal(delta(a.doc), JSON.stringify([{ insert: "HelloX world!" }]));
  });

  it("reverts text others typed into the mark since, and keeps what was formatted before", () => {
    const writer = richSetup();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "Hello world");
    a.doc.state.body.format(0, 5, "bold", true);
    a.send(); b.receive();
    a.doc.transact(() => {
      a.doc.state.body.format(0, 11, "bold", true);
      a.doc.state.body.format(0, 11, "italic", true);
    });
    a.send(); b.receive();
    b.doc.state.body.insert(0, ">"); // At the italic mark's start, which expands before.
    b.doc.state.body.insert(7, "big "); // ">Hello big world"
    b.send(); a.receive();
    assert.equal(delta(a.doc), JSON.stringify([{ insert: ">", attributes: { italic: true } },
      { insert: "Hello big world", attributes: { bold: true, italic: true } }]));
    a.history.undo(); // Both marks: one step.
    assert.equal(delta(a.doc), JSON.stringify([{ insert: ">" }, { insert: "Hello", attributes: { bold: true } },
      { insert: " big world" }]));
  });

  it("undoes paragraph attributes, keeps what others set since, and restores a merged paragraph's", () => {
    const writer = richSetup();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "Title\none\ntwo");
    a.send(); b.receive();
    a.doc.state.body.formatBlocks(0, 0, "heading", 1);
    a.doc.state.body.formatBlocks(6, 7, "list", "bullet");
    a.send(); b.receive();
    b.doc.state.body.formatBlocks(10, 0, "list", "ordered"); // B changes "two" since
    b.send(); a.receive();
    assert.equal(a.history.undo(), true); // The list step: only "one" goes back
    assert.equal(paragraphs(a.doc), JSON.stringify([{ heading: 1 }, {}, { list: "ordered" }]));
    a.doc.state.body.delete(5); // Merge "one" into "Title"
    assert.equal(paragraphs(a.doc), JSON.stringify([{ heading: 1 }, { list: "ordered" }]));
    a.doc.state.body.formatBlocks(9, 0, "list", "bullet");
    a.doc.state.body.delete(8); // Merge "two", which has a list attribute, into "Titleone"
    a.history.undo();
    assert.equal(paragraphs(a.doc), JSON.stringify([{ heading: 1 }, { list: "bullet" }]));
    a.history.redo();
    a.history.undo();
    assert.equal(paragraphs(a.doc), JSON.stringify([{ heading: 1 }, { list: "bullet" }]));
  });

  it("undoes a mark on text that undo put back, inside or outside the mark's edges", () => {
    const a = richSetup()();
    const body = a.doc.state.body;
    body.insert(0, "yz");
    body.format(0, 2, "link", "https://2");
    body.format(1, 1, "link", "https://1");
    body.delete(1); // "z", the second link's only element
    a.history.undo(); // Back, with a new ID after its tombstone: outside the second link's end
    a.history.undo(); // The second link
    assert.equal(delta(a.doc), JSON.stringify([{ insert: "yz", attributes: { link: "https://2" } }]));

    body.delete(0, 2);
    body.insert(0, "xyz");
    body.format(0, 1, "italic", true);
    body.format(1, 2, "italic", true); // Starts right after "x": italic expands before
    body.delete(0); // "x"
    a.history.undo(); // Back, after its tombstone: now inside the second italic's start
    a.history.undo(); // The second italic: "x" keeps the italic it had
    assert.equal(delta(a.doc), JSON.stringify([{ insert: "x", attributes: { italic: true } }, { insert: "yz" }]));
  });

  it("gives deleted text back its marks, including marks that do not expand", () => {
    const a = richSetup()();
    a.doc.state.body.insert(0, "Hello world!");
    a.doc.state.body.format(6, 5, "link", "https://w");
    a.doc.state.body.format(0, 5, "bold", true);
    const before = delta(a.doc);
    a.doc.state.body.delete(3, 8);
    assert.equal(a.history.undo(), true);
    assert.equal(delta(a.doc), before);
    assert.equal(a.history.redo(), true);
    assert.equal(a.history.undo(), true);
    assert.equal(delta(a.doc), before);
  });

  it("returns to every earlier view under random edits, marks and paragraph attributes", () => {
    for (let seed = 1; seed <= 30; seed++) {
      let state = seed;
      const random = () => { state = (state * 1103515245 + 12345) % 2 ** 31; return state / 2 ** 31; };
      const pick = (length: number) => Math.floor(random() * length);
      const a = richSetup()();
      const body = a.doc.state.body;
      const done = [both(a.doc)], undone: string[] = [];
      for (let round = 0; round < 60; round++) {
        const roll = random();
        if (roll < 0.15 && done.length > 1) {
          assert.equal(a.history.undo(), true);
          undone.push(done.pop()!);
          assert.equal(both(a.doc), done.at(-1), `seed ${seed} round ${round}: undo`);
        } else if (roll < 0.25 && undone.length > 0) {
          assert.equal(a.history.redo(), true);
          done.push(undone.pop()!);
          assert.equal(both(a.doc), done.at(-1), `seed ${seed} round ${round}: redo`);
        } else {
          let recorded = false;
          const stop = a.history.on("change", () => { recorded = true; });
          const edit = random();
          if (edit < 0.35 || body.length === 0) body.insert(pick(body.length + 1), ["x", "yz", "\n", "a\nb"][pick(4)]!);
          else if (edit < 0.55) { const index = pick(body.length); body.delete(index, 1 + pick(Math.min(3, body.length - index))); }
          else if (edit < 0.7) {
            const index = pick(body.length + 1), count = pick(body.length - index + 1);
            if (random() < 0.5) body.formatBlocks(index, count, "heading", random() < 0.7 ? 1 + pick(2) : null);
            else body.formatBlocks(index, count, "list", random() < 0.7 ? "bullet" : null);
          } else {
            const index = pick(body.length), count = 1 + pick(body.length - index);
            if (random() < 0.5) body.format(index, count, "bold", random() < 0.7 ? true : null);
            else body.format(index, count, "link", random() < 0.7 ? `https://${pick(3)}` : null);
          }
          stop();
          if (!recorded) { assert.equal(both(a.doc), done.at(-1), `seed ${seed} round ${round}: unrecorded change`); continue; }
          done.push(both(a.doc));
          undone.length = 0;
        }
        if (random() < 0.3) { a.send(); a.receive(); }
      }
    }
  });
});
