import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { joinBackward, setBlockType, splitBlock, toggleMark } from "prosemirror-commands";
import { DOMSerializer, Schema, type Node } from "prosemirror-model";
import { wrapInList } from "prosemirror-schema-list";
import { EditorState, TextSelection } from "prosemirror-state";

import { createClient, defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { basicMapping, resolveSelection, selectionCursors, setHighlights, setRemoteSelections, textSync, textToDoc } from "@articollab/prosemirror";
import { editorSchema, imageMapping } from "./prosemirror-helpers.ts";
import {
  cellBefore, makeCell, makeTable, network, plainTableSchema, PT, show, tables, tableSchema, Tabled, type Writer,
} from "./prosemirror-tables-helpers.ts";



let net: ReturnType<typeof network>;
/** Two writers of a document with "top" and a table with these cells. */
function two(rows: readonly (readonly (string | Node)[])[], schema = tableSchema): [Writer, Writer] {
  net = network(schema);
  const a = net.writer(), b = net.writer();
  a.type("top");
  a.view.dispatch(a.state.tr.insert(a.state.doc.content.size, makeTable(rows, schema)));
  net.sync();
  return [a, b];
}
/** Delivers everything and checks that all writers, and one that starts now, show this. */
function shows(want: string, ...writers: readonly Writer[]) {
  net.sync();
  net.sync();
  for (const writer of [...writers, net.writer()]) {
    assert.deepEqual(writer.errors, []);
    assert.equal(writer.shown, want);
  }
}
const tableOf = (writer: Writer): Node => writer.state.doc.children.find(({ type }) => type.name === "table")!;
const idOf = (table: Node): string => String(table.attrs.tableId);
const stored = (writer: Writer) => tables.read(writer.doc.state, idOf(tableOf(writer)));
const caret = (writer: Writer): string => {
  const { $from } = writer.state.selection;
  return `${$from.parent.textBetween(0, $from.parentOffset)}|${$from.parent.textBetween($from.parentOffset, $from.parent.content.size)}`;
};

describe("tables in the editor", () => {
  afterEach(() => { net.destroy(); });

  it("stores a table that is inserted, and shows it to other writers", () => {
    const [a, b] = two([["A", "B"], ["C¶c", ""]]);
    shows("top [A B | C¶c ·]", a, b);
    assert.deepEqual(stored(b).toArray(), [["A", "B"], ["C\nc", ""]]);
    assert.deepEqual(a.doc.state.body.toDelta(), [{ insert: "top\n" }, { insert: { table: { id: idOf(tableOf(a)) } } }]);
    a.at(1, 1).type("D");
    b.type("x");
    shows(a.shown.replace("top", "xtop"), a, b);
    assert.equal(stored(a).text(stored(a).rows[1]!, stored(a).columns[1]!), "D");
  });

  it("shows what is written without an editor", () => {
    const [a, b] = two([["A", "B"]]);
    a.at(0, 0, 0);
    b.doc.transact(() => {
      const table = tables.open(b.doc.state, idOf(tableOf(b)));
      table.addRow("new");
      table.setText("new", table.columns[1]!, "one\ntwo");
      table.setRowHeader(table.rows[0]!, true);
    });
    shows("top [#A #B | · one¶two]", a, b);
    assert.equal(caret(a), "|A");
  });

  it("keeps what two writers type in one cell, and in an empty one", () => {
    const [a, b] = two([["A", ""]]);
    a.at(0, 0).type("a");
    b.at(0, 0, 0).type("b");
    shows("top [bAa ·]", a, b);
    a.at(0, 1).type("1");
    b.at(0, 1).type("2");
    shows("top [bAa 2¶1]", a, b);
    assert.deepEqual([caret(a), caret(b)], ["1|", "2|"]);
    a.type("!");
    b.run(splitBlock);
    shows("top [bAa 2¶¶1!]", a, b);
  });

  it("joins paragraphs that two writers started", () => {
    const [a, b] = two([["", "next"]]);
    a.at(0, 0).type("one");
    b.at(0, 0).type("two");
    shows("top [two¶one next]", a, b);
    const second = cellBefore(a.state.doc, 0, 0) + 1 + "two".length + 2 + 1;
    a.view.dispatch(a.state.tr.setSelection(TextSelection.create(a.state.doc, second)));
    a.run(joinBackward);
    shows("top [twoone next]", a, b);
    a.at(0, 0, 3).type("+");
    shows("top [two+one next]", a, b);
  });

  /** Two writers who each started paragraphs in one cell: "one", and "two" with others after it. */
  function startedByTwo(...others: readonly string[]) {
    const [a, b] = two([["", "next"]]);
    a.at(0, 0).type("two");
    for (const other of others) { a.run(splitBlock); a.type(other); }
    b.at(0, 0).type("one");
    net.sync();
    net.sync();
    /** Puts the caret `offset` characters into the second paragraph. */
    const inSecond = (writer: Writer, offset: number) => {
      const start = cellBefore(writer.state.doc, 0, 0) + 1 + "one".length + 2 + 1;
      writer.view.dispatch(writer.state.tr.setSelection(TextSelection.create(writer.state.doc, start + offset)));
      return writer;
    };
    return { a, b, inSecond, join: (writer: Writer) => inSecond(writer, 0).run(joinBackward) };
  }

  it("joins the first of several paragraphs without leaving an empty one", () => {
    for (const others of [[], ["more"], ["more", "last"]]) {
      const { a, b, join } = startedByTwo(...others), rest = others.map((other) => `¶${other}`).join("");
      shows(`top [one¶two${rest} next]`, a, b);
      join(b);
      assert.equal(b.shown, `top [onetwo${rest} next]`);
      assert.equal(caret(b), "one|two");
      shows(`top [onetwo${rest} next]`, a, b);
      b.history.undo();
      shows(`top [one¶two${rest} next]`, a, b);
      net.destroy();
    }
  });

  it("joins paragraphs once when two writers do, and keeps what one types meanwhile in its place", () => {
    const cases: readonly [want: string, edit: (made: ReturnType<typeof startedByTwo>, writer: Writer) => void][] = [
      ["onetwo", ({ join }, writer) => { join(writer); }],
      ["one!two", ({ inSecond }, writer) => { inSecond(writer, 0).type("!"); }],
      ["onet!wo", ({ inSecond }, writer) => { inSecond(writer, 1).type("!"); }],
      ["onetwo!", ({ inSecond }, writer) => { inSecond(writer, 3).type("!"); }],
      ["one!two", (_, writer) => { writer.at(0, 0).type("!"); }],
      ["onet¶wo", ({ inSecond }, writer) => { inSecond(writer, 1).run(splitBlock); }],
      ["one¶two", ({ inSecond }, writer) => { inSecond(writer, 0).run(splitBlock); }],
    ];
    for (const [want, edit] of cases) {
      for (const joinFirst of [true, false]) {
        const made = startedByTwo("more"), { a, b } = made;
        made.join(joinFirst ? a : b);
        edit(made, joinFirst ? b : a);
        shows(`top [${want}¶more next]`, a, b);
        net.destroy();
      }
    }
    net = network();
  });

  it("drops what a writer types in a cell pasted into a column that another writer deleted", () => {
    const [a, b] = two([["", "right"]]);
    a.at(0, 0).run(PT.toggleHeader("column"));
    shows("top [#· right]", a, b);
    b.at(0, 0).run(PT.deleteColumn);
    b.send();
    // The cell comes without being a header, which changes the column.
    const before = cellBefore(a.state.doc, 0, 0);
    a.view.dispatch(a.state.tr.replaceWith(before, before + a.state.doc.nodeAt(before)!.nodeSize, makeCell("pasted")));
    a.at(0, 0).type("!");
    assert.equal(a.outbox.length, 2);
    shows("top [right]", a, b);
    a.at(0, 0).type("!");
    shows("top [right!]", a, b);
  });

  it("keeps a later heading when setText joins paragraphs started by two writers", () => {
    const [a, b] = two([[""]]);
    a.at(0, 0).run(toggleMark(tableSchema.marks.strong!));
    a.type("B😀");
    a.run(splitBlock);
    a.run(setBlockType(tableSchema.nodes.heading!, { level: 2 }));
    a.type("C");
    b.at(0, 0).type("A");
    shows("top [A¶B😀¶C]", a, b);
    const last = (writer: Writer) => tableOf(writer).firstChild!.firstChild!.lastChild!;
    const heading = last(b);
    assert.equal(heading.type.name, "heading");
    const table = tables.open(b.doc.state, idOf(tableOf(b)));
    table.setText(table.rows[0]!, table.columns[0]!, "AB😀\nC");
    shows("top [AB😀¶C]", a, b);
    assert.ok(last(net.writer()).eq(heading));
    assert.equal(b.history.undo(), true);
    shows("top [A¶B😀¶C]", a, b);
    assert.ok(last(a).eq(heading));
    assert.equal(b.history.redo(), true);
    shows("top [AB😀¶C]", a, b);
    assert.ok(last(net.writer()).eq(heading));
  });

  it("preserves the other writer's bold suffix when setText changes only the first paragraph", () => {
    const [a, b] = two([[""]]);
    a.at(0, 0).run(toggleMark(tableSchema.marks.strong!));
    a.type("B");
    b.at(0, 0).type("A");
    shows("top [A¶B]", a, b);
    const cell = (writer: Writer) => tableOf(writer).firstChild!.firstChild!;
    assert.equal(cell(b).lastChild!.toString(), 'paragraph(strong("B"))');
    const table = tables.open(b.doc.state, idOf(tableOf(b)));
    table.setText(table.rows[0]!, table.columns[0]!, "X\nB");
    shows("top [X¶B]", a, b);
    assert.equal(cell(net.writer()).lastChild!.toString(), 'paragraph(strong("B"))');
    table.setText(table.rows[0]!, table.columns[0]!, "XB");
    shows("top [XB]", a, b);
    assert.equal(cell(net.writer()).firstChild!.toString(), 'paragraph("X", strong("B"))');
  });

  it("preserves the other writer's image when setText changes only the first paragraph", () => {
    net = network(tableSchema, imageMapping);
    const a = net.writer(), b = net.writer();
    a.type("top");
    a.view.dispatch(a.state.tr.insert(a.state.doc.content.size, makeTable([[""]])));
    net.sync();
    a.at(0, 0).type("B");
    a.view.dispatch(a.state.tr.replaceSelectionWith(tableSchema.nodes.image!.create({ src: "test.png" })));
    b.at(0, 0).type("A");
    shows("top [A¶B]", a, b);
    const last = (writer: Writer) => tableOf(writer).firstChild!.firstChild!.lastChild!.lastChild!;
    assert.equal(last(b).type.name, "image");
    const table = tables.open(b.doc.state, idOf(tableOf(b)));
    const row = table.rows[0]!, column = table.columns[0]!;
    table.setText(row, column, table.text(row, column).replace("A", "X"));
    shows("top [X¶B]", a, b);
    const checkImage = () => {
      const image = last(net.writer());
      assert.equal(image.type.name, "image");
      assert.equal(image.attrs.src, "test.png");
    };
    checkImage();
    table.setText(row, column, table.text(row, column).replace("\n", ""));
    shows("top [XB]", a, b);
    checkImage();
    b.history.undo();
    shows("top [X¶B]", a, b);
    checkImage();
    b.history.redo();
    shows("top [XB]", a, b);
    checkImage();
  });

  it("keeps joined paragraphs in their cell when a third writer starts another cell before the first edit lands", () => {
    const [a, b] = two([["", ""]]), c = net.writer();
    a.at(0, 0).type("A");
    b.at(0, 0).type("B");
    b.send();
    a.receive();
    assert.equal(a.shown, "top [A¶B ·]");

    // A has seen B, but the server receives C's edit in the other cell before A's first edit.
    c.at(0, 1).type("C");
    c.send();
    a.view.dispatch(a.state.tr.join(cellBefore(a.state.doc, 0, 0) + 1 + 3));
    assert.equal(a.shown, "top [AB ·]");
    shows("top [AB C]", a, b, c);
  });

  it("gives a row and a column added at the same time their cell", () => {
    const [a, b] = two([["A", "B"], ["C", "D"]]);
    a.at(0, 0).run(PT.addRowAfter);
    b.at(0, 0).run(PT.addColumnAfter);
    shows("top [A · B | · · · | C · D]", a, b);
    a.at(1, 1).type("x");
    shows("top [A · B | · x · | C · D]", a, b);
  });

  it("brings back a deleted column with what was typed in it since", () => {
    const [a, b] = two([["A", "B"], ["C", "D"]]);
    a.at(0, 1).run(PT.deleteColumn);
    b.at(0, 1).type("b");
    b.at(1, 0).type("c");
    shows("top [A | Cc]", a, b);
    assert.equal(a.history.undo(), true);
    shows("top [A Bb | Cc D]", a, b);
    a.history.redo();
    shows("top [A | Cc]", a, b);
  });

  it("moves rows and columns while another writer types in them", () => {
    const [a, b] = two([["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"]]);
    const { rows } = stored(a);
    a.at(0, 0).run(PT.moveTableRow({ from: 0, to: 2 }));
    // One row has moved: the others keep their rank.
    assert.equal(a.outbox.at(-1)!.operations.length, 1);
    b.at(0, 1).type("x");
    shows("top [4 5 6 | 7 8 9 | 1 2x 3]", a, b);
    assert.deepEqual(stored(a).rows, [rows[1], rows[2], rows[0]]);
    a.run(PT.moveTableColumn({ from: 2, to: 0 }));
    b.at(2, 2).type("y");
    shows("top [6 4 5 | 9 7 8 | 3y 1 2x]", a, b);
  });

  it("keeps the rows and columns whose cells are pasted over", () => {
    const [a, b] = two([["A", "B"], ["C", "D"]]);
    const { rows, columns } = stored(a), before = cellBefore(a.state.doc, 1, 0), row = tableOf(a).child(1);
    a.view.dispatch(a.state.tr.replaceWith(before, before + row.content.size, [makeCell("c"), makeCell("d")]));
    b.at(1, 1).type("x");
    net.sync();
    assert.deepEqual([stored(a).rows, stored(a).columns], [rows, columns]);
    assert.equal(tableOf(b).child(1).child(1).textContent.includes("x"), true);
    const whole = tableOf(a), pos = cellBefore(a.state.doc, 0, 0) - 2;
    a.view.dispatch(a.state.tr.replaceWith(pos + 1, pos + 1 + whole.content.size, makeTable([["1", "2"], ["3", "4"]]).children));
    shows("top [1 2 | 3 4]", a, b);
    assert.deepEqual([stored(a).rows, stored(a).columns], [rows, columns]);
  });

  it("makes a copy of a table one of its own, wherever it goes", () => {
    const [a, b] = two([["A"]]), original = tableOf(a), id = idOf(original);
    a.view.dispatch(a.state.tr.insert(0, original));
    assert.equal(a.shown, "[A] top [A]");
    a.at(0, 0, Infinity, 0).type("copy");
    b.at(0, 0).type("!");
    shows("[Acopy] top [A!]", a, b);
    assert.equal(idOf(a.state.doc.lastChild!), id);
    assert.notEqual(idOf(a.state.doc.firstChild!), id);
  });

  it("keeps a table that is dragged to another place", () => {
    const [a, b] = two([["A"]]), table = tableOf(a), pos = cellBefore(a.state.doc, 0, 0) - 2;
    a.view.dispatch(a.state.tr.delete(pos, pos + table.nodeSize).insert(0, table));
    b.at(0, 0).type("!");
    shows("[A!] top", a, b);
    assert.equal(idOf(tableOf(a)), idOf(table));
  });

  it("deletes a table and brings it back with undo", () => {
    const [a, b] = two([["A", "B"]]);
    a.at(0, 0).run(PT.deleteTable);
    b.at(0, 1).type("!");
    shows("top", a, b);
    a.history.undo();
    shows("top [A B!]", a, b);
  });

  it("splits joined cells that are pasted, and fills rows that are short", () => {
    const [a, b] = two([["A"]]), cell = (content: string, attrs: object) => makeCell(content, tableSchema, "table_cell", attrs);
    a.view.dispatch(a.state.tr.insert(0, makeTable([[cell("wide", { colspan: 2 }), cell("tall", { rowspan: 2 })], ["1", "2"], ["3"]])));
    shows("[wide · tall | 1 2 · | 3 · ·] top [A]", a, b);
    // As in HTML, however wide a cell says it is.
    a.view.dispatch(a.state.tr.insert(0, makeTable([[cell("x", { colspan: 1e9 })]])));
    assert.equal(a.state.doc.firstChild!.firstChild!.childCount, 1000);
  });

  it("refuses to merge cells", () => {
    const [a, b] = two([["A", "B"], ["C", "D"]]);
    a.selectCells([0, 0], [1, 1]);
    a.run(PT.mergeCells);
    assert.deepEqual(a.outbox, []);
    shows("top [A B | C D]", a, b);
  });

  it("stores header rows and columns, whole", () => {
    const [a, b] = two([["A", "B"], ["C", "D"], ["E", "F"]]);
    a.at(0, 0).run(PT.toggleHeader("row"));
    shows("top [#A #B | C D | E F]", a, b);
    b.at(0, 0).run(PT.toggleHeader("column"));
    shows("top [#A #B | #C D | #E F]", a, b);
    assert.deepEqual([stored(a).headerRows.length, stored(a).headerColumns.length], [1, 1]);
    b.at(1, 0).run(PT.addRowAfter);
    b.at(0, 1).run(PT.addColumnAfter);
    shows("top [#A #B #· | #C D · | #· · · | #E F ·]", a, b);
    // One cell alone is not a header, and a header row has no other cells.
    a.at(1, 1).run(PT.toggleHeaderCell);
    a.at(0, 1).run(PT.toggleHeaderCell);
    shows("top [#A #B #· | #C D · | #· · · | #E F ·]", a, b);
    a.at(0, 0).run(PT.toggleHeader("row"));
    a.at(0, 0).run(PT.toggleHeader("column"));
    shows("top [A B · | C D · | · · · | E F ·]", a, b);
    a.view.dispatch(a.state.tr.insert(0, makeTable([[makeCell("1", tableSchema, "table_header")], [makeCell("2", tableSchema, "table_header")]])));
    assert.deepEqual([tables.read(a.doc.state, idOf(a.state.doc.firstChild!)).headerRows.length], [0]);
  });

  it("holds in a cell what its Text declares and its node takes", () => {
    const [a, b] = two([["A", "B"]]);
    a.at(0, 0, 0);
    a.view.dispatch(a.state.tr.setSelection(TextSelection.create(a.state.doc, a.state.selection.from, a.state.selection.from + 1)));
    a.run(toggleMark(tableSchema.marks.strong!));
    a.run(setBlockType(tableSchema.nodes.heading!, { level: 2 }));
    a.at(0, 1).run(wrapInList(tableSchema.nodes.bullet_list!));
    net.sync();
    const [first, second] = tableOf(b).firstChild!.children;
    assert.equal(first!.toString(), "table_cell(heading(strong(\"A\")))");
    assert.equal(second!.toString(), "table_cell(bullet_list(list_item(paragraph(\"B\"))))");
    assert.equal(a.state.selection.$from.parent.textContent, "B");
    // Code blocks are not declared for cells.
    b.at(0, 0).run(setBlockType(tableSchema.nodes.code_block!));
    assert.equal(tableOf(b).firstChild!.firstChild!.firstChild!.type.name, "paragraph");
    // Nor is there a place for a column's width.
    b.view.dispatch(b.state.tr.setNodeAttribute(cellBefore(b.state.doc, 0, 0), "colwidth", [80]));
    assert.equal(tableOf(b).firstChild!.firstChild!.attrs.colwidth, null);
    net.destroy();

    const [c, d] = two([["A"]], plainTableSchema);
    c.at(0, 0).run(setBlockType(plainTableSchema.nodes.heading!, { level: 2 }));
    d.doc.state.tableCells.formatBlocks(1, 0, "heading", 1);
    shows("top [A]", c, d);
    assert.doesNotThrow(() => { d.state.doc.check(); });
  });

  it("shows an empty cell when all columns are gone, and stores it once it is typed in", () => {
    const [a, b] = two([["A", "B"], ["C", "D"]]);
    a.at(0, 0).run(PT.deleteColumn);
    b.at(0, 1).run(PT.deleteColumn);
    shows("top [·]", a, b);
    a.at(0, 0);
    assert.deepEqual(a.outbox, []);
    a.type("new");
    shows("top [new | ·]", a, b);
    a.history.undo();
    shows("top [·]", a, b);
  });

  it("keeps the caret and a selection of cells in place when others edit", () => {
    const [a, b] = two([["one", "two"], ["three", "four"]]);
    a.at(1, 0, 2);
    b.at(0, 0).run(PT.addRowBefore);
    b.at(2, 0, 0).type("xx");
    b.view.dispatch(b.state.tr.insertText("above ", 1));
    net.sync();
    assert.equal(caret(a), "xxth|ree");
    a.selectCells([1, 0], [2, 1]);
    b.at(0, 0).run(PT.addColumnBefore);
    b.at(1, 1).type("!");
    net.sync();
    assert.ok(a.state.selection instanceof PT.CellSelection);
    const selected: string[] = [];
    a.state.selection.forEachCell((cell) => { selected.push(cell.textContent); });
    assert.deepEqual(selected, ["one!", "two", "xxthree", "four"]);
  });

  it("shares a selection in a cell, and one of cells", () => {
    const [a, b] = two([["one", "two"], ["three", "four"]]);
    a.at(1, 1, 1);
    const inCell = selectionCursors(a.state)!;
    assert.equal(inCell.cell, `${idOf(tableOf(a))}/${stored(a).rows[1]}/${stored(a).columns[1]}`);
    b.at(0, 0).run(PT.addRowBefore);
    const at = cellBefore(b.state.doc, 2, 1) + 2 + 1;
    assert.deepEqual(resolveSelection(b.state, inCell), { from: at, to: at });
    assert.deepEqual(setRemoteSelections(b.view, [{ label: "Ann", selection: inCell }]), [{ label: "Ann", resolved: true }]);
    assert.equal(b.view.dom.querySelector(".articollab-caret")!.closest("td")!.textContent, "four");

    a.selectCells([0, 0], [1, 0]);
    // The cursors around the table, for a reader that does not know `cells`.
    const cells = selectionCursors(a.state)!, around = { from: cells.from, to: cells.to };
    const pos = cellBefore(b.state.doc, 0, 0) - 2;
    assert.deepEqual(resolveSelection(b.state, around), { from: pos, to: pos + tableOf(b).nodeSize });
    setRemoteSelections(b.view, [{ label: "Ann", selection: cells }]);
    assert.deepEqual([...b.view.dom.querySelectorAll("td.articollab-selection")].map((cell) => cell.textContent), ["one", "three"]);

    // Text selected in a cell can be highlighted.
    a.at(1, 1, 0);
    a.view.dispatch(a.state.tr.setSelection(TextSelection.create(a.state.doc, a.state.selection.from, a.state.selection.from + 3)));
    assert.deepEqual(setHighlights(b.view, [{ id: "c1", range: selectionCursors(a.state)! }]), [{ id: "c1", resolved: true }]);
    assert.equal(b.view.dom.querySelector("[data-highlight-id]")!.textContent, "fou");

    // A cell that is gone has no place.
    b.at(2, 0).run(PT.deleteRow);
    assert.equal(resolveSelection(b.state, inCell), undefined);
  });

  it("leaves the IDs out of the HTML", () => {
    const [a] = two([["A"]]), dom = DOMSerializer.fromSchema(tableSchema).serializeNode(tableOf(a));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A table is an element.
    assert.equal((dom as HTMLElement).outerHTML.includes(idOf(tableOf(a))), false);
  });

  it("makes the same document from the Text without an editor", () => {
    const [a] = two([["A", "B"]]);
    assert.equal(textToDoc(a.doc.state.body, tableSchema, basicMapping, { tables, document: a.doc }).eq(a.state.doc), true);
    assert.equal(show(textToDoc(a.doc.state.body, tableSchema)), "top \uFFFC");
  });
});

describe("composing in a table cell", () => {
  afterEach(() => { net.destroy(); });

  it("writes the confirmed text once, and none when cancelled", () => {
    const [a, b] = two([["A", ""]]);
    a.at(0, 1).compose(["ㄋ", "ㄋㄧ", "你"]);
    assert.deepEqual(a.outbox, []);
    a.finish();
    assert.equal(a.outbox.length, 1);
    shows("top [A 你]", a, b);
    a.at(0, 0).compose(["ㄏ"]);
    a.finish(true);
    shows("top [A 你]", a, b);
    assert.deepEqual(a.unsent, []);
  });

  it("keeps what others typed in the cell and did to the table meanwhile", () => {
    const [a, b] = two([["one", "two"]]);
    a.at(0, 0, 1).compose(["ㄋ"]);
    b.at(0, 0, 0).type(">");
    b.at(0, 0).type("<");
    b.at(0, 0).run(PT.addRowBefore);
    net.sync();
    assert.equal(a.shown, "top [oㄋne two]");
    a.compose(["你"]);
    a.finish();
    assert.equal(caret(a), ">o你|ne<");
    shows("top [· · | >o你ne< two]", a, b);
  });

  it("starts a paragraph of its own in an empty cell another writer filled", () => {
    const [a, b] = two([["", "x"]]);
    a.at(0, 0).compose(["ㄋ"]);
    b.at(0, 0).type("other");
    net.sync();
    a.compose(["你"]);
    a.finish();
    assert.equal(caret(a), "你|");
    shows("top [你¶other x]", a, b);
  });

  it("keeps that paragraph in its cell when it is joined while a third writer starts another cell", () => {
    const [a, b] = two([["", ""]]), c = net.writer();
    a.at(0, 0).compose(["ㄋ"]);
    b.at(0, 0).run(setBlockType(tableSchema.nodes.heading!, { level: 2 }));
    b.type("other");
    b.send();
    a.receive();
    c.at(0, 1).type("third");
    c.send();
    a.compose(["你"]);
    a.finish();
    assert.equal(a.shown, "top [你¶other ·]");
    assert.deepEqual(tableOf(a).firstChild!.firstChild!.children.map(({ type }) => type.name), ["paragraph", "heading"]);
    a.view.dispatch(a.state.tr.join(cellBefore(a.state.doc, 0, 0) + 1 + 3));
    shows("top [你other third]", a, b, c);
  });

  it("hands back the text of a cell that was deleted", () => {
    const [a, b] = two([["one", "two"]]);
    a.at(0, 0).compose(["ㄋ", "你"]);
    b.at(0, 0).run(PT.deleteColumn);
    net.sync();
    a.finish();
    assert.deepEqual(a.unsent, ["你"]);
    shows("top [two]", a, b);
  });
});

describe("what the tables option needs", () => {
  const start = (plugin: ReturnType<typeof textSync>, schema = tableSchema) => { EditorState.create({ schema, plugins: [plugin] }); };

  it("names what is missing in the document and in the schema", () => {
    const doc = createClient(Tabled, { clientId: "a", onBatch() {} });
    assert.throws(() => textSync(doc, "body", { tables: defineTables() }), /lacks the collection tables: spread the collections of the tables into defineDocument/);
    const Bare = defineDocument({ body: text(), ...tables.collections });
    assert.throws(() => textSync(createClient(Bare, { clientId: "a", onBatch() {} }), "body", { tables }), /cannot hold tables: declare it with embeds: \{ table: \{\} \}/);
    assert.throws(() => { start(textSync(doc, "body", { tables }), editorSchema); }, /needs a node with the tableRole "table"/);
    const noIds = new Schema({ nodes: editorSchema.spec.nodes.append(PT.tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} })), marks: editorSchema.spec.marks });
    assert.throws(() => { start(textSync(doc, "body", { tables }), noIds); }, /table node needs a tableId attribute: make the schema with withTableIds/);
    assert.throws(() => { start(textSync(doc, "body", { tables, mapping: { ...basicMapping, embeds: { table: { node: "horizontal_rule" } } } })); }, /The mapping has a table embed/);
  });
});
