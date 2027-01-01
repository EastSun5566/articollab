// Shows the tables of `defineTables()` in the editor and writes what is edited in them. The nodes are
// those of prosemirror-tables, found by their `tableRole`, whose IDs are attributes: `tableId` on a
// table, `rowId` and `columnId` on each cell. They are on cells because moving a row moves its cells.
import type { Attrs, Node, NodeSpec, NodeType, Schema } from "prosemirror-model";
import type { Selection, Transaction } from "prosemirror-state";

import type { Cursor, TextChangeEvent } from "@articollab/core";
import { CELL, isTableId, shownInCell, startCellRun, textMover, textVersion } from "@articollab/core/adapter";
import type { TableCollections, TableReader, Tables, TableState } from "@articollab/core/tables";
import { lineLength, sameJson, textLines, TextShape, type Line, type TableNodes, type TextMapping } from "./mapping.ts";
import { codePoints, LineWriter, textLength, type SyncedText } from "./writer.ts";

/** What `defineTables()` returns, whatever its cells hold. */
export type AnyTables = Pick<Tables, "open" | "read"> & { readonly collections: Readonly<Record<keyof TableCollections, object>> };

const LINE_IDS = { rowId: { default: null }, columnId: { default: null } };

/**
 * Adds the attributes that hold the IDs of tables, rows and columns to the node specs of
 * prosemirror-tables: `withTableIds(tableNodes({ … }))`. They are left out of the HTML, so that a
 * pasted copy of a table is a table of its own.
 */
export function withTableIds<T extends Readonly<Record<string, NodeSpec>>>(nodes: T): T {
  const added = Object.entries(nodes).map(([name, spec]) => {
    const role: unknown = spec.tableRole;
    const ids = role === "table" ? { tableId: { default: null } } : role === "cell" || role === "header_cell" ? LINE_IDS : {};
    return [name, { ...spec, attrs: { ...spec.attrs, ...ids } }];
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same names, each still a node spec.
  return Object.fromEntries(added) as T;
}

interface TableTypes { readonly table: NodeType; readonly row: NodeType; readonly cell: NodeType; readonly header: NodeType }

const roleOf = (node: Node): unknown => node.type.spec.tableRole;

function tableTypes(schema: Schema): TableTypes {
  const find = (role: string, ...ids: readonly string[]): NodeType => {
    const type = Object.values(schema.nodes).find((each) => each.spec.tableRole === role);
    if (type === undefined) throw new TypeError(`The tables option needs a node with the tableRole "${role}", as prosemirror-tables and Tiptap's TableKit have`);
    for (const id of ids) {
      if (type.spec.attrs?.[id] === undefined) {
        throw new TypeError(`The ${type.name} node needs a ${id} attribute: make the schema with withTableIds(tableNodes({ … }))`);
      }
    }
    return type;
  };
  return { table: find("table", "tableId"), row: find("row"), cell: find("cell", "rowId", "columnId"), header: find("header_cell", "rowId", "columnId") };
}

function withoutTasks({ item, bullet, ordered, maxIndent }: NonNullable<TextMapping["lists"]>): NonNullable<TextMapping["lists"]> {
  return { item, bullet, ordered, ...(maxIndent === undefined ? {} : { maxIndent }) };
}

/** The part of `mapping` that a cell can hold: what the Text of the cells declares and the cell's node takes. */
function cellMapping(mapping: TextMapping, schema: Schema, cell: NodeType, collection: object): TextMapping {
  const declared = (what: "marks" | "blocks" | "embeds", key: string): boolean => {
    const all = (collection as { readonly [K in typeof what]?: object })[what];
    return all !== undefined && Object.hasOwn(all, key);
  };
  const takes = (name: string): boolean => {
    const type = schema.nodes[name];
    return type !== undefined && (type.isInline || cell.contentMatch.matchType(type) !== null);
  };
  if (!takes(mapping.paragraph)) throw new TypeError(`The ${cell.name} node must take a ${mapping.paragraph}`);
  const only = <T>(record: Readonly<Record<string, T>> | undefined, keep: (key: string, value: T) => boolean): Record<string, T> =>
    Object.fromEntries(Object.entries(record ?? {}).filter(([key, value]) => keep(key, value)));
  const { heading, codeBlock, blockquote, lists, lineBreak } = mapping;
  const listed = lists !== undefined && declared("blocks", "list") && declared("blocks", "indent") && takes(lists.bullet) && takes(lists.ordered);
  return {
    doc: cell.name, paragraph: mapping.paragraph,
    marks: only(mapping.marks, (key) => declared("marks", key)),
    embeds: only(mapping.embeds, (key, { node }) => declared("embeds", key) && takes(node)),
    ...(heading !== undefined && declared("blocks", "heading") && takes(heading.node) ? { heading } : {}),
    ...(codeBlock !== undefined && declared("blocks", "code") && takes(codeBlock.node) ? { codeBlock } : {}),
    ...(blockquote !== undefined && declared("blocks", "quote") && takes(blockquote.node) ? { blockquote } : {}),
    ...(listed ? { lists: declared("blocks", "checked") ? lists : withoutTasks(lists) } : {}),
    ...(lineBreak === undefined ? {} : { lineBreak }),
  };
}

const childrenOf = (node: Node): Node[] => {
  const nodes: Node[] = [];
  node.forEach((child) => { nodes.push(child); });
  return nodes;
};

/** A node and the position right before it. */
interface Placed { readonly node: Node; readonly pos: number }

const NOTHING: readonly Placed[] = Object.freeze([]);
/** The tables in each block, with positions from its start. */
const nested = new WeakMap<Node, readonly Placed[]>();

/** The tables of a document, in order. A table in a cell is part of that cell. */
function tablesIn(doc: Node): readonly Placed[] {
  const found: Placed[] = [];
  doc.forEach((block, offset) => {
    if (block.isLeaf || block.isTextblock) return;
    if (roleOf(block) === "table") { found.push({ node: block, pos: offset }); return; }
    let inside = nested.get(block);
    if (inside === undefined) {
      inside = tablesIn(block);
      nested.set(block, inside.length === 0 ? NOTHING : inside);
    }
    for (const { node, pos } of inside) found.push({ node, pos: offset + 1 + pos });
  });
  return found;
}

const idOf = (node: Node, name: "tableId" | "rowId" | "columnId"): string | undefined => {
  const id: unknown = node.attrs[name];
  return isTableId(id) ? id : undefined;
};
const cellKey = (table: string, row: string, column: string) => `${table}/${row}/${column}`;
/** The key of a cell in a table, or undefined for one that is not stored yet. */
function keyOf(table: Node, cell: Node): string | undefined {
  const id = idOf(table, "tableId"), row = idOf(cell, "rowId"), column = idOf(cell, "columnId");
  return id === undefined || row === undefined || column === undefined ? undefined : cellKey(id, row, column);
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** A new ID, of 60 random bits. */
const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => LETTERS[byte & 63]!).join("");

const spans = (cell: Node): boolean => (cell.attrs.colspan ?? 1) !== 1 || (cell.attrs.rowspan ?? 1) !== 1;

/** The rows known to join no stored cells: a change to a table keeps most of its rows. */
const plainRows = new WeakSet<Node>();

/** Whether a table joins cells that it stores apart, as the mergeCells command makes them. */
export function mergesCells(doc: Node): boolean {
  return tablesIn(doc).some(({ node: table }) => childrenOf(table).some((row) => {
    if (plainRows.has(row)) return false;
    if (childrenOf(row).some((cell) => idOf(cell, "rowId") !== undefined && spans(cell))) return true;
    plainRows.add(row);
    return false;
  }));
}

/** Whether two tables have the same rows, columns and headers, each cell of its own. */
function sameLayout(a: Node, b: Node): boolean {
  if (a.childCount !== b.childCount || idOf(a, "tableId") !== idOf(b, "tableId")) return false;
  return childrenOf(b).every((row, at) => {
    const other = a.child(at);
    return row === other || (row.childCount === other.childCount && childrenOf(row).every((cell, column) => {
      const was = other.child(column);
      return cell === was || (cell.type === was.type && !spans(cell) && keyOf(b, cell) !== undefined && keyOf(b, cell) === keyOf(a, was));
    }));
  });
}

/** Whether two documents show the same tables. */
export function sameTables(a: Node, b: Node): boolean {
  const tables = tablesIn(b);
  return tablesIn(a).length === tables.length && tablesIn(a).every(({ node }, index) => node.eq(tables[index]!.node));
}

/** A paragraph of a cell in the Text. */
interface Entry { readonly cell: string | undefined; readonly line: Line; readonly length: number }
/** A paragraph a cell shows: where its text starts, and its run of paragraphs next to each other. */
interface Shown { readonly at: number; readonly run: number; readonly empty: boolean; readonly entry: Entry }

const NO_LINES: readonly Shown[] = Object.freeze([]);
const EMPTY_LINE: Line = Object.freeze({ runs: Object.freeze([]), attributes: Object.freeze({}) });

function entryOf({ runs, attributes }: Line): Entry {
  const { [CELL]: cell, ...rest } = attributes, line = { runs, attributes: rest };
  return { cell: typeof cell === "string" ? cell : undefined, line, length: lineLength(line) };
}

const sameLine = (a: Line, b: Line): boolean => a === b || (sameJson(a.runs, b.runs) && sameJson(a.attributes, b.attributes));
const sameLines = (a: readonly Line[], b: readonly Line[]): boolean => a.length === b.length && a.every((line, index) => sameLine(line, b[index]!));

/** The nodes that showed a table last, so that a change makes only those that differ. */
interface TableView {
  /** The rows, the columns, and which of them are headers. */
  lines: readonly (readonly string[])[];
  node: Node;
  /** The nodes of the cells, with the lines they show. */
  readonly cells: Map<string, { readonly node: Node; readonly lines: readonly Line[] }>;
  /** The cells whose text may have changed since. */
  readonly stale: Set<string>;
}

/** Where a position is in a cell. */
interface InCell { readonly key: string; readonly cell: Node; readonly start: number; readonly table: Placed }

/** The tables of one document in one editor. */
export class TableStore implements TableNodes {
  readonly type: NodeType;
  /** Converts the lines of a cell; a cell's node is its "document". */
  readonly shape: TextShape;
  readonly writer: LineWriter;
  readonly text: SyncedText;
  private readonly types: TableTypes;
  private readonly tables: AnyTables;
  private readonly state: TableState;
  /** Every paragraph of the Text, as `version` holds them. */
  private entries: Entry[] = [];
  private version: object | undefined;
  /** The version the Text's next event starts from. */
  private observed: object | undefined;
  private index: ReadonlyMap<string, readonly Shown[]> = new Map();
  private readonly views = new Map<string, TableView>();

  constructor(tables: AnyTables, state: Readonly<Record<string, unknown>>, schema: Schema, mapping: TextMapping) {
    this.types = tableTypes(schema);
    this.type = this.types.table;
    this.tables = tables;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The caller checked that the document has these collections.
    this.state = state as unknown as TableState;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- As above; its mark and block keys come from the mapping.
    this.text = state.tableCells as SyncedText;
    this.shape = new TextShape(schema, cellMapping(mapping, schema, this.types.cell, tables.collections.tableCells));
    this.writer = new LineWriter(this.text, this.shape);
  }

  /** Calls `listener` after each change to the tables, once this has read it. Returns how to stop. */
  observe(listener: () => void): () => void {
    this.observed = textVersion(this.text);
    const stops = [
      this.text.observe((event) => { this.received(event); listener(); }),
      this.state.tables.observe(listener),
    ];
    return () => { for (const stop of stops) stop(); };
  }

  // The Text of the cells.

  /** Reads the paragraphs a change touched, or all of them if it does not start from those known. */
  private received(event: TextChangeEvent): void {
    const from = this.observed, now = textVersion(this.text);
    this.observed = now;
    if (this.version === now) return;
    const length = this.entries.reduce((sum, entry) => sum + entry.length + 1, -1);
    if (this.version !== from || length !== event.beforeLength || this.text.length !== event.afterLength) { this.read(); return; }
    const delta = event.afterLength - event.beforeLength;
    let start = Infinity, end = -Infinity;
    for (const { index, deleteCount } of event.changes) { start = Math.min(start, index); end = Math.max(end, index + deleteCount); }
    // These name places after the change.
    for (const { index, count } of event.formats ?? []) { start = Math.min(start, index); end = Math.max(end, index + count - delta); }
    for (const { index } of event.blocks ?? []) { start = Math.min(start, index); end = Math.max(end, index - delta); }
    for (const { index } of event.embeds ?? []) { start = Math.min(start, index); end = Math.max(end, index + 1 - delta); }
    end = Math.max(end, start);
    // The paragraphs from the one that holds `start` to the one that holds `end`.
    let first = 0, offset = 0;
    while (first < this.entries.length - 1 && offset + this.entries[first]!.length < start) offset += this.entries[first++]!.length + 1;
    let last = first, until = offset + this.entries[first]!.length;
    while (last < this.entries.length - 1 && until < end) until += this.entries[++last]!.length + 1;
    this.replace(first, last + 1, textLines(this.text, offset, until - offset + delta), now);
  }

  private read(): void {
    this.replace(0, this.entries.length, textLines(this.text), textVersion(this.text));
  }

  private replace(from: number, to: number, lines: readonly Line[], version: object): void {
    const removed = this.entries.slice(from, to), added = lines.map(entryOf);
    this.entries = [...this.entries.slice(0, from), ...added, ...this.entries.slice(to)];
    this.version = version;
    for (const { cell } of [...removed, ...added]) if (cell !== undefined) this.views.get(cell.slice(0, cell.indexOf("/")))?.stale.add(cell);
    const cells = new Map<string, Shown[]>();
    let at = 0, run = 0, last: string | undefined;
    for (const entry of this.entries) {
      if (entry.cell !== last) run++;
      last = entry.cell;
      if (entry.cell !== undefined) {
        const shown = { at, run, empty: entry.length === 0, entry }, others = cells.get(entry.cell);
        if (others === undefined) cells.set(entry.cell, [shown]); else others.push(shown);
      }
      at += entry.length + 1;
    }
    this.index = new Map([...cells].map(([cell, shown]) => [cell, shownInCell(shown)]));
  }

  /** What each cell shows now. */
  private shown(): ReadonlyMap<string, readonly Shown[]> {
    if (this.version !== textVersion(this.text)) this.read();
    return this.index;
  }

  // Showing tables.

  node(id: string): Node {
    const index = this.shown(), { rows, columns, headerRows, headerColumns } = this.tables.read(this.state, id);
    const lines = [rows, columns, headerRows, headerColumns], known = this.views.get(id);
    const kept = known !== undefined && lines.every((each, at) => each === known.lines[at] || sameJson(each, known.lines[at]));
    if (kept && known.stale.size === 0) { known.lines = lines; return known.node; }
    const headerRow = new Set(headerRows), headerColumn = new Set(headerColumns);
    const view: TableView = known ?? { lines, node: this.placeholder(id), cells: new Map(), stale: new Set() };
    const cellNode = (row: string, column: string): Node => {
      const key = cellKey(id, row, column), type = headerRow.has(row) || headerColumn.has(column) ? this.types.header : this.types.cell;
      const was = view.cells.get(key);
      if (!view.stale.delete(key) && was?.node.type === type) return was.node;
      const content = (index.get(key) ?? NO_LINES).map(({ entry }) => entry.line);
      if (was !== undefined && was.node.type === type && sameLines(was.lines, content)) return was.node;
      const node = type.create({ rowId: row, columnId: column }, this.shape.nodes(content.length === 0 ? [EMPTY_LINE] : content));
      view.cells.set(key, { node, lines: content });
      return node;
    };
    const previous = new Map(childrenOf(view.node).map((row) => [row.firstChild?.attrs.rowId, row]));
    const staleRows = new Set([...view.stale].map((key) => key.split("/")[1]));
    const content = columns.length === 0 ? [] : rows.map((row) => {
      const was = previous.get(row);
      if (kept && was !== undefined && !staleRows.has(row)) return was;
      const cells = columns.map((column) => cellNode(row, column));
      return was !== undefined && was.childCount === cells.length && cells.every((cell, at) => cell === was.child(at)) ? was : this.types.row.create(null, cells);
    });
    view.lines = lines;
    // Changed in a row or column that is not shown now: undo can bring it back.
    for (const key of view.stale) view.cells.delete(key);
    view.stale.clear();
    if (content.length === 0) view.node = previous.has(null) ? view.node : this.placeholder(id);
    else if (content.length !== view.node.childCount || content.some((row, at) => row !== view.node.child(at))) view.node = this.type.create({ tableId: id }, content);
    this.views.set(id, view);
    return view.node;
  }

  /** What shows a table without rows or columns, as when two writers delete the last two: an empty cell, stored once something is typed. */
  private placeholder(id: string): Node {
    return this.type.create({ tableId: id }, [this.types.row.create(null, [this.emptyCell(this.types.cell)])]);
  }

  /** Keeps the nodes of `shown`, which equal those of a table's view, so that the next comparison finds the same ones. */
  private adopt(id: string, shown: Node): void {
    const view = this.views.get(id)!;
    shown.forEach((row, _, at) => {
      if (row === view.node.child(at)) return;
      row.forEach((cell) => {
        const key = keyOf(shown, cell), known = key === undefined ? undefined : view.cells.get(key);
        if (known !== undefined) view.cells.set(key!, { node: cell, lines: known.lines });
      });
    });
    view.node = shown;
  }

  /** Makes the tables in `tr` show what the document holds, cell by cell where only cells differ. */
  show(tr: Transaction): void {
    for (const { node, pos } of tablesIn(tr.doc).toReversed()) {
      const id = idOf(node, "tableId");
      if (id === undefined) continue;
      const want = this.node(id);
      if (want === node) continue;
      if (want.eq(node)) { this.adopt(id, node); continue; }
      const lines = (table: Node) => childrenOf(table).map((row) => childrenOf(row).map((cell) => keyOf(table, cell)));
      if (!sameJson(lines(want), lines(node))) { tr.replaceWith(pos, pos + node.nodeSize, want); continue; }
      const changed: { from: number; to: number; cell: Node }[] = [];
      node.forEach((row, rowOffset, at) => {
        row.forEach((cell, offset, column) => {
          const from = pos + 1 + rowOffset + 1 + offset, wanted = want.child(at).child(column);
          if (!wanted.eq(cell)) changed.push({ from, to: from + cell.nodeSize, cell: wanted });
        });
      });
      for (const { from, to, cell } of changed.toReversed()) tr.replaceWith(from, to, cell);
    }
  }

  // Positions in cells.

  /** The stored cell a position is in. */
  cellAt(doc: Node, position: number): InCell | undefined {
    const at = doc.resolve(position);
    for (let depth = 1; depth + 2 <= at.depth; depth++) {
      const table = at.node(depth);
      if (roleOf(table) !== "table") continue;
      const cell = at.node(depth + 2), key = keyOf(table, cell);
      return key === undefined ? undefined : { key, cell, start: at.start(depth + 2), table: { node: table, pos: at.before(depth) } };
    }
    return undefined;
  }

  /** The table a position is in. */
  around(doc: Node, position: number): Placed | undefined {
    return tablesIn(doc).find(({ node, pos }) => position > pos && position < pos + node.nodeSize);
  }

  /** The position right before a table's node. */
  find(doc: Node, table: Node): number {
    return tablesIn(doc).find(({ node }) => node === table)?.pos ?? 0;
  }

  /** A stored cell and the position right before it, or undefined where the document does not show it. */
  cell(doc: Node, key: string): (Placed & { readonly table: Placed }) | undefined {
    for (const table of tablesIn(doc)) {
      if (idOf(table.node, "tableId") !== key.slice(0, key.indexOf("/"))) continue;
      let found: Placed | undefined;
      table.node.forEach((row, rowOffset) => {
        if (found !== undefined || row.firstChild?.attrs.rowId !== key.split("/")[1]) return;
        row.forEach((cell, offset) => { if (keyOf(table.node, cell) === key) found = { node: cell, pos: table.pos + 1 + rowOffset + 1 + offset }; });
      });
      if (found !== undefined) return { ...found, table };
    }
    return undefined;
  }

  /** The cells of the rectangle between two corners. */
  rectangle(doc: Node, from: string, to: string): Placed[] {
    const start = this.cell(doc, from), end = this.cell(doc, to);
    if (start === undefined || end === undefined || start.table.pos !== end.table.pos) return [];
    const place = ({ pos, table }: Placed & { readonly table: Placed }) => {
      const at = doc.resolve(pos);
      return { row: at.index(at.depth - 1), column: at.index(), table };
    };
    const a = place(start), b = place(end), cells: Placed[] = [];
    start.table.node.forEach((row, rowOffset, at) => {
      if (at < Math.min(a.row, b.row) || at > Math.max(a.row, b.row)) return;
      row.forEach((cell, offset, column) => {
        if (column >= Math.min(a.column, b.column) && column <= Math.max(a.column, b.column)) cells.push({ node: cell, pos: start.table.pos + 1 + rowOffset + 1 + offset });
      });
    });
    return cells;
  }

  /** The Text index of an element gap in a cell, or undefined for a cell without paragraphs. */
  textIndex(key: string, element: number): number | undefined {
    const lines = this.shown().get(key) ?? NO_LINES;
    let start = 0;
    for (const [index, { at, entry }] of lines.entries()) {
      if (element <= start + entry.length || index === lines.length - 1) return at + Math.max(0, Math.min(element - start, entry.length));
      start += entry.length + 1;
    }
    return undefined;
  }

  /** A cursor to an element gap in a cell. For a cell without paragraphs, one that is in no cell. */
  cursor(key: string, element: number, bind?: "left" | "right"): Cursor {
    const index = this.textIndex(key, element);
    return index === undefined ? this.text.cursorAt(0) : this.text.cursorAt(index, bind);
  }

  /** The element gap of a cursor in a cell; its start for a cursor that is elsewhere, and undefined for one not known here. */
  element(key: string, cursor: Cursor): number | undefined {
    const index = this.text.cursorIndex(cursor);
    if (index === undefined) return undefined;
    let start = 0;
    for (const { at, entry } of this.shown().get(key) ?? NO_LINES) {
      if (index >= at && index <= at + entry.length) return start + index - at;
      start += entry.length + 1;
    }
    return 0;
  }

  /** The two corners of a selection of whole cells, as prosemirror-tables makes them. */
  corners(selection: Selection): { from: string; to: string; anchor: number; head: number; table: Placed } | undefined {
    if (!("$anchorCell" in selection) || !("$headCell" in selection)) return undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A CellSelection: its class is not this package's to import.
    const { $anchorCell: anchor, $headCell: head } = selection as unknown as { readonly $anchorCell: Selection["$from"]; readonly $headCell: Selection["$from"] };
    const table = anchor.node(-1), from = anchor.nodeAfter && keyOf(table, anchor.nodeAfter), to = head.nodeAfter && keyOf(table, head.nodeAfter);
    return from == null || to == null ? undefined : { from, to, anchor: anchor.pos, head: head.pos, table: { node: table, pos: anchor.before(-1) } };
  }

  // Local edits.

  /**
   * Completes the tables that an edit made or changed: each has its IDs, and as many cells in every
   * row. Joined cells are split: the first keeps the content.
   */
  complete(tr: Transaction, before: Node, moved: (position: number) => number | undefined): void {
    const old = tablesIn(before), known = new Set(old.map(({ node }) => node)), tables = tablesIn(tr.doc);
    if (tables.every(({ node }) => known.has(node)) && tables.length <= old.length) return;
    // Of several with one ID, those that were there keep it. A copy becomes a table of its own.
    const kept = new Set(old.map(({ pos }) => moved(pos)));
    const claimed = new Set(tables.filter(({ pos }) => kept.has(pos)).map(({ node }) => idOf(node, "tableId")));
    const ids = tables.map(({ node, pos }) => {
      const id = idOf(node, "tableId");
      if (id !== undefined && kept.has(pos)) return id;
      if (id === undefined || claimed.has(id)) return newId();
      claimed.add(id);
      return id;
    });
    for (const [index, { node, pos }] of [...tables.entries()].toReversed()) {
      if (idOf(node, "tableId") === ids[index] && (known.has(node) || old.some((each) => sameLayout(each.node, node)))) continue;
      const regular = this.regular(node);
      if (regular !== node) tr.replaceWith(pos, pos + node.nodeSize, regular);
      this.identify(tr, pos, regular, ids[index]!);
    }
  }

  /** A table with a plain cell at every row and column. */
  private regular(table: Node): Node {
    const rows = childrenOf(table).map(childrenOf);
    if (rows[0]!.length > 0 && rows.every((row) => row.length === rows[0]!.length && !row.some(spans))) return table;
    const grid: (Node | undefined)[][] = rows.map(() => []);
    for (const [at, row] of rows.entries()) {
      let column = 0;
      for (const cell of row) {
        while (grid[at]![column] !== undefined) column++;
        // As in HTML, a cell joins at most 1,000 columns.
        const width = Math.min(1000, Math.max(1, Number(cell.attrs.colspan) || 1)), height = Math.max(1, Number(cell.attrs.rowspan) || 1);
        for (let down = at; down < Math.min(rows.length, at + height); down++) {
          for (let across = column; across < column + width; across++) {
            grid[down]![across] = down === at && across === column
              ? cell.type.create({ ...cell.attrs, colspan: 1, rowspan: 1, colwidth: null }, cell.content) : this.emptyCell(cell.type);
          }
        }
        column += width;
      }
    }
    const width = Math.max(1, ...grid.map((row) => row.length));
    return table.type.create(table.attrs, grid.map((row, at) =>
      table.child(at).type.create(table.child(at).attrs, Array.from({ length: width }, (_, column) => row[column] ?? this.emptyCell(this.types.cell)))));
  }

  private emptyCell(type: NodeType): Node {
    return type.create(null, this.shape.nodes([EMPTY_LINE]));
  }

  private identify(tr: Transaction, pos: number, table: Node, id: string): void {
    const rows = childrenOf(table).map(childrenOf), stored = this.tables.read(this.state, id);
    const rowIds = lineIds(rows.map((row) => row.map((cell) => idOf(cell, "rowId"))), stored.rows);
    const columnIds = lineIds(rows[0]!.map((_, column) => rows.map((row) => idOf(row[column]!, "columnId"))), stored.columns);
    const set = (at: number, node: Node, attrs: Attrs) => {
      for (const [name, value] of Object.entries(attrs)) if (node.attrs[name] !== value) tr.setNodeAttribute(at, name, value);
    };
    set(pos, table, { tableId: id });
    table.forEach((row, rowOffset, at) => {
      row.forEach((cell, offset, column) => { set(pos + 1 + rowOffset + 1 + offset, cell, { rowId: rowIds[at], columnId: columnIds[column] }); });
    });
  }

  /**
   * Writes what differs between the tables of two documents, in the current transaction. `before`
   * shows the document, and `head` is where the caret is in `after`.
   */
  write(before: Node, after: Node, head: number | undefined): void {
    const index = this.shown(), old = tablesIn(before);
    const caret = head === undefined ? undefined : this.cellAt(after, head);
    const edits: { readonly at: number; readonly run: () => void }[] = [], fresh: (() => void)[] = [];
    for (const { node } of tablesIn(after)) {
      const id = idOf(node, "tableId");
      if (id === undefined || old.some((each) => each.node === node)) continue;
      const stored = this.tables.read(this.state, id);
      const was = old.find((each) => idOf(each.node, "tableId") === id)?.node ?? (stored.rows.length === 0 ? undefined : this.node(id));
      this.writeLines(id, stored, was, node);
      const rows = new Set(was === undefined ? [] : childrenOf(was)), changed = childrenOf(node).filter((row) => !rows.has(row));
      for (const row of childrenOf(node)) rows.delete(row);
      const cells = new Map([...rows].flatMap(childrenOf).map((cell) => [keyOf(was!, cell), cell]));
      for (const cell of changed.flatMap(childrenOf)) {
        const key = keyOf(node, cell), previous = cells.get(key);
        if (key === undefined || previous?.content.eq(cell.content) === true) continue;
        this.writeCell(key, index.get(key) ?? NO_LINES, previous, cell, caret?.key === key ? this.shape.elementAt(cell, head! - caret.start) : undefined, edits, fresh);
      }
    }
    // From the end, so that no edit moves the place of the next. A cell's first paragraph goes at the
    // start of the Text, where nobody types: at its end, text typed at the same time in the last cell
    // could come after its line break, and so be in this cell.
    for (const { run } of edits.toSorted((left, right) => right.at - left.at)) run();
    for (const run of fresh.toReversed()) run();
  }

  /** Writes the rows, columns and headers. */
  private writeLines(id: string, stored: TableReader, was: Node | undefined, now: Node): void {
    if (was !== undefined && sameLayout(was, now)) return;
    const idsOf = (table: Node | undefined) => {
      const rows = table === undefined ? [] : childrenOf(table).map(childrenOf);
      return {
        rows: rows.map((row) => idOf(row[0]!, "rowId")), columns: (rows[0] ?? []).map((cell) => idOf(cell, "columnId")),
        headers: rows.map((row) => row.map((cell) => cell.type === this.types.header)),
      };
    };
    const old = idsOf(was), next = idsOf(now);
    const table = this.tables.open(this.state, id);
    // Every row and column has its ID: `complete` gave it one.
    const rows = next.rows.map((row) => row!), columns = next.columns.map((column) => column!);
    const headers = headerLines(next.headers, rows.map((row) => stored.headerRows.includes(row)), columns.map((column) => stored.headerColumns.includes(column)));
    const write = (have: readonly string[], had: readonly (string | undefined)[], want: readonly string[], header: readonly boolean[], change: {
      add(id: string, options: { before: string | null; header: boolean }): void; move(id: string, before: string | null): void;
      delete(id: string): void; setHeader(id: string, header: boolean): void;
    }) => {
      const wanted = new Set(want);
      for (const line of had) if (line !== undefined && !wanted.has(line)) change.delete(line);
      const staying = inOrder(want, have), there = new Set(have);
      for (const [at, line] of [...want.entries()].toReversed()) {
        const before = want[at + 1] ?? null;
        if (!there.has(line)) { change.add(line, { before, header: header[at]! }); continue; }
        if (!staying.has(line)) change.move(line, before);
        change.setHeader(line, header[at]!);
      }
    };
    write(stored.rows, old.rows, rows, headers.rows, {
      add: (line, options) => { table.addRow(line, options); }, move: (line, before) => { table.moveRow(line, before); },
      delete: (line) => { table.deleteRow(line); }, setHeader: (line, header) => { table.setRowHeader(line, header); },
    });
    write(stored.columns, old.columns, columns, headers.columns, {
      add: (line, options) => { table.addColumn(line, options); }, move: (line, before) => { table.moveColumn(line, before); },
      delete: (line) => { table.deleteColumn(line); }, setHeader: (line, header) => { table.setColumnHeader(line, header); },
    });
  }

  /** Collects the edits that give a cell its lines: those of its paragraphs, or the ones that make its first. */
  private writeCell(
    key: string, shown: readonly Shown[], was: Node | undefined, now: Node, caret: number | undefined,
    edits: { readonly at: number; readonly run: () => void }[], fresh: (() => void)[],
  ): void {
    const after = this.shape.lines(now);
    if (shown.length === 0) {
      if (after.length > 1 || after[0]!.runs.length > 0 || Object.keys(after[0]!.attributes).length > 0) fresh.push(() => { this.start(key, after); });
      return;
    }
    const own = was === undefined ? [] : this.shape.lines(was);
    const before = own.length === shown.length ? own : shown.map(({ entry }) => entry.line);
    let prefix = 0, suffix = 0;
    while (prefix < before.length && prefix < after.length && sameLine(before[prefix]!, after[prefix]!)) prefix++;
    if (prefix === before.length && prefix === after.length) return;
    while (suffix < before.length - prefix && suffix < after.length - prefix && sameLine(before.at(-1 - suffix)!, after.at(-1 - suffix)!)) suffix++;
    // Keep a line on both sides, which is where lines are added to or taken from.
    if (before.length === prefix + suffix || after.length === prefix + suffix) { if (prefix > 0) prefix--; else suffix--; }
    const first = shown[prefix]!;
    // The other lines of a run whose first ones join another run go with them.
    if (suffix > 0 && shown.at(-1 - suffix)!.run !== first.run) {
      while (suffix > 0 && shown.at(-suffix)!.run === shown.at(-1 - suffix)!.run) suffix--;
    }
    const changed = shown.slice(prefix, shown.length - suffix), lines = after.slice(prefix, after.length - suffix);
    const last = changed.at(-1)!, count = changed.filter(({ run }) => run === first.run).length;
    const have = before.slice(prefix, prefix + count);
    // Text that stays of the last run moves to the end of the first one, as a copy that the server can tell from typing.
    let moved = 0;
    const move = last.run === first.run ? undefined : textMover(this.text);
    if (move !== undefined) {
      const wanted = codePoints(lines, this.shape), kept = codePoints(have, this.shape);
      const tail = codePoints(before.slice(0, shown.length - suffix).filter((_, index) => shown[index]!.run === last.run), this.shape);
      let same = 0;
      while (same < kept.length && same < wanted.length && kept[same] === wanted[same]) same++;
      while (moved < tail.length && moved < wanted.length - same && tail.at(-1 - moved) === wanted.at(-1 - moved)) moved++;
    }
    // The lines of another run: the line break that starts it stays, as its text would join another cell.
    for (const [index, { at, run, entry: { length } }] of changed.entries()) {
      if (index < count) continue;
      const joined = changed[index - 1]!.run === run;
      if (joined) edits.push({ at, run: () => { this.text.delete(at - 1, length + 1); } });
      else if (length > 0) edits.push({ at, run: () => { this.text.delete(at, length); } });
    }
    const skipped = after.slice(0, prefix).reduce((sum, line) => sum + lineLength(line) + 1, 0);
    edits.push({ at: first.at, run: () => {
      const length = textLength(have);
      if (moved > 0) move!(first.at + length, last.at + last.entry.length - moved, moved);
      this.writer.writeLines(first.at, moved === 0 ? have : textLines(this.text, first.at, length + moved), lines,
        caret === undefined ? undefined : first.at + caret - skipped, false);
      this.mark(key, first.at, lines);
    } });
  }

  /** If another writer filled the cell during composition, prepend the new paragraphs to their run. */
  startBefore(key: string, lines: readonly Line[]): number {
    const first = this.shown().get(key)?.[0];
    if (first === undefined) { this.start(key, lines); return 1; }
    const { at, entry: { line, length } } = first, after = length === 0 ? lines : [...lines, line];
    this.writer.writeLines(at, [line], after, undefined, false);
    this.mark(key, at, after);
    return at;
  }

  /** Gives a cell a first paragraph, and any others, as a run of its own. */
  private start(key: string, lines: readonly Line[]): void {
    startCellRun(this.text, key);
    this.writer.writeLines(1, [EMPTY_LINE], lines, undefined, false);
    this.mark(key, 1, lines);
  }

  /** Names the cell on the lines that a line break in it started. */
  private mark(key: string, offset: number, lines: readonly Line[]): void {
    let at = offset;
    for (const line of lines) {
      if (lines.length > 1 && this.text.blockAt(at)[CELL] !== key) this.text.formatBlocks(at, 0, CELL, key);
      at += lineLength(line) + 1;
    }
  }

  // Input method compositions.

  /** Where the paragraphs that hold two element gaps of a cell start and end in the Text, if they are next to each other there. */
  paragraphs(key: string, from: number, to: number): { from: number; to: number } | undefined {
    const start = this.textIndex(key, from), end = this.textIndex(key, to), lines = this.shown().get(key) ?? NO_LINES;
    const holds = (index: number | undefined) => lines.find(({ at, entry }) => index !== undefined && index >= at && index <= at + entry.length);
    const first = holds(start), last = holds(end);
    return first === undefined || last === undefined || first.run !== last.run ? undefined : { from: first.at, to: last.at + last.entry.length };
  }

  /** Whether the document has the row and the column of a cell. */
  has(key: string): boolean {
    const [table, row, column] = key.split("/"), { rows, columns } = this.tables.read(this.state, table!);
    return rows.includes(row!) && columns.includes(column!);
  }

  /** The cell that is the only difference between two documents, or undefined. */
  onlyChange(before: Node, after: Node): string | undefined {
    const old = tablesIn(before), now = tablesIn(after), changed: string[] = [];
    if (old.length !== now.length) return undefined;
    for (const [index, { node }] of now.entries()) {
      const was = old[index]!.node;
      if (was === node) continue;
      const cells = childrenOf(was).flatMap(childrenOf), next = childrenOf(node).flatMap(childrenOf);
      if (cells.length !== next.length) return undefined;
      for (const [at, cell] of next.entries()) {
        const key = keyOf(node, cell);
        if (key === undefined || key !== keyOf(was, cells[at]!)) return undefined;
        if (!cell.eq(cells[at]!)) changed.push(key);
      }
    }
    return changed.length === 1 ? changed[0] : undefined;
  }
}

/**
 * The IDs of rows or columns, from those of their cells. A line has the ID most of its cells have. One
 * without IDs, as when its cells were pasted over, is the stored line that came next and is gone; or else new.
 */
function lineIds(lines: readonly (readonly (string | undefined)[])[], stored: readonly string[]): string[] {
  const used = new Set<string>();
  const ids = lines.map((cells) => {
    const counts = new Map<string, number>();
    for (const id of cells) if (id !== undefined && !used.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
    let most: string | undefined;
    for (const [id, count] of counts) if (most === undefined || count > counts.get(most)!) most = id;
    if (most !== undefined) used.add(most);
    return most;
  });
  let previous: string | undefined;
  return ids.map((known) => {
    let id = known;
    if (id === undefined) {
      const next = stored[previous === undefined ? 0 : stored.indexOf(previous) + 1];
      id = next !== undefined && (previous === undefined || stored.includes(previous)) && !used.has(next) ? next : newId();
      used.add(id);
    }
    previous = id;
    return id;
  });
}

/** The most of `want` that is in the order it has in `have`: these stay where they are, and only the others move. */
function inOrder(want: readonly string[], have: readonly string[]): ReadonlySet<string> {
  const places = new Map(have.map((id, place) => [id, place]));
  const known = want.filter((id) => places.has(id)).map((id) => ({ id, place: places.get(id)! }));
  if (known.every(({ place }, index) => index === 0 || known[index - 1]!.place < place)) return new Set(known.map(({ id }) => id));
  // The longest rising sequence: for each length, the end of the one that ends lowest.
  const ends: number[] = [], before: (number | undefined)[] = [];
  for (const [index, { place }] of known.entries()) {
    let length = ends.findIndex((end) => known[end]!.place > place);
    if (length === -1) length = ends.length;
    before[index] = ends[length - 1];
    ends[length] = index;
  }
  const staying = new Set<string>();
  for (let index = ends.at(-1); index !== undefined; index = before[index]) staying.add(known[index]!.id);
  return staying;
}

/**
 * Which rows and columns are headers, from which cells are header cells. A header is a whole row or
 * column: one starts when all its cells are header cells, and ends when none is on its own account. So
 * making one cell a header, or a header row's cell an ordinary one, changes nothing.
 */
function headerLines(cells: readonly (readonly boolean[])[], rows: readonly boolean[], columns: readonly boolean[]): { rows: readonly boolean[]; columns: readonly boolean[] } {
  if (cells.every((row, at) => row.every((header, column) => header === (rows[at]! || columns[column]!)))) return { rows, columns };
  // A column of header cells is a header column, not a header row for each of them.
  if (rows.length > 1 && columns.length === 1 && !rows.includes(true) && cells.every(([header]) => header)) return { rows, columns: [true] };
  const all = columns.every(Boolean);
  const headerRows = cells.map((row, at) => rows[at]! ? row.some((header, column) => header && (all || !columns[column]!)) : !all && row.every(Boolean));
  const others = cells.filter((_, at) => !headerRows[at]);
  return { rows: headerRows, columns: columns.map((stored, column) => {
    if (others.length === 0) return stored;
    return stored ? others.some((row) => row[column]) : others.every((row) => row[column]);
  }) };
}
