// Tables: rows and columns in a Map, the text of the cells in a Text.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CollectionConflictError, createClient, createServer, createUndoManager, defineActions, defineDocument, restoreSnapshot, text,
  type ClientBatch, type DocumentOperation, type JsonValue, type PayloadSchema, type ServerDocument, type ServerResolver,
} from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { fuzzSeeds, seededRandom } from "./random.ts";

const tables = defineTables({ marks: { bold: { expand: "after" } } });
const Note = defineDocument({ body: text(), ...tables.collections });
type Shape = typeof Note.definition;

const any = <T extends JsonValue>(): PayloadSchema<T> => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test passes only its own arguments.
  "~standard": { version: 1, vendor: "test", validate: (input) => ({ value: input as T }) },
});
const actions = defineActions(Note, {
  setCell: {
    args: any<{ row: string; column: string; value: string }>(),
    run(state, { row, column, value }, { refuse }) {
      const table = tables.open(state, "t");
      if (!table.rows.includes(row) || !table.columns.includes(column)) refuse("gone");
      table.setText(row, column, value);
    },
  },
});

function createNote(rows: readonly string[], columns: readonly string[], resolve?: ServerResolver<Shape>) {
  const server = createServer(Note, { actions, ...(resolve === undefined ? {} : { resolve }), onActionError(error) { throw error; } });
  server.write((state) => {
    const table = tables.open(state, "t");
    for (const column of columns) table.addColumn(column);
    for (const row of rows) table.addRow(row);
  });
  return server;
}

function connect(server: ServerDocument<Shape>) {
  const sent: ClientBatch<DocumentOperation<Shape>>[] = [];
  const snapshot = server.snapshot();
  const doc = createClient(Note, { clientId: server.openClient(), snapshot, onBatch(batch) { sent.push(batch); } });
  const history = createUndoManager(doc, { captureTimeout: 0 });
  let seen = snapshot.serverSeq;
  return {
    doc, history, table: tables.open(doc.state, "t"),
    /** Sends what is waiting, and cancels what no longer fits, as `rejectConflicting()` does. */
    send() {
      for (this.receive(); sent.length > 0; this.receive()) {
        const batch = sent.shift()!;
        if (doc.replayConflict?.batch.seq === batch.seq) server.reject(batch);
        else server.receive(batch);
      }
    },
    receive() { for (const commit of server.commitsSince(seen)!) { doc.receive(commit); seen = commit.serverSeq; } },
    /** Types at the end of a cell that has a line, as an editor does. */
    type(row: string, column: string, typed: string) {
      const line = doc.state.tableCells.blocks().find(({ attributes }) => attributes.cell === `t/${row}/${column}`)!;
      doc.state.tableCells.insert(line.index + line.length, typed);
    },
  };
}
type Writer = ReturnType<typeof connect>;

/** Sends everything both ways, twice: undoing an action can send a correction. */
function sync(...writers: readonly Writer[]) {
  for (let round = 0; round < 3; round++) {
    for (const writer of writers) writer.send();
    for (const writer of writers) writer.receive();
  }
}

describe("a table", () => {
  it("adds, moves and deletes rows and columns, and sets text", () => {
    const { doc, table } = connect(createNote([], []));
    doc.transact(() => {
      table.addColumn("name", { header: true });
      table.addColumn("age");
      table.addRow("head", { header: true });
      table.addRow("bob");
      table.addRow("ann", { before: "bob" });
      table.setText("head", "name", "Name");
      table.setText("head", "age", "Age");
      table.setText("ann", "name", "Ann");
      table.setText("bob", "age", "31");
    });
    assert.deepEqual(table.toArray(), [["Name", "Age"], ["Ann", ""], ["", "31"]]);
    assert.deepEqual([table.rows, table.columns], [["head", "ann", "bob"], ["name", "age"]]);
    assert.deepEqual([table.headerRows, table.headerColumns], [["head"], ["name"]]);

    table.setRowHeader("bob", true);
    table.setRowHeader("head", false);
    table.setColumnHeader("name", false);
    assert.deepEqual([table.headerRows, table.headerColumns], [["bob"], []]);
    table.setRowHeader("bob", false);
    table.setRowHeader("head", true);
    assert.throws(() => { table.setRowHeader("eve", true); }, /has no row eve/);
    assert.throws(() => { table.setColumnHeader("eve", true); }, /has no column eve/);

    table.moveRow("bob", "ann");
    table.moveRow("head", null);
    table.moveColumn("age", "name");
    assert.deepEqual(table.toArray(), [["31", ""], ["", "Ann"], ["Age", "Name"]]);
    assert.deepEqual(table.headerRows, ["head"]);

    table.deleteRow("ann");
    table.deleteColumn("name");
    assert.deepEqual(table.toArray(), [["31"], ["Age"]]);
    assert.equal(table.text("ann", "age"), "");
  });

  it("writes nothing for what does not change", () => {
    const { doc, table } = connect(createNote(["1", "2"], ["a"]));
    table.setText("1", "a", "x");
    for (const edit of [
      () => { table.setText("1", "a", "x"); }, () => { table.setText("2", "a", ""); }, () => { table.moveRow("1", "2"); },
      () => { table.moveRow("1", "1"); }, () => { table.moveRow("2", null); }, () => { table.deleteRow("3"); },
      () => { table.setRowHeader("1", false); },
    ]) assert.equal(doc.track(edit).batch, undefined);
  });

  it("makes one batch and one undo step of each change", () => {
    const { doc, history, table } = connect(createNote(["1"], ["a"]));
    let batches = 0;
    doc.on("change", () => { batches++; });
    table.setText("1", "a", "one\ntwo");
    assert.equal(batches, 1);
    history.undo();
    assert.deepEqual(table.toArray(), [[""]]);
    history.redo();
    assert.deepEqual(table.toArray(), [["one\ntwo"]]);
  });

  it("holds several paragraphs in a cell, and none in its neighbors", () => {
    const { doc, table } = connect(createNote(["1"], ["a", "b"]));
    table.setText("1", "b", "right");
    for (const value of ["one", "one\ntwo", "\none\n\ntwo\n", "\n", "two", "", "👍\n👍👍", "👍"]) {
      table.setText("1", "a", value);
      assert.deepEqual(table.toArray(), [[value, "right"]]);
    }
    // Each run ends with an empty paragraph outside the cells.
    assert.deepEqual(doc.state.tableCells.blocks().map(({ attributes, length }) => attributes.cell ?? length),
      [0, "t/1/a", 0, "t/1/b", 0]);
  });

  it("keeps the marks of text that stays", () => {
    const { doc, table } = connect(createNote(["1"], ["a"]));
    table.setText("1", "a", "big sale");
    doc.state.tableCells.format(1, 3, "bold", true);
    table.setText("1", "a", "big summer sale");
    assert.deepEqual(doc.state.tableCells.toDelta(1, "big summer sale".length), [{ insert: "big", attributes: { bold: true } }, { insert: " summer sale" }]);
  });

  it("does not mix up tables", () => {
    const { doc, table } = connect(createNote(["1"], ["a"]));
    const other = tables.open(doc.state, "t2");
    other.addColumn("a");
    other.addRow("1");
    other.setText("1", "a", "other");
    assert.deepEqual([table.toArray(), other.toArray()], [[[""]], [["other"]]]);
    assert.deepEqual(tables.read(doc.state, "none").toArray(), []);
  });

  it("refuses IDs that do not fit, and rows and columns that are not there or there already", () => {
    const { doc, table } = connect(createNote(["1"], ["a"]));
    for (const id of ["", "a/b"]) {
      assert.throws(() => { table.addRow(id); }, TypeError);
      assert.throws(() => { table.addColumn(id); }, TypeError);
      assert.throws(() => tables.open(doc.state, id), TypeError);
    }
    assert.throws(() => { table.addRow("1"); }, /already has a row 1/);
    assert.throws(() => { table.addColumn("a"); }, /already has a column a/);
    assert.throws(() => { table.moveRow("2", null); }, /no row 2/);
    assert.throws(() => { table.moveColumn("b", null); }, /no column b/);
    assert.throws(() => { table.setText("2", "a", "x"); }, /no row 2/);
    assert.throws(() => { table.setText("1", "b", "x"); }, /no column b/);
    // @ts-expect-error -- A cell holds text.
    assert.throws(() => { table.setText("1", "a", 5); }, TypeError);
    assert.throws(() => defineTables({ blocks: { cell: {} } }), TypeError);
  });

  it("refuses other data in its collections, also on the server", () => {
    const { doc } = connect(createNote(["1"], ["a"]));
    for (const line of [{ rank: "" }, { rank: "a1", header: false }, { rank: "a1", width: 3 }]) {
      // @ts-expect-error -- Not a row.
      assert.throws(() => { doc.state.tables.set("t/r/2", line); }, TypeError);
    }
    for (const cell of ["t", "t/1", "t//a", "t/1/a/b"]) {
      assert.throws(() => { doc.state.tableCells.formatBlocks(0, 0, "cell", cell); }, TypeError);
    }
  });

  it("can be read in a check, which can keep the last column", () => {
    const server = createServer(Note, {
      checks: {
        lastColumn: {
          paths: ["tables"],
          test({ before, after, reject }) {
            if (tables.read(before, "t").columns.length > 0 && tables.read(after, "t").columns.length === 0) reject();
          },
        },
      },
    });
    server.write((state) => {
      const table = tables.open(state, "t");
      table.addRow("1");
      table.addColumn("a");
      table.addColumn("b");
    });
    const ann = connect(server), bob = connect(server);
    ann.table.deleteColumn("a");
    bob.table.deleteColumn("b");
    sync(ann, bob);
    assert.deepEqual([ann.table.columns, bob.table.columns], [["b"], ["b"]]);
  });

  it("comes back with an older snapshot", () => {
    const server = createNote(["1", "2"], ["a", "b"]), writer = connect(server), { doc, table } = writer;
    table.setText("1", "a", "x\ny");
    table.setText("2", "b", "z");
    sync(writer);
    const snapshot = server.snapshot(), was = table.toArray();
    table.deleteRow("1");
    table.setText("2", "b", "changed");
    restoreSnapshot(doc, snapshot);
    assert.deepEqual([table.rows, table.toArray()], [["1", "2"], was]);
  });
});

describe("a table in an action", () => {
  it("reads as before after the action is refused", () => {
    const { doc, table } = connect(createNote(["1"], ["a", "b"]));
    table.setText("1", "a", "x");
    const fill = defineActions(Note, {
      fill: {
        args: any<null>(),
        run(state, _args, { refuse }) {
          const open = tables.open(state, "t");
          open.setText("1", "a", "y");
          open.setText("1", "b", "z");
          refuse("no");
        },
      },
    });
    doc.act(fill.fill, null);
    assert.deepEqual(table.toArray(), [["x", ""]]);
    table.setText("1", "b", "z");
    assert.deepEqual(table.toArray(), [["x", "z"]]);
  });

  it("replaces the text another writer gave the cell", () => {
    const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server);
    ann.doc.act(actions.setCell, { row: "1", column: "a", value: "5" });
    bob.doc.act(actions.setCell, { row: "1", column: "a", value: "6" });
    sync(ann, bob);
    assert.deepEqual([ann.table.toArray(), bob.table.toArray()], [[["6"]], [["6"]]]);
  });
});

describe("a table with several writers", () => {
  it("fills in a row and a column added at the same time", () => {
    const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server);
    ann.table.addRow("2");
    bob.table.addColumn("b");
    sync(ann, bob);
    ann.table.setText("2", "b", "x");
    sync(ann, bob);
    assert.deepEqual(bob.table.toArray(), [["", ""], ["", "x"]]);
  });

  it("keeps text in its cell while a row moves and a column goes", () => {
    const server = createNote(["1", "2"], ["a", "b"]), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "b", "one");
    ann.table.setText("1", "a", "gone");
    sync(ann, bob);
    ann.table.moveRow("1", null);
    ann.table.deleteColumn("a");
    bob.type("1", "b", "!");
    bob.type("1", "a", "?");
    sync(ann, bob);
    assert.deepEqual(ann.table.toArray(), [[""], ["one!"]]);
    ann.history.undo();
    assert.deepEqual(ann.table.toArray(), [["", ""], ["gone?", "one!"]]);
  });

  it("keeps both texts of two writers who start a cell, and leaves out one emptied again", () => {
    const server = createNote(["1"], ["a", "b"]), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "a", "Ann");
    ann.table.setText("1", "b", "right");
    bob.table.setText("1", "a", "Bob");
    sync(ann, bob);
    assert.deepEqual([ann.table.toArray(), bob.table.toArray()], [[["Bob\nAnn", "right"]], [["Bob\nAnn", "right"]]]);
    ann.history.undo();
    ann.history.undo();
    sync(ann, bob);
    assert.deepEqual(bob.table.toArray(), [["Bob", ""]]);
    // Ann's and Bob's lines are apart now, with a line of the other cell between them.
    ann.table.setText("1", "a", "one\ntwo");
    assert.deepEqual(ann.table.toArray(), [["one\ntwo", ""]]);
  });

  for (const first of ["Ann", "Bob"]) it(`keeps edits to different paragraphs independent when ${first} sends first`, () => {
    const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "a", "B");
    bob.table.setText("1", "a", "A");
    sync(ann, bob);
    assert.equal(ann.table.text("1", "a"), "A\nB");
    assert.equal(bob.table.text("1", "a"), "A\nB");
    bob.table.setText("1", "a", "X\nB");
    ann.table.setText("1", "a", "A\nY");
    if (first === "Ann") sync(ann, bob);
    else sync(bob, ann);
    for (const writer of [ann, bob, connect(server)]) {
      assert.equal(writer.table.text("1", "a"), "X\nY");
    }
  });

  const joined = (value: string) => value.replace("\n", "");
  /** What Bob does while Ann joins "one" and "two", the paragraphs each of them started. */
  const meanwhile: readonly [name: string, change: (value: string) => string, result: string][] = [
    ["joins them too", joined, "onetwo"],
    ["joins them and types in the second", (value) => joined(value).replace("two", "t!wo"), "onet!wo"],
    ["types at the start of the second", (value) => value.replace("two", "!two"), "one!two"],
    ["types in the second", (value) => value.replace("two", "t!wo"), "onet!wo"],
    ["types at the end of the second", (value) => value.replace("two", "two!"), "onetwo!"],
    ["types at the end of the first", (value) => value.replace("one", "one!"), "one!two"],
    ["breaks the second", (value) => value.replace("two", "t\nwo"), "onet\nwo"],
    ["deletes from the second", (value) => value.replace("two", "to"), "oneto"],
  ];
  for (const [name, change, result] of meanwhile) {
    for (const first of ["Ann", "Bob"]) it(`moves the text that Ann joins while Bob ${name}, when ${first} sends first`, () => {
      const server = createNote(["1"], ["a", "b"]), ann = connect(server), bob = connect(server);
      ann.table.setText("1", "a", "two\nmore");
      bob.table.setText("1", "a", "one");
      sync(ann, bob);
      assert.equal(ann.table.text("1", "a"), "one\ntwo\nmore");
      ann.table.setText("1", "a", joined(ann.table.text("1", "a")));
      bob.table.setText("1", "a", change(bob.table.text("1", "a")));
      if (first === "Ann") sync(ann, bob);
      else sync(bob, ann);
      for (const writer of [ann, bob, connect(server)]) assert.deepEqual(writer.table.toArray(), [[`${result}\nmore`, ""]]);
    });
  }

  it("shows the server's rules a join as it applies, and following moves there again changes nothing", () => {
    for (const again of [false, true]) {
      let seen: readonly DocumentOperation<Shape>[] = [];
      const server = createNote(["1"], ["a"], ({ batch, concurrent }) => {
        seen = batch.operations;
        return again ? concurrent!.followMoves("tableCells", batch.operations) : batch.operations;
      });
      const ann = connect(server), bob = connect(server);
      ann.table.setText("1", "a", "two");
      bob.table.setText("1", "a", "one");
      sync(ann, bob);
      let changed = 0;
      bob.doc.on("transform", () => { changed++; });
      ann.table.setText("1", "a", "onetwo");
      bob.table.setText("1", "a", "onetwo");
      sync(ann, bob);
      const { operations } = server.commitsSince(0)!.at(-1)!;
      assert.deepEqual(operations.map(({ type }) => type), ["text/insert", "text/delete"], "Bob's copy goes, and what it copies stays");
      assert.deepEqual(seen.map(({ type }) => type), ["text/insert", "text/delete"]);
      assert.equal(changed, 1);
      assert.equal(connect(server).table.text("1", "a"), "onetwo");
    }
  });

  it("handles a join that does not apply as it does other batches", () => {
    let refuse = false;
    const server = createNote(["1"], ["a"], ({ batch }) => (refuse ? [] : batch.operations)), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "a", "two");
    bob.table.setText("1", "a", "one");
    sync(ann, bob);
    const { serverSeq } = server.snapshot(), clientId = server.openClient();
    ann.table.setText("1", "a", "onetwo");
    ann.send();
    const from = { bunchId: JSON.stringify([clientId, "tableCells", 1]), counter: 0 };
    const join = (seq: number): ClientBatch<DocumentOperation<Shape>> => ({
      clientId, seq, baseSeq: serverSeq, operations: [
        { type: "text/insert", path: "tableCells", before: null, id: from, value: "x" },
        // No one ever made the element it deletes.
        { type: "text/delete", path: "tableCells", ranges: [{ start: { ...from, counter: 9 }, count: 1 }] },
        { type: "text/insert", path: "tableCells", before: null, id: { ...from, counter: 1 }, value: "y", copyOf: [{ offset: 0, start: { ...from, counter: 9 }, count: 1 }] },
      ],
    });
    assert.throws(() => server.receive(join(1)), CollectionConflictError);
    assert.deepEqual(server.receive({ ...join(1), action: { name: "removed", args: null } }).commit.operations, []);
    refuse = true;
    assert.deepEqual(server.receive(join(2)).commit.operations, [], "the resolver can still refuse it");
    sync(ann, bob);
    assert.deepEqual(bob.table.toArray(), [["onetwo"]]);
  });

  it("keeps a new cell whole that is sent after a join whose line break another writer deleted", () => {
    const server = createNote(["1"], ["a", "b"]), ann = connect(server), bob = connect(server);
    bob.table.setText("1", "a", "A");
    ann.table.setText("1", "a", "\n");
    ann.send();
    bob.receive();
    bob.table.setText("1", "a", "A\nB\n");
    ann.table.setText("1", "a", "");
    bob.table.setText("1", "a", "AB\n");
    bob.table.setText("1", "b", "C");
    sync(ann, bob);
    for (const writer of [ann, bob, connect(server)]) assert.deepEqual(writer.table.toArray(), [["AB", "C"]]);
  });

  for (const joinedOn of [false, true]) {
    it(`keeps what is typed at the start of a paragraph after a join that is taken back${joinedOn ? ", with the paragraph joined since" : ""}`, () => {
      const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server), cy = connect(server);
      ann.table.setText("1", "a", "A");
      ann.table.setText("1", "a", "A\n");
      cy.table.setText("1", "a", "C");
      bob.table.setText("1", "a", "B");
      ann.send();
      bob.receive();
      cy.receive();
      const [first, second] = [bob.table.text("1", "a"), cy.table.text("1", "a")];
      assert.deepEqual([first, second], ["B\nA\n", "C\nA\n"]);
      bob.table.setText("1", "a", "BA\n");
      if (joinedOn) bob.table.setText("1", "a", "BA");
      cy.table.setText("1", "a", "C\nA\nD");
      cy.table.setText("1", "a", "CA\nD");
      cy.table.setText("1", "a", "CA\n!D");
      sync(bob, cy, ann);
      for (const writer of [ann, bob, cy, connect(server)]) assert.deepEqual(writer.table.toArray(), [[joinedOn ? "C\nBA!D" : "C\nBA\n!D"]]);
    });
  }

  it("keeps blank paragraphs when changing independently started runs", () => {
    for (const value of ["A\n", "\n😀", "A\n\n😀", "\n", "", "A😀"]) {
      const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server);
      ann.table.setText("1", "a", "😀");
      bob.table.setText("1", "a", "A");
      sync(ann, bob);
      ann.table.setText("1", "a", value);
      sync(ann, bob);
      assert.equal(bob.table.text("1", "a"), value);
      ann.history.undo();
      sync(ann, bob);
      assert.equal(bob.table.text("1", "a"), "A\n😀");
      ann.history.redo();
      sync(ann, bob);
      assert.equal(connect(server).table.text("1", "a"), value);
    }
  });

  it("keeps setText in its cell when a third writer starts another cell before the first edit lands", () => {
    const server = createNote(["1"], ["a", "b"]);
    const ann = connect(server), bob = connect(server), cy = connect(server);
    ann.table.setText("1", "a", "A");
    bob.table.setText("1", "a", "B");
    bob.send();
    ann.receive();
    assert.equal(ann.table.text("1", "a"), "A\nB");
    cy.table.setText("1", "b", "C");
    cy.send();
    ann.table.setText("1", "a", "AB");
    sync(ann, bob, cy);
    for (const writer of [ann, bob, cy, connect(server)]) {
      assert.deepEqual(writer.table.toArray(), [["AB", "C"]]);
    }
  });

  it("keeps independent starts of the same cell separate through undo and redo", () => {
    const server = createNote(["1"], ["a"]), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "a", "A");
    bob.table.setText("1", "a", "B");
    bob.send();
    ann.receive();
    assert.equal(ann.table.text("1", "a"), "A\nB");
    ann.history.undo();
    sync(ann, bob);
    assert.equal(bob.table.text("1", "a"), "B");
    ann.history.redo();
    sync(ann, bob);
    assert.equal(bob.table.text("1", "a"), "A\nB");
  });

  it("puts a line of a new cell where nobody types", () => {
    const server = createNote(["1"], ["a", "b"]), ann = connect(server), bob = connect(server);
    ann.table.setText("1", "a", "A");
    sync(ann, bob);
    ann.type("1", "a", "nn");
    bob.table.setText("1", "b", "Bob");
    sync(ann, bob);
    assert.deepEqual([ann.table.toArray(), bob.table.toArray()], [[["Ann", "Bob"]], [["Ann", "Bob"]]]);
  });

  for (const how of ["a transaction", "an action"]) {
    it(`keeps what another writer typed in a cell when its first text, from ${how}, is undone`, () => {
      const server = createNote(["1"], ["a", "b"]), ann = connect(server), bob = connect(server);
      bob.table.setText("1", "b", "other");
      sync(ann, bob);
      if (how === "an action") ann.doc.act(actions.setCell, { row: "1", column: "a", value: "Ann" });
      else ann.table.setText("1", "a", "Ann");
      sync(ann, bob);
      bob.type("1", "a", "Bob");
      ann.history.undo();
      sync(ann, bob);
      assert.deepEqual([ann.table.toArray(), bob.table.toArray()], [[["Bob", "other"]], [["Bob", "other"]]]);
      ann.history.redo();
      sync(ann, bob);
      assert.equal(bob.table.text("1", "b"), "other");
      assert.match(bob.table.text("1", "a"), /^(AnnBob|BobAnn)$/);
    });
  }

  it("still joins the paragraphs of a cell when undo takes back a line break", () => {
    const server = createNote(["1"], ["a"]), ann = connect(server);
    ann.table.setText("1", "a", "onetwo");
    ann.table.setText("1", "a", "one\ntwo");
    ann.history.undo();
    assert.deepEqual(ann.table.toArray(), [["onetwo"]]);
  });
});

describe("random edits of a table", () => {
  for (const seed of fuzzSeeds(100)) {
    it(`keeps each character once in cells whose paragraphs several writers start and join seed=${seed}`, () => {
      const random = seededRandom(seed), server = createNote(["1"], ["a", "b"]);
      const writers = [connect(server), connect(server), connect(server)];
      const typedIn = new Map<string, string>(), steps: string[] = [];
      for (let step = 0; step < 35; step++) {
        const at = random(writers.length), writer = writers[at]!, column = random(6) === 0 ? "b" : "a", old = writer.table.text("1", column);
        const set = (from: number, count: number, insert: string) => {
          const value = old.slice(0, from) + insert + old.slice(from + count);
          steps.push(`${at} ${column}: ${JSON.stringify(old)} -> ${JSON.stringify(value)}`);
          writer.table.setText("1", column, value);
        };
        const breaks = Array.from(old).flatMap((character, index) => (character === "\n" ? [index] : []));
        if (breaks.length > 0 && random(3) === 0) { set(breaks[random(breaks.length)]!, 1, ""); continue; }
        switch (random(7)) {
          case 0: case 1: case 2: {
            const character = String.fromCodePoint(0x4e00 + step);
            typedIn.set(character, column);
            set(random(old.length + 1), 0, character);
            break;
          }
          case 3: set(random(old.length + 1), 0, "\n"); break;
          case 4: case 5: steps.push(`${at} receives`); writer.receive(); break;
          default: steps.push(`${at} sends`); writer.send();
        }
      }
      sync(...writers);
      for (const { table } of [...writers, connect(server)]) {
        for (const column of ["a", "b"]) {
          assert.deepEqual(Array.from(table.text("1", column).replaceAll("\n", "")).toSorted(),
            [...typedIn].flatMap(([character, where]) => (where === column ? [character] : [])).toSorted(), steps.join("\n"));
        }
        assert.deepEqual(table.toArray(), writers[0]!.table.toArray());
      }
    });
  }

  for (const seed of fuzzSeeds(40)) {
    it(`agrees and keeps each text in its cell seed=${seed}`, () => {
      const random = seededRandom(seed), pick = <T>(from: readonly T[]): T => from[random(from.length)]!;
      const server = createNote(["1", "2"], ["a", "b"]);
      const writers = [connect(server), connect(server), connect(server)];
      const typedIn = new Map<string, string>();
      let next = 0x4e00, made = 0;
      for (let step = 0; step < 40; step++) {
        const writer = pick(writers), { doc, history, table } = writer;
        if (doc.replayConflict !== null) { writer.send(); continue; }
        const row = pick(table.rows), column = pick(table.columns), name = `n${made++}`;
        const character = String.fromCodePoint(next++);
        const there = table.rows.length > 0 && table.columns.length > 0;
        const old = there ? table.text(row, column) : "";
        const at = random(old.length + 1), value = `${old.slice(0, at)}${character}${pick(["", "", "\n"])}${old.slice(at)}`;
        switch (random(11)) {
          case 0: writer.send(); writer.receive(); break;
          case 1: table.addRow(name, { before: row ?? null }); break;
          case 2: table.addColumn(name, { before: column ?? null }); break;
          case 3: if (there) table.moveRow(row, pick([...table.rows, null])); break;
          case 4: if (there) table.moveColumn(column, pick([...table.columns, null])); break;
          case 5: if (table.rows.length > 1) table.deleteRow(row); else if (table.columns.length > 1) table.deleteColumn(column); break;
          case 6: case 7: history.undo(); break;
          case 8: history.redo(); break;
          case 9: if (there) { typedIn.set(character, `${row}/${column}`); table.setText(row, column, value); } break;
          default: if (there) { typedIn.set(character, `${row}/${column}`); doc.act(actions.setCell, { row, column, value }); }
        }
      }
      sync(...writers);
      const fresh = connect(server);
      for (const { table } of writers) {
        assert.deepEqual([table.rows, table.columns, table.toArray()], [fresh.table.rows, fresh.table.columns, fresh.table.toArray()]);
      }
      const { doc, table } = fresh;
      for (const { attributes, length } of doc.state.tableCells.blocks()) assert.ok(attributes.cell !== undefined || length === 0, "text in no cell");
      for (const row of table.rows) {
        for (const column of table.columns) {
          for (const character of table.text(row, column).replaceAll("\n", "")) assert.equal(typedIn.get(character), `${row}/${column}`);
        }
      }
    });
  }
});
