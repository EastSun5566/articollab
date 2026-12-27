import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { joinBackward, setBlockType, splitBlock, toggleMark } from "prosemirror-commands";
import type { Node } from "prosemirror-model";
import { TextSelection, type Command } from "prosemirror-state";

import { selectionCursors } from "@articollab/prosemirror";
import { cellBefore, makeCell, makeTable, network, plainTableSchema, PT, tables, tableSchema, type Writer } from "./prosemirror-tables-helpers.ts";
import { fuzzSeeds, seededRandom } from "./random.ts";

/** The first table of a document, with the key of every cell. */
function firstTable(doc: Node): { table: Node; cells: { key: string; cell: Node; row: number; column: number }[] } | undefined {
  let table: Node | undefined;
  doc.descendants((node) => {
    if (node.type.name === "table") table ??= node;
    return node.type.name !== "table" && !node.isTextblock;
  });
  if (table === undefined) return undefined;
  const found = table, cells: { key: string; cell: Node; row: number; column: number }[] = [];
  found.forEach((row, _, at) => {
    row.forEach((cell, _offset, column) => { cells.push({ key: `${found.attrs.tableId}/${cell.attrs.rowId}/${cell.attrs.columnId}`, cell, row: at, column }); });
  });
  return { table: found, cells };
}

/** The commands a writer runs at random with the caret in a cell. Those that can take text away name what they took. */
const commands: readonly (readonly [string, Command])[] = [
  ["adds a row", PT.addRowAfter], ["adds a row before", PT.addRowBefore], ["adds a column", PT.addColumnAfter],
  ["deletes a row", PT.deleteRow], ["deletes a column", PT.deleteColumn],
  ["toggles the header row", PT.toggleHeader("row")], ["toggles the header column", PT.toggleHeader("column")],
  ["presses Enter", splitBlock], ["toggles bold", toggleMark(tableSchema.marks.strong!)],
  ["makes a heading", (state, dispatch) => setBlockType(state.schema.nodes.heading!, { level: 2 })(state, dispatch)],
  ["merges cells", PT.mergeCells],
];

function run(seed: number, undo: boolean): void {
  const pick = seededRandom(seed);
  // The IDs come from the seed too, so that a failing seed fails again.
  mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => bytes.map(() => pick(256)));
  const schema = seed % 2 === 0 ? tableSchema : plainTableSchema;
  const net = network(schema), writers = [net.writer(), net.writer(), net.writer()], log: string[] = [];
  /** The cell each character was typed in, and those that were deleted again. */
  const typed = new Map<string, string>(), gone = new Set<string>();
  let code = 0x4E00;
  const context = () => `seed=${seed}\n  ${log.join("\n  ")}`;
  const removed = (doc: Node, from: number, to: number) => { for (const character of doc.textBetween(from, to)) gone.add(character); };

  const act = (writer: Writer): string => {
    const doc = writer.state.doc, found = firstTable(doc);
    if (!writer.binding.composing && (found === undefined || pick(8) === 0)) {
      // Outside the table, in the first paragraph; sometimes a table more, or a paragraph moved past it.
      const at = 1 + pick(doc.firstChild!.content.size + 1), kind = pick(6);
      if (!doc.firstChild!.isTextblock) return "";
      if (kind === 0) { writer.view.dispatch(writer.state.tr.insert(0, makeTable([["a", "b"]], schema))); return "inserts a table"; }
      if (kind === 1 && found !== undefined) {
        const pos = cellBefore(doc, 0, 0) - 2, tr = writer.state.tr;
        if (doc.resolve(pos).depth > 0) return "";
        tr.delete(pos, pos + found.table.nodeSize);
        writer.view.dispatch(tr.insert(pick(2) === 0 ? 0 : tr.doc.content.size, found.table));
        return "moves the table";
      }
      writer.view.dispatch(writer.state.tr.setSelection(TextSelection.create(doc, at)));
      if (kind === 2) { writer.run(splitBlock); return "splits the paragraph above"; }
      if (kind === 3 && found !== undefined) {
        const $row = doc.resolve(cellBefore(doc, 0, 0) - 1);
        writer.view.dispatch(writer.state.tr.setSelection(PT.CellSelection.create(doc, $row.pos + 1)));
        const range = $row.blockRange(doc.resolve($row.pos + 1), (node) => node === doc);
        if (range === null || $row.depth > 1) return "";
        writer.view.dispatch(writer.state.tr.wrap(range, [{ type: schema.nodes.blockquote! }]));
        return "quotes the table";
      }
      writer.type("x");
      return "types above";
    }
    const { cells } = found!, { key, cell, row, column } = cells[pick(cells.length)]!, last = cells.at(-1)!;
    if (writer.binding.composing) {
      // The caret is in the cell where the composition started.
      const place = writer.composedIn!, kind = pick(3);
      if (kind === 0) { writer.compose(["ㄅ"]); return "goes on composing"; }
      if (kind === 1) { writer.compose(["ㄆ"]); writer.finish(true); return "cancels composing"; }
      const character = String.fromCodePoint(code++), sent = writer.unsent.length;
      writer.compose([character]);
      writer.finish();
      if (writer.unsent.length === sent) typed.set(character, place);
      return `composes ${character}`;
    }
    if (key.includes("null")) { writer.at(row, column); writer.type("n"); return "types in a table without rows or columns"; }
    writer.at(row, column, pick(3) === 0 ? Infinity : pick(4));
    if (pick(12) === 0) { writer.compose(["ㄅ"]); writer.composedIn = key; return `${row},${column} starts composing`; }
    const kind = pick(undo ? 14 : 12), place = `${row},${column}`;
    if (kind < 5) {
      const character = String.fromCodePoint(code++);
      typed.set(character, key);
      writer.type(character);
      return `${place} types ${character}`;
    }
    if (kind === 5) {
      const { from, $from } = writer.state.selection;
      if ($from.parentOffset > 0 && (cell.childCount < 2 || pick(2) === 0)) { removed(doc, from - 1, from); writer.view.dispatch(writer.state.tr.delete(from - 1, from)); return `${place} deletes`; }
      if (cell.childCount < 2) return "";
      const second = cellBefore(doc, row, column) + 1 + cell.firstChild!.nodeSize + 1;
      writer.view.dispatch(writer.state.tr.setSelection(TextSelection.create(doc, second)));
      writer.run(joinBackward);
      return `${place} joins its paragraphs`;
    }
    if (kind === 6) {
      const to = pick(last.row + 1), across = pick(last.column + 1);
      if (pick(2) === 0) { if (to !== row) writer.run(PT.moveTableRow({ from: row, to })); return `${place} moves the row to ${to}`; }
      if (across !== column) writer.run(PT.moveTableColumn({ from: column, to: across }));
      return `${place} moves the column to ${across}`;
    }
    if (kind === 7) {
      // Pastes over cells: they come without IDs.
      const before = cellBefore(doc, row, column);
      removed(doc, before, before + cell.nodeSize);
      writer.view.dispatch(writer.state.tr.replaceWith(before, before + cell.nodeSize, makeCell(pick(2) === 0 ? "" : "p¶q", schema)));
      return `${place} pastes over the cell`;
    }
    if (kind === 8) {
      const other = cells[pick(cells.length)]!;
      writer.selectCells([row, column], [other.row, other.column]);
      if (pick(2) === 0) return `${place} selects to ${other.row},${other.column}`;
      writer.state.selection.ranges.forEach(({ $from, $to }) => { removed(doc, $from.pos, $to.pos); });
      writer.run(PT.deleteCellSelection);
      return `${place} clears to ${other.row},${other.column}`;
    }
    if (kind === 12) return writer.history.undo() ? "undoes" : "";
    if (kind === 13) {
      if (!writer.history.undo()) return "";
      if (pick(2) === 0) { writer.send(); writer.receive(); }
      return writer.history.canRedo && writer.history.redo() ? "undoes and redoes" : "undoes";
    }
    const [name, command] = commands[pick(commands.length)]!;
    if (name === "deletes a row" && last.row === 0 && pick(4) > 0) return "";
    if (name === "deletes a column" && last.column === 0 && pick(4) > 0) return "";
    return writer.run(command) ? `${place} ${name}` : "";
  };

  try {
    writers[0]!.type("top");
    writers[0]!.view.dispatch(writers[0]!.state.tr.insert(5, makeTable([["", ""], ["", ""]], schema)));
    net.sync();
    for (let step = 0; step < 26; step++) {
      const index = pick(3), writer = writers[index]!;
      if (pick(5) === 0) {
        const cell = writer.binding.composing ? undefined : selectionCursors(writer.state)?.cell;
        let shown = cell !== undefined;
        writer.send();
        writer.receive(() => {
          // The caret stays in its cell, as long as there is one.
          shown &&= firstTable(writer.state.doc)?.cells.some(({ key }) => key === cell) === true;
          if (shown) assert.equal(selectionCursors(writer.state)?.cell, cell, "the caret left its cell");
        });
        log.push(`${index} syncs: ${writer.shown}`);
        continue;
      }
      const done = act(writer);
      if (done !== "") log.push(`${index} ${done}: ${writer.shown}`);
      assert.deepEqual(writer.errors, []);
    }
    for (const writer of writers) if (writer.binding.composing) writer.finish(true);
    net.sync();
    net.sync();
    assert.deepEqual(writers.flatMap(({ errors }) => errors), []);
    // Every editor shows the same, which is also what one that starts now reads.
    const fresh = net.writer(), want = JSON.stringify(fresh.state.doc.toJSON());
    for (const writer of writers) assert.equal(JSON.stringify(writer.state.doc.toJSON()), want, `${writer.shown}\n  fresh: ${fresh.shown}`);
    assert.doesNotThrow(() => { fresh.state.doc.check(); });
    // Every character is in the cell it was typed in, and is only gone where it was deleted.
    const found = firstTable(fresh.state.doc);
    for (const { key, cell } of found?.cells ?? []) {
      for (const character of cell.textContent) assert.equal(typed.get(character) ?? key, key, `${character} is in another cell: ${fresh.shown}`);
      if (undo) continue;
      for (const [character, own] of typed) if (own === key && !gone.has(character)) assert.ok(cell.textContent.includes(character), `${character} is lost: ${fresh.shown}`);
    }
    // The document read without an editor holds the same text.
    if (found !== undefined && !found.cells[0]!.key.includes("null")) {
      const table = tables.read(fresh.doc.state, String(found.table.attrs.tableId));
      const text = (cell: Node) => { const lines: string[] = []; cell.descendants((node) => { if (node.isTextblock) lines.push(node.textContent); }); return lines.join("\n"); };
      assert.deepEqual(table.toArray().flat(), found.cells.map(({ cell }) => text(cell)));
    }
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${context()}`, { cause: error });
  } finally {
    net.destroy();
    mock.restoreAll();
  }
}

describe("tables edited at random in three editors", () => {
  afterEach(() => { mock.restoreAll(); });
  for (const seed of fuzzSeeds(40)) it(`keeps every text in its cell, seed=${seed}`, () => { run(seed, false); });
  for (const seed of fuzzSeeds(40)) it(`also with undo and redo, seed=${seed}`, () => { run(seed, true); });
});
