// Tables that several people edit at once: rows and columns in a Map, the text of the cells in a Text.
// A table is every row times every column, so no cell is ever made, and none can be missing or left
// over. Import it from "@articollab/core/tables".
import type { ElementId } from "articulated";
import { attributeValue } from "./marks.ts";
import { compareKeys } from "./map-index.ts";
import { RuntimeMap, type MapCollection, type MapState } from "./map.ts";
import type { StandardSchemaV1 } from "./payload.ts";
import { isRank, rankInto } from "./rank.ts";
import {
  CELL, cellTexts, map, text, type BlockConfig, type BlockShape, type EmbedShape, type JsonValue, type MapSchema, type MarkShape, type TextSchema,
} from "./schema.ts";
import { isTableId, shownInCell, startCellRun } from "./table-helpers.ts";
import { RuntimeText, type TextBlock, type TextState } from "./text.ts";

/** What is stored for one row or column, under `<table>/r/<row>` or `<table>/c/<column>`. */
export type TableLine = {
  /** Its place among the others. */
  rank: string;
  header?: true;
};

/** The paragraph attribute that names a paragraph's cell, `<table>/<row>/<column>`. */
export type CellBlock = { readonly cell: BlockConfig<string> };

/** The collections `defineTables()` adds to a document. */
export type TableCollections<M extends MarkShape = {}, B extends BlockShape = {}, E extends EmbedShape = {}> = {
  readonly tables: MapSchema<TableLine>;
  readonly tableCells: TextSchema<M, B & CellBlock, E>;
};

/** The state of a document with the collections of `defineTables()`. */
export interface TableState {
  readonly tables: MapCollection<TableLine>;
  readonly tableCells: { blocks(): readonly TextBlock<CellBlock>[] };
}

/** One table, to read. It always shows what the document holds now. */
export interface TableReader {
  /** The IDs of the rows, in order. */
  readonly rows: readonly string[];
  /** The IDs of the columns, in order. */
  readonly columns: readonly string[];
  /** The rows and columns that are headers. */
  readonly headerRows: readonly string[];
  readonly headerColumns: readonly string[];
  /** The text of a cell, its paragraphs separated by "\n"; `""` for an empty one, and where there is no cell. */
  text(row: string, column: string): string;
  /** The text of every cell, row by row. */
  toArray(): string[][];
}

/** Where a new row or column goes, and whether it is a header. */
export interface TableLineOptions {
  /** The one it goes right before; last by default, or if there is no such one. */
  readonly before?: string | null;
  readonly header?: boolean;
}

/**
 * One table, to change. Its methods throw when the row or column they name is not there, except for
 * the deletes. IDs come from the caller, because an action runs on the page and on the server.
 */
export interface Table extends TableReader {
  addRow(id: string, options?: TableLineOptions): void;
  addColumn(id: string, options?: TableLineOptions): void;
  /** Moves a row right before another; `null`, or one that is not there, makes it the last. */
  moveRow(id: string, before: string | null): void;
  moveColumn(id: string, before: string | null): void;
  /** Deletes a row. The text of its cells stays in the document, so that undo brings it back. */
  deleteRow(id: string): void;
  deleteColumn(id: string): void;
  /** Makes a row a header, or an ordinary row again. */
  setRowHeader(id: string, header: boolean): void;
  setColumnHeader(id: string, header: boolean): void;
  /** Replaces the text of a cell; "\n" starts a paragraph. What stays the same keeps its marks. */
  setText(row: string, column: string, value: string): void;
}

export interface TablesOptions<M extends MarkShape, B extends BlockShape, E extends EmbedShape> {
  /** The marks, paragraph attributes and embeds of the text in cells, as for `text()`. */
  readonly marks?: M;
  readonly blocks?: B;
  readonly embeds?: E;
}

/** What `defineTables()` returns. */
export interface Tables<M extends MarkShape = {}, B extends BlockShape = {}, E extends EmbedShape = {}> {
  /** Spread these into `defineDocument()`. All tables of a document share them. */
  readonly collections: TableCollections<M, B, E>;
  /** The table with this ID, to change in a transaction, an action or `server.write()`. */
  open(state: TableState, id: string): Table;
  /** The table with this ID, to read, also in a check. One that nobody made has no rows and columns. */
  read(state: TableState, id: string): TableReader;
}

function requireId(id: string, name: string): void {
  if (!isTableId(id)) throw new TypeError(`A ${name} ID must be a nonempty string without "/": ${JSON.stringify(id)}`);
}

function schemaOf<T>(message: string, test: (value: unknown) => boolean): StandardSchemaV1<T, unknown> {
  return Object.freeze({
    "~standard": Object.freeze({
      version: 1, vendor: "articollab", validate: (value: unknown) => test(value) ? { value } : { issues: [{ message }] },
    }),
  });
}

const lineSchema = schemaOf<TableLine>("must be a table's row or column", (value) => typeof value === "object" && value !== null &&
  "rank" in value && isRank(value.rank) && (!("header" in value) || value.header === true) &&
  Object.keys(value).every((key) => key === "rank" || key === "header"));

const cellSchema = schemaOf<string>("must name a table, a row and a column", (value) =>
  typeof value === "string" && value.split("/").length === 3 && value.split("/").every(isTableId));

/**
 * Defines the collections that hold a document's tables, and how to read and change one. Give the
 * cells the marks, paragraph attributes and embeds they share with the Text around the tables.
 */
export function defineTables<const M extends MarkShape = {}, const B extends BlockShape = {}, const E extends EmbedShape = {}>(
  options: TablesOptions<M, B, E> = {}
): Tables<M, B, E> {
  const { marks, blocks, embeds } = options;
  if (blocks !== undefined && Object.hasOwn(blocks, CELL)) throw new TypeError(`Tables use the paragraph attribute ${CELL} themselves`);
  const cells = text({
    ...(marks === undefined ? {} : { marks }), blocks: { ...blocks, [CELL]: { payload: cellSchema } }, ...(embeds === undefined ? {} : { embeds }),
  });
  cellTexts.add(cells);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The Text above has exactly these options.
  const collections = Object.freeze({ tables: map(lineSchema), tableCells: cells }) as TableCollections<M, B, E>;
  return Object.freeze({
    collections,
    open: (state: TableState, id: string) => openTable(state, id),
    read(state: TableState, id: string) {
      const table = openTable(state, id);
      return Object.freeze({
        get rows() { return table.rows; },
        get columns() { return table.columns; },
        get headerRows() { return table.headerRows; },
        get headerColumns() { return table.headerColumns; },
        text: (row: string, column: string) => table.text(row, column),
        toArray: () => table.toArray(),
      });
    },
  });
}

/** The rows or columns of one table, in order. */
interface Lines {
  readonly ids: readonly string[];
  readonly ranks: readonly string[];
  readonly headers: readonly string[];
}

const NO_LINES: Lines = Object.freeze({ ids: Object.freeze([]), ranks: Object.freeze([]), headers: Object.freeze([]) });
const NO_TEXT: readonly CellLine[] = Object.freeze([]);

/** The rows and columns of every table, by `<table>/r` and `<table>/c`, for each version of the Map read. */
const orders = new WeakMap<object, ReadonlyMap<string, Lines>>();

function linesIn(state: MapState<TableLine>, name: string): Lines {
  let order = orders.get(state);
  if (order === undefined) {
    const found = new Map<string, { readonly id: string; readonly line: TableLine }[]>();
    for (const [key, value] of state.entries()) {
      const at = key.lastIndexOf("/"), group = key.slice(0, at);
      const entry = { id: key.slice(at + 1), line: value };
      const others = found.get(group);
      if (others === undefined) found.set(group, [entry]);
      else others.push(entry);
    }
    order = new Map([...found].map(([group, entries]) => {
      entries.sort((left, right) => compareKeys(left.line.rank, right.line.rank) || compareKeys(left.id, right.id));
      return [group, Object.freeze({
        ids: Object.freeze(entries.map(({ id }) => id)), ranks: Object.freeze(entries.map(({ line }) => line.rank)),
        headers: Object.freeze(entries.filter(({ line }) => line.header === true).map(({ id }) => id)),
      })];
    }));
    orders.set(state, order);
  }
  return order.get(name) ?? NO_LINES;
}

/** A paragraph of a cell: the line break that starts it, and its run of paragraphs next to each other. */
interface CellLine { readonly id: Readonly<ElementId>; readonly run: number }

/** Every cell's paragraphs in order, for each version of the Text read. */
const cellIndexes = new WeakMap<TextState, Map<string, readonly CellLine[]>>();

function cellIndex(state: TextState): Map<string, readonly CellLine[]> {
  const known = cellIndexes.get(state);
  if (known !== undefined) return known;
  const index = new Map<string, readonly CellLine[]>();
  let last: JsonValue | undefined, run = 0;
  for (const { id, attributes } of state.blockList()) {
    const cell = attributeValue(attributes, CELL);
    if (cell !== last) run++;
    last = cell;
    if (id === null || typeof cell !== "string") continue;
    index.set(cell, [...index.get(cell) ?? NO_TEXT, { id, run }]);
  }
  cellIndexes.set(state, index);
  return index;
}

/** A paragraph's elements: the index of the first, and their characters. */
function contentOf(state: TextState, { id }: CellLine): { readonly index: number; readonly text: string } {
  const index = state.indexOf(id) + 1;
  let content = "";
  for (let at = index; at < state.length; at++) {
    const character = state.valueFor(state.idAt(at));
    if (character === "\n") break;
    content += character;
  }
  return { index, text: content };
}

interface ShownLine extends CellLine { readonly index: number; readonly text: string; readonly empty: boolean }

function shownLines(state: TextState, cell: string): readonly ShownLine[] {
  return shownInCell((cellIndex(state).get(cell) ?? NO_TEXT).map((line) => {
    const content = contentOf(state, line);
    return { ...line, ...content, empty: content.text === "" };
  }));
}

function openTable({ tables, tableCells }: TableState, table: string): Table {
  requireId(table, "table");
  if (!(tables instanceof RuntimeMap) || !(tableCells instanceof RuntimeText)) {
    throw new TypeError("A table needs the state of a document with the collections of defineTables()");
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `instanceof` forgets the Map's value type.
  const order = tables as RuntimeMap<TableLine>, cells: RuntimeText = tableCells;
  const rows = () => linesIn(order.state, `${table}/r`), columns = () => linesIn(order.state, `${table}/c`);

  const lines = (kind: "r" | "c", name: string, read: () => Lines) => {
    const place = (id: string, before: string | null): string => {
      const { ids, ranks } = read(), target = before === null ? -1 : ids.indexOf(before);
      return rankInto((at) => ranks[at]!, ids.length, ids.indexOf(id), target === -1 ? ids.length : target, id);
    };
    const key = (id: string) => `${table}/${kind}/${id}`;
    return {
      add: (id: string, { before = null, header = false }: TableLineOptions = {}): void => {
        requireId(id, name);
        if (tables.has(key(id))) throw new Error(`Table ${table} already has a ${name} ${id}`);
        tables.set(key(id), header ? { rank: place(id, before), header: true } : { rank: place(id, before) });
      },
      move: (id: string, before: string | null): void => {
        const { ids, ranks } = read(), at = ids.indexOf(id);
        if (at === -1) throw new Error(`Table ${table} has no ${name} ${id}`);
        const rank = before === id ? ranks[at]! : place(id, before);
        if (rank !== ranks[at]) tables.update(key(id), { rank });
      },
      delete: (id: string): void => {
        if (tables.has(key(id))) tables.delete(key(id));
      },
      setHeader: (id: string, header: boolean): void => {
        const { ids, headers } = read();
        if (!ids.includes(id)) throw new Error(`Table ${table} has no ${name} ${id}`);
        if (headers.includes(id) !== header) tables.update(key(id), { header: header ? true : undefined });
      },
    };
  };
  const row = lines("r", "row", rows), column = lines("c", "column", columns);

  const read = (cell: string): string => shownLines(cells.state, cell).map((line) => line.text).join("\n");
  const cellText = (rowId: string, columnId: string): string =>
    rows().ids.includes(rowId) && columns().ids.includes(columnId) ? read(`${table}/${rowId}/${columnId}`) : "";
  return Object.freeze({
    get rows() { return rows().ids; },
    get columns() { return columns().ids; },
    get headerRows() { return rows().headers; },
    get headerColumns() { return columns().headers; },
    text: cellText,
    toArray: () => rows().ids.map((rowId) => columns().ids.map((columnId) => read(`${table}/${rowId}/${columnId}`))),
    addRow: row.add, addColumn: column.add,
    moveRow: row.move, moveColumn: column.move,
    deleteRow: row.delete, deleteColumn: column.delete,
    setRowHeader: row.setHeader, setColumnHeader: column.setHeader,
    setText(rowId: string, columnId: string, value: string): void {
      if (typeof value !== "string") throw new TypeError("A cell's text must be a string");
      if (!rows().ids.includes(rowId)) throw new Error(`Table ${table} has no row ${rowId}`);
      if (!columns().ids.includes(columnId)) throw new Error(`Table ${table} has no column ${columnId}`);
      if (cellText(rowId, columnId) !== value) cells.together(() => { writeCell(cells, `${table}/${rowId}/${columnId}`, value); });
    },
  });
}

// oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
const elements = (value: string): string[] => [...value];

/** Separate runs can have another cell between them. Keep whole runs outside the edit in place. */
function changedRuns(shown: readonly ShownLine[], value: string) {
  const groups = shown[0]!.run === shown.at(-1)!.run ? [shown] : Map.groupBy(shown, (line) => line.run).values();
  const runs = Array.from(groups, (lines) => ({
    id: lines[0]!.id, start: lines[0]!.index, text: lines.map((line) => line.text).join("\n"),
  }));
  let first = 0, last = runs.length - 1;
  // Leave at least one character in the replacement. A run that becomes empty is
  // hidden, so a blank paragraph must share a run with a neighboring paragraph.
  while (first < last) {
    const prefix = runs[first]!.text + "\n";
    if (prefix.length >= value.length || !value.startsWith(prefix)) break;
    value = value.slice(prefix.length);
    first++;
  }
  while (first < last) {
    const suffix = "\n" + runs[last]!.text;
    if (suffix.length >= value.length || !value.endsWith(suffix)) break;
    value = value.slice(0, -suffix.length);
    last--;
  }
  return { runs: runs.slice(first, last + 1), value };
}

/** A join across runs cannot remove the second run's opening break. Copy its surviving tail as rich text. */
function copyTail(cells: RuntimeText, at: number, source: TextState, from: number, count: number): void {
  for (const { insert, attributes = {} } of source.toDeltaRange(from, count)) {
    let length = 1;
    if (typeof insert === "string") {
      cells.insert(at, insert);
      const chars = elements(insert);
      length = chars.length;
      // The delta carries marks. Each surviving break also starts a paragraph
      // with its own attributes. writeCell assigns the cell to the whole edit.
      for (const [offset, char] of chars.entries()) {
        if (char !== "\n") continue;
        const block = source.blockAttributesOf(source.idAt(from + offset));
        for (const [key, value] of Object.entries(block)) {
          if (key !== CELL) cells.formatBlocks(at + offset + 1, 0, key, value);
        }
      }
    } else {
      const [key, value] = Object.entries(insert)[0]!;
      cells.insertEmbed(at, key, value);
    }
    for (const key of new Set([...Object.keys(cells.attributesAt(at)), ...Object.keys(attributes)])) {
      cells.format(at, length, key, attributeValue(attributes, key) ?? null);
    }
    from += length;
    at += length;
  }
}

/** Gives a cell other text. Inside one transaction, so that undo sees which line breaks start a cell. */
function writeCell(cells: RuntimeText, cell: string, replacement: string): void {
  let shown = shownLines(cells.state, cell);
  // Filling a table reads the Text once, not for every cell: the paragraphs found pass on to the new
  // state. The old one, which a refused action goes back to, must not see them change.
  const index = cellIndex(cells.state), kept = shown.length < 2;
  cellIndexes.delete(cells.state);
  if (shown.length === 0) {
    startCellRun(cells, cell);
    const line = { id: cells.state.idAt(0), run: 0 };
    shown = [{ ...line, index: 1, text: "", empty: true }];
    index.set(cell, [line]);
  }

  const { runs, value } = changedRuns(shown, replacement);
  const first = runs[0]!, last = runs.at(-1)!;
  const old = elements(first.text), end = first === last ? old : elements(last.text), next = elements(value);
  let prefix = 0, suffix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  const available = first === last ? old.length - prefix : end.length;
  while (suffix < available && suffix < next.length - prefix && end.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;

  // Keep the prefix in place, or the suffix when there is no prefix. Empty the
  // other runs from right to left without deleting their opening breaks.
  const source = cells.state, target = prefix === 0 ? last : first;
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (run !== target) cells.delete(run.start, elements(run.text).length);
  }
  const start = target === first ? first.start : cells.state.indexOf(target.id) + 1;
  const removed = (target === first ? old : end).length - prefix - (target === last ? suffix : 0);
  if (removed > 0) cells.delete(start + prefix, removed);
  const inserted = next.slice(prefix, next.length - suffix);
  if (inserted.length > 0) cells.insert(start + prefix, inserted.join(""));
  if (target !== last && suffix > 0) copyTail(cells, start + next.length - suffix, source, last.start + end.length - suffix, suffix);
  if (target === last ? inserted.includes("\n") : next.includes("\n", prefix)) {
    cells.formatBlocks(start, next.length, CELL, cell);
    cells.formatBlocks(start + next.length, 0, CELL, cell);
  } else if (kept) cellIndexes.set(cells.state, index);
}
