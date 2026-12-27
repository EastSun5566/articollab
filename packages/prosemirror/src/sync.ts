import { Node, type Fragment, type Schema } from "prosemirror-model";
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

import type { ClientDocument, Cursor, SchemaShape, TextChangeEvent, TextSchema, UndoManager } from "@articollab/core";
import { collectionSchema } from "@articollab/core/adapter";
import { basicMapping, EMBED_CHARACTER, lineLength, sameJson, TABLE, TextShape, textLines, type Attributes, type Line, type TextMapping } from "./mapping.ts";
import { mergesCells, sameTables, TableStore, type AnyTables } from "./tables.ts";
import { codePoints, isEmbed, LineWriter, splice, textLength, type Gap, type SyncedText } from "./writer.ts";

/** A selection as two cursors; `from === to` is a caret. */
export interface CursorSelection {
  readonly from: Cursor;
  readonly to: Cursor;
  /** The table cell the selection is in, as `<table>/<row>/<column>`: `from` and `to` are then in the Text of the cells. */
  readonly cell?: string;
  /** Two opposite corners of a selection of whole cells: `from` and `to` are then around the table. */
  readonly cells?: { readonly from: string; readonly to: string };
}

/** The document a binding writes through: its Text, transactions and replay state. */
interface SyncedDocument {
  readonly state: Readonly<Record<string, unknown>>;
  transact(callback: () => void): void;
  readonly replayConflict: unknown;
  readonly readOnly?: boolean;
}

export interface TextSyncOptions {
  /** Which nodes and marks stand for the Text's lines; `basicMapping` by default. */
  readonly mapping?: TextMapping;
  /**
   * What `defineTables()` returned for this document, to show and edit its tables where the Text has a
   * `table` embed. The schema needs the nodes of prosemirror-tables, made with `withTableIds()`.
   */
  readonly tables?: AnyTables;
  /** Ends an undo step around a confirmed input method composition, so it is a step of its own. */
  readonly history?: UndoManager;
  /** Whether local edits may be written now; an edit is refused while it returns false. */
  readonly canEdit?: () => boolean;
  /** Called with an error that stopped the binding; local edits are refused from then on. */
  readonly onError?: (error: unknown) => void;
  /** Called with the text of a composition that could not be written, for the user to copy. */
  readonly onUnsentComposition?: (text: string) => void;
}

/** Paths of a schema whose collection is a Text. */
export type TextPath<S extends SchemaShape> = { [K in keyof S & string]: S[K] extends TextSchema ? K : never }[keyof S & string];

const syncKey = new PluginKey<SyncState>("articollab-text-sync");
// The Unicode flag matches lone surrogates but not complete surrogate pairs.
const nonPlainText = /[\r\n\uD800-\uDFFF\uFFFC]/u;

/** The plugin's state: its binding, and whether the latest transaction came from the Text. */
interface SyncState {
  readonly binding: TextBinding;
  readonly fromText: boolean;
}

/** A fragment's nodes, so that nodes cross between copies of prosemirror-model as an array. */
function children(fragment: Fragment): Node[] {
  const nodes: Node[] = [];
  fragment.forEach((node) => { nodes.push(node); });
  return nodes;
}

/** Whether a fragment holds exactly `nodes`. */
function holds(fragment: Fragment, nodes: readonly Node[]): boolean {
  return fragment.childCount === nodes.length && nodes.every((node, index) => node.eq(fragment.child(index)));
}

/**
 * The top-level children that differ between two documents, with one unchanged neighbor on each
 * side: `[from, toA)` in `a` and `[from, toB)` in `b`. Rebuilding such a window can never call for
 * a merge with a node outside it, since its neighbors' edge lines did not change.
 */
function changedWindow(a: Node, b: Node): { from: number; toA: number; toB: number } | undefined {
  const start = a.content.findDiffStart(b.content);
  if (start === null) return undefined;
  const end = a.content.findDiffEnd(b.content) ?? { a: a.content.size, b: b.content.size };
  let endA = end.a, endB = end.b;
  // When the change repeats nearby content, the two ends can overlap the start.
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) { endA += overlap; endB += overlap; }
  const after = (doc: Node, position: number) => {
    const resolved = doc.resolve(position);
    return resolved.depth === 0 ? resolved.index(0) : resolved.index(0) + 1;
  };
  const first = Math.min(a.resolve(start).index(0), after(a, endA), after(b, endB));
  return {
    from: Math.max(0, first - 1),
    toA: Math.min(a.childCount, after(a, endA) + 1),
    toB: Math.min(b.childCount, after(b, endB) + 1),
  };
}

/** What a line holds, its text, marks and embeds, as a string to compare; not its paragraph attributes. */
function lineContent(line: Line): string {
  return JSON.stringify(line.runs);
}

/** How many unchanged lines past each edge of a change a move is looked for in. */
const MOVE_REACH = 8;

/** A move of lines `[index, index + count)` to right before line `to`, numbered within some lines. */
interface LineMove { readonly index: number; readonly count: number; readonly to: number }

/**
 * The move that turns `before` into `after`, both some lines in order, when `after` only reorders
 * whole lines of `before`, by their text, marks and embeds: the lines that differ are a rotation of
 * the old ones. Their paragraph attributes may change too. Of the two ways to read a rotation, the
 * lines that moved are those that hold line `selected` of `after`, where the selection is after a
 * drop or a move command; otherwise those with fewer elements. Unchanged lines at the edges of
 * the change can belong to the move, when their content repeats.
 */
function lineMove(before: readonly Line[], after: readonly Line[], selected?: number): LineMove | undefined {
  if (before.length !== after.length || before.length < 2) return undefined;
  const old = before.map(lineContent), now = after.map(lineContent);
  const same = (index: number) => old[index] === now[index] && sameJson(before[index]!.attributes, after[index]!.attributes);
  let start = 0, end = before.length;
  while (start < end && same(start)) start++;
  while (end > start && same(end - 1)) end--;
  // One changed line is no reordering.
  if (end - start < 2) return undefined;
  /** The move that turns the old lines from `from` to `to` into the new ones, if they are a rotation. */
  const rotation = (from: number, to: number): LineMove | undefined => {
    const count = to - from;
    // Only paragraph attributes changed: nothing moved.
    if (old.slice(from, to).every((content, index) => content === now[from + index])) return undefined;
    for (let shift = 1; shift < count; shift++) {
      // `after` holds the old lines from `from + shift` first, then those before them.
      if (now[from] !== old[from + shift]) continue;
      let rotated = true;
      for (let index = 0; index < count && rotated; index++) rotated = now[from + index] === old[from + (index + shift) % count];
      if (!rotated) continue;
      const up: LineMove = { index: from + shift, count: count - shift, to: from };
      const down: LineMove = { index: from, count: shift, to };
      if (selected !== undefined && selected >= from && selected < to) return selected < from + count - shift ? up : down;
      const size = (head: number, tail: number) => before.slice(head, tail).reduce((sum, line) => sum + lineLength(line) + 1, 0);
      return size(from + shift, to) <= size(from, from + shift) ? up : down;
    }
    return undefined;
  };
  // Unchanged lines at the edges can belong to the move all the same, when their content repeats. The
  // smallest rotation is the move, unless a larger one holds the selection: of two equal lines, the
  // one the selection is in moved.
  let smallest: LineMove | undefined;
  for (let from = start; from >= Math.max(0, start - MOVE_REACH); from--) {
    for (let to = end; to <= Math.min(before.length, end + MOVE_REACH); to++) {
      const selects = selected !== undefined && selected >= from && selected < to;
      if (smallest !== undefined && !selects) continue;
      const move = rotation(from, to);
      if (move === undefined) continue;
      if (selects || selected === undefined) return move;
      smallest = move;
    }
  }
  return smallest;
}

/** `lines` after `move`. */
function movedLines(lines: readonly Line[], move: LineMove): Line[] {
  const moved = lines.slice(move.index, move.index + move.count);
  const rest = [...lines.slice(0, move.index), ...lines.slice(move.index + move.count)];
  const at = move.to > move.index ? move.to - move.count : move.to;
  rest.splice(at, 0, ...moved);
  return rest;
}

/** The line of `lines`, starting at element `offset`, that holds element gap `element`. */
function lineAt(lines: readonly Line[], offset: number, element: number): number | undefined {
  let start = offset;
  for (const [index, line] of lines.entries()) {
    const end = start + lineLength(line);
    if (element >= start && element <= end) return index;
    start = end + 1;
  }
  return undefined;
}

/** Keeps one editor and one Text in step; created when the plugin's view starts. */
export class TextBinding {
  readonly shape: TextShape;
  readonly tables: TableStore | undefined;
  private readonly writer: LineWriter;
  private readonly text: SyncedText;
  private readonly doc: SyncedDocument;
  private readonly options: TextSyncOptions;
  private view: EditorView | undefined;
  private stop: (() => void) | undefined;
  /** True while this binding writes, so its own changes are not applied back. */
  private writing = false;
  private failure: { error: unknown } | undefined;
  /** The selection as cursors, kept current so a change from elsewhere can put it back on the same text. */
  selection: CursorSelection | undefined;
  private composition: {
    /**
     * The table cell it is in, if any: `from` and `gaps` are then in the Text of the cells. `offset` is where
     * the cell's text started there, less what other cells hold in between; undefined for a cell nobody typed in.
     */
    readonly cell: { readonly key: string; readonly offset: number | undefined } | undefined;
    readonly base: Node; readonly from: number; readonly gaps: readonly Gap[];
    readonly selection: CursorSelection | undefined; incoming: boolean; cancelled: boolean;
  } | undefined;
  private ending: ReturnType<typeof setTimeout> | undefined;

  constructor(doc: SyncedDocument, text: SyncedText, schema: Schema, options: TextSyncOptions) {
    this.doc = doc;
    this.text = text;
    this.options = options;
    const mapping = options.mapping ?? basicMapping;
    this.tables = options.tables === undefined ? undefined : new TableStore(options.tables, doc.state, schema, mapping);
    this.shape = new TextShape(schema, mapping, this.tables);
    this.writer = new LineWriter(text, this.shape);
  }

  get failed(): boolean { return this.failure !== undefined; }
  get composing(): boolean { return this.composition !== undefined; }
  /** Whether a composition that ended waits to be written. */
  get finishing(): boolean { return this.ending !== undefined; }

  /** Whether a local edit may be written now. */
  canWrite(): boolean {
    return !this.failed && (this.options.canEdit?.() ?? true) && this.doc.replayConflict === null && this.doc.readOnly !== true;
  }

  private fail(error: unknown): never {
    if (this.failure === undefined) {
      this.failure = { error };
      this.composition = undefined;
      try { this.options.onError?.(error); } catch { /* Reporting a failure must not replace it. */ }
    }
    throw this.failure.error;
  }

  attach(view: EditorView): void {
    this.view = view;
    const stops = [
      this.text.observe((event) => { this.received(() => { this.apply(view, event); }); }),
      this.tables?.observe(() => { this.received(() => { this.showTables(view); }); }),
    ];
    this.stop = () => { for (const stop of stops) stop?.(); };
    // Show the Text if the editor started from something else.
    const standard = this.shape.doc(textLines(this.text));
    if (!standard.eq(view.state.doc)) this.show(view, standard);
    else this.selection = this.cursorsOf(view.state);
  }

  detach(): void {
    this.stop?.();
    this.stop = undefined;
    this.view = undefined;
    this.composition = undefined;
    clearTimeout(this.ending);
  }

  /** The selection of `state` as cursors; its document must show the Text. */
  cursorsOf(state: Pick<EditorState, "doc" | "selection">): CursorSelection {
    const { tables } = this, corners = tables?.corners(state.selection);
    if (corners !== undefined) {
      const at = this.shape.elementAt(state.doc, corners.table.pos);
      return { from: this.text.cursorAt(at, "right"), to: this.text.cursorAt(at + 1), cells: { from: corners.from, to: corners.to } };
    }
    const inside = tables?.cellAt(state.doc, state.selection.from);
    if (tables !== undefined && inside !== undefined && tables.cellAt(state.doc, state.selection.to)?.key === inside.key) {
      const { key, cell, start: base } = inside;
      const from = tables.shape.elementAt(cell, state.selection.from - base), to = tables.shape.elementAt(cell, state.selection.to - base);
      if (from !== to) return { from: tables.cursor(key, from, "right"), to: tables.cursor(key, to), cell: key };
      const caret = tables.cursor(key, from);
      return { from: caret, to: caret, cell: key };
    }
    const start = this.shape.elementAt(state.doc, state.selection.from), end = this.shape.elementAt(state.doc, state.selection.to);
    if (start === end) {
      const caret = this.text.cursorAt(start);
      return { from: caret, to: caret };
    }
    return { from: this.text.cursorAt(start, "right"), to: this.text.cursorAt(end) };
  }

  /** A selection's current positions in `doc`, or undefined while an anchor is unknown here. */
  resolve(cursors: CursorSelection, doc: Node): { from: number; to: number } | undefined {
    if (cursors.cells !== undefined) {
      const cells = this.cellsOf(cursors, doc), last = cells.at(-1);
      return last === undefined ? undefined : { from: cells[0]!.pos, to: last.pos + last.node.nodeSize };
    }
    if (cursors.cell !== undefined) {
      const { tables } = this, cell = tables?.cell(doc, cursors.cell);
      if (tables === undefined || cell === undefined) return undefined;
      const from = tables.element(cursors.cell, cursors.from), to = tables.element(cursors.cell, cursors.to);
      if (from === undefined || to === undefined) return undefined;
      const place = (element: number) => cell.pos + 1 + tables.shape.positionAt(cell.node, element);
      return { from: place(Math.min(from, to)), to: place(Math.max(from, to)) };
    }
    const from = this.text.cursorIndex(cursors.from), to = this.text.cursorIndex(cursors.to);
    if (from === undefined || to === undefined) return undefined;
    // A deleted selection collapses instead of inverting.
    return { from: this.shape.positionAt(doc, Math.min(from, to)), to: this.shape.positionAt(doc, Math.max(from, to)) };
  }

  /** The whole cells a selection holds, with the position right before each; none for a selection of text. */
  cellsOf({ cells }: CursorSelection, doc: Node): readonly { readonly node: Node; readonly pos: number }[] {
    return cells === undefined ? [] : this.tables?.rectangle(doc, cells.from, cells.to) ?? [];
  }

  /** Replaces the editor's document with `target`, keeping the selection on the same text. */
  private show(view: EditorView, target: Node): void {
    const tr = view.state.tr;
    if (!target.eq(tr.doc)) tr.replaceWith(0, tr.doc.content.size, children(target.content));
    this.dispatchFromText(view, tr);
  }

  /** Shows what changed in the tables. */
  private showTables(view: EditorView): void {
    const { tr } = view.state;
    this.tables?.show(tr);
    if (tr.docChanged) this.dispatchFromText(view, tr);
  }

  private dispatchFromText(view: EditorView, tr: Transaction): void {
    // All tables, as the selection's cursors are placed in what the document holds now.
    this.tables?.show(tr);
    this.restoreSelection(tr);
    view.dispatch(tr.setMeta(syncKey, "text").setMeta("addToHistory", false));
  }

  private restoreSelection(tr: Transaction): void {
    const range = this.selection === undefined ? undefined : this.resolve(this.selection, tr.doc);
    const cells = this.selection?.cells, anchor = cells && this.tables?.cell(tr.doc, cells.from), head = cells && this.tables?.cell(tr.doc, cells.to);
    if (anchor !== undefined && head !== undefined) selectCells(tr, anchor.pos, head.pos);
    else if (range !== undefined) tr.setSelection(TextSelection.between(tr.doc.resolve(range.from), tr.doc.resolve(range.to)));
    this.selection = this.cursorsOf(tr);
  }

  // Local edits.

  /** The lines of children `[from, to)` of `doc`. */
  private windowLines(doc: Node, from: number, to: number): Line[] {
    const lines: Line[] = [];
    for (let index = from; index < to; index++) lines.push(...this.shape.nodeLines(doc.child(index)));
    return lines;
  }

  /** The number of the Text's lines before child `child` of `doc`. */
  private linesBefore(doc: Node, child: number): number {
    let count = 0;
    for (let index = 0; index < child; index++) count += this.shape.nodeLines(doc.child(index)).length;
    return count;
  }

  /** The Text element where children `[from, …)` of `doc` start: their first line's. */
  private windowStart(doc: Node, from: number, to: number): number | undefined {
    const layout = this.shape.layout(doc);
    for (let index = from; index < to; index++) if (layout.lined.includes(index)) return layout.elements[index];
    return undefined;
  }

  /**
   * Writes the change from `before` to `after`, which shows `before` plus local edits, as one batch.
   * `head`, the caret's position in `after`, places an edit within a run of equal elements. Returns
   * the nodes that show the written part of the Text, with their range in `after`, where they differ
   * from `after`: an embed that showed as U+FFFC on a code line shows as its node once the line is
   * not code.
   */
  write(before: Node, after: Node, head?: number): { from: number; to: number; nodes: Node[] } | undefined {
    return this.writeChange(before, after, head, false);
  }

  private plainParagraph(doc: Node): boolean {
    const paragraph = doc.firstChild;
    if (doc.childCount !== 1 || paragraph?.type.name !== this.shape.mapping.paragraph || paragraph.childCount !== 1) return false;
    const child = paragraph.firstChild!;
    return child.text !== undefined && child.marks.length === 0 && !nonPlainText.test(child.text);
  }

  private writeChange(before: Node, after: Node, head: number | undefined, allowPlainInsertion: boolean): ReturnType<TextBinding["write"]> {
    const { tables } = this;
    let shown: ReturnType<TextBinding["writeText"]>;
    this.writing = true;
    try {
      this.doc.transact(() => {
        tables?.write(before, after, head);
        shown = this.writeText(before, after, head, allowPlainInsertion);
      });
    } finally { this.writing = false; }
    return shown?.();
  }

  /**
   * Writes the change to the Text itself, which holds a table as one embed, in the current transaction.
   * Returns how to find what `write` does, for after it, where the written part holds an embed.
   */
  private writeText(before: Node, after: Node, head: number | undefined, allowPlainInsertion: boolean): (() => ReturnType<TextBinding["write"]>) | undefined {
    const window = changedWindow(before, after);
    if (window === undefined) return undefined;
    let oldLines = this.windowLines(before, window.from, window.toA);
    let newLines = this.windowLines(after, window.from, window.toB);
    let offset = this.windowStart(before, window.from, window.toA);
    let from = window.from, to = window.toB;
    if (offset === undefined || oldLines.length === 0 || newLines.length === 0) {
      // A window that has no lines on one side: write the whole document.
      oldLines = this.shape.lines(before);
      newLines = this.shape.lines(after);
      offset = 0;
      from = 0; to = after.childCount;
    }
    const caret = head === undefined ? undefined : this.shape.elementAt(after, head);
    // A change that only reorders whole paragraphs is a move, so that typing in them can follow.
    const move = lineMove(oldLines, newLines, caret === undefined ? undefined : lineAt(newLines, offset, caret));
    const plain = move === undefined && allowPlainInsertion && this.plainParagraph(before) && this.plainParagraph(after) &&
      before.firstChild!.sameMarkup(after.firstChild!);
    let base = oldLines;
    if (move !== undefined) {
      const first = this.linesBefore(before, from);
      this.text.moveBlocks(first + move.index, move.count, first + move.to);
      // What else changed, such as the attributes of a paragraph dropped into a list.
      base = movedLines(oldLines, move);
    }
    // Only a Text with embeds can show otherwise than the editor's own lines.
    if (!this.writer.writeLines(offset, base, newLines, caret, plain)) return undefined;
    return () => {
      const nodes = this.shape.nodes(textLines(this.text, offset, textLength(newLines))), layout = this.shape.layout(after);
      const fromPos = layout.positions[from] ?? 0, toPos = to < after.childCount ? layout.positions[to]! : after.content.size;
      return holds(after.slice(fromPos, toPos).content, nodes) ? undefined : { from: fromPos, to: toPos, nodes };
    };
  }

  /** The standard shape of what changed from `before` to `after`, or undefined when already standard. */
  standardize(before: Node, after: Node, tr: Transaction): Transaction | undefined {
    const window = changedWindow(before, after);
    if (window === undefined) return undefined;
    const lines = this.windowLines(after, window.from, window.toB);
    const whole = window.from === 0 && window.toB === after.childCount;
    const nodes = lines.length === 0 ? (whole ? children(this.shape.doc([]).content) : undefined) : this.shape.nodes(lines);
    // A window without lines inside a larger document: the neighbors' lines decide; rebuild it all.
    const standard = nodes ?? children(this.shape.doc(this.shape.lines(after)).content);
    const fromPos = nodes === undefined ? 0 : this.shape.layout(after).positions[window.from] ?? 0;
    const toPos = nodes === undefined ? after.content.size
      : window.toB < after.childCount ? this.shape.layout(after).positions[window.toB]! : after.content.size;
    if (holds(after.slice(fromPos, toPos).content, standard)) return undefined;
    // The lines stay the same, so the selection keeps its elements, and its place in a table, which is kept whole.
    const { tables } = this, corners = tables?.corners(tr.selection);
    const placed = (position: number): ((doc: Node) => number) => {
      const table = tables?.around(after, position);
      if (table !== undefined) return (doc) => tables!.find(doc, table.node) + position - table.pos;
      const element = this.shape.elementAt(after, position);
      return (doc) => this.shape.positionAt(doc, element);
    };
    if (corners !== undefined) {
      const anchor = placed(corners.anchor), head = placed(corners.head);
      tr.replaceWith(fromPos, toPos, standard);
      selectCells(tr, anchor(tr.doc), head(tr.doc));
    } else {
      const head = placed(tr.selection.head), anchor = placed(tr.selection.anchor);
      tr.replaceWith(fromPos, toPos, standard);
      tr.setSelection(TextSelection.between(tr.doc.resolve(anchor(tr.doc)), tr.doc.resolve(head(tr.doc))));
    }
    return tr.setMeta(syncKey, "standard").setMeta("addToHistory", false);
  }

  /** After a local transaction: writes it to the Text. */
  updated(view: EditorView, previous: EditorState): void {
    if (this.composing || this.failed) return;
    const state = view.state;
    if (syncKey.getState(state)?.fromText === true) return;
    if (previous.doc !== state.doc) {
      let shown: ReturnType<TextBinding["write"]>;
      try { shown = this.writeChange(previous.doc, state.doc, state.selection.head, true); } catch (error) { this.fail(error); }
      const tr = shown === undefined ? state.tr : state.tr.replaceWith(shown.from, shown.to, shown.nodes);
      this.tables?.show(tr);
      if (tr.docChanged) {
        // The lines stay the same, so the selection keeps its elements.
        this.selection = this.cursorsOf(state);
        this.dispatchFromText(view, tr);
        return;
      }
    }
    if (previous.doc !== state.doc || !previous.selection.eq(state.selection)) this.selection = this.cursorsOf(state);
  }

  // Changes from elsewhere.

  /** Shows a change with `show`, or once the composition that is open ends. */
  private received(show: () => void): void {
    if (this.writing || this.view === undefined || this.failed) return;
    if (this.composition !== undefined) { this.composition.incoming = true; return; }
    try { show(); } catch (error) { this.fail(error); }
  }

  /** A single insertion strictly inside a plain top-level paragraph needs no paragraph reads. */
  private plainInsertion(state: EditorState, event: TextChangeEvent): Transaction | undefined {
    if (event.changes.length !== 1 || event.formats !== undefined || event.blocks !== undefined || event.embeds !== undefined) return undefined;
    const change = event.changes[0]!;
    if (change.deleteCount !== 0 || change.insert.length === 0 || event.afterLength - event.beforeLength !== change.insert.length) return undefined;
    if (change.insert.some((element) => nonPlainText.test(element))) return undefined;

    const position = this.shape.positionAt(state.doc, change.index);
    const at = state.doc.resolve(position);
    if (at.depth !== 1 || at.parent.type.name !== this.shape.mapping.paragraph ||
      at.parentOffset === 0 || at.parentOffset === at.parent.content.size || at.parent.childCount !== 1) return undefined;
    const child = at.parent.firstChild!;
    if (child.text === undefined || child.marks.length !== 0 || nonPlainText.test(child.text)) return undefined;

    // Explicitly insert unmarked text even if the peer has stored marks for their next edit.
    return state.tr.replaceWith(position, position, state.schema.text(change.insert.join("")));
  }

  /** Applies the event directly when possible, or rebuilds the touched top-level nodes and neighbors. */
  private apply(view: EditorView, event: TextChangeEvent): void {
    const doc = view.state.doc;
    // Adjacent surrogate halves can be two Text elements but one code point in the editor.
    if (this.shape.layout(doc).length !== event.beforeLength) {
      this.show(view, this.shape.doc(textLines(this.text)));
      return;
    }
    const insertion = this.plainInsertion(view.state, event);
    if (insertion !== undefined) {
      this.dispatchFromText(view, insertion);
      return;
    }
    const delta = event.afterLength - event.beforeLength;
    let start = Infinity, endPre = -Infinity, endPost = -Infinity;
    for (const { index, deleteCount } of event.changes) {
      start = Math.min(start, index);
      endPre = Math.max(endPre, index + deleteCount);
    }
    if (endPre > -Infinity) endPost = endPre + delta;
    for (const { index, count } of event.formats ?? []) { start = Math.min(start, index); endPost = Math.max(endPost, index + count); }
    for (const { index } of event.blocks ?? []) { start = Math.min(start, index); endPost = Math.max(endPost, index); }
    for (const { index } of event.embeds ?? []) { start = Math.min(start, index); endPost = Math.max(endPost, index + 1); }
    if (start === Infinity) return;
    endPre = Math.max(endPre, endPost - delta);
    const first = this.shape.childAtElement(doc, start), last = this.shape.childAtElement(doc, Math.max(start, endPre));
    const from = Math.max(0, first - 1), to = Math.min(doc.childCount, last + 2);
    const offset = this.windowStart(doc, from, to);
    const before = this.windowLines(doc, from, to);
    if (offset === undefined || before.length === 0) { this.show(view, this.shape.doc(textLines(this.text))); return; }
    const lines = textLines(this.text, offset, textLength(before) + delta);
    const layout = this.shape.layout(doc);
    const fromPos = layout.positions[from]!, toPos = to < doc.childCount ? layout.positions[to]! : doc.content.size;
    const tr = view.state.tr.replaceWith(fromPos, toPos, this.shape.nodes(lines.length === 0 ? [{ runs: [], attributes: {} }] : lines));
    this.dispatchFromText(view, tr);
  }

  // Input method compositions.

  /** Starts keeping edits in the editor: candidates are not written until the composition ends. */
  startComposition(state: EditorState): void {
    if (this.composition !== undefined || this.failed) return;
    const doc = state.doc, { tables } = this;
    const inside = tables?.cellAt(doc, state.selection.from);
    if (tables !== undefined && inside !== undefined && tables.cellAt(doc, state.selection.to)?.key === inside.key) {
      const { key, cell, start } = inside, element = (position: number) => tables.shape.elementAt(cell, position - start);
      const first = element(state.selection.from), range = tables.paragraphs(key, first, element(state.selection.to)), at = tables.textIndex(key, first);
      this.composition = { cell: { key, offset: at === undefined ? undefined : at - first }, base: doc, from: range?.from ?? 0, gaps: range === undefined ? [] : gapsOf(tables.text, range.from, range.to),
        selection: this.selection, incoming: false, cancelled: false };
      return;
    }
    const layout = this.shape.layout(doc);
    const head = this.shape.elementAt(doc, state.selection.from), tail = this.shape.elementAt(doc, state.selection.to);
    // The composition's paragraphs: from the start of the selection's first line to the end of its last.
    const lineBounds = (element: number): [number, number] => {
      const child = this.shape.childAtElement(doc, element);
      const info = this.shape.nodeInfo(doc.child(child));
      let start = layout.elements[child]!;
      for (const length of info.lengths) {
        if (element <= start + length) return [start, start + length];
        start += length + 1;
      }
      return [start, start];
    };
    const from = lineBounds(head)[0], to = lineBounds(tail)[1];
    this.composition = { cell: undefined, base: doc, from, gaps: gapsOf(this.text, from, to), selection: this.selection, incoming: false, cancelled: false };
  }

  /** Marks the composition cancelled, as an Escape that ends it does. */
  cancelComposition(): void { if (this.composition !== undefined) this.composition.cancelled = true; }
  /** Undoes a cancellation, as a key that keeps composing does. */
  resumeComposition(): void { if (this.composition !== undefined) this.composition.cancelled = false; }

  /** Ends the composition once ProseMirror has read its final text. */
  scheduleFinish(view: EditorView): void {
    this.ending ??= setTimeout(() => { this.ending = undefined; if (!view.composing) this.finishComposition(view); }, 0);
  }

  /**
   * Writes the composition's text as one batch, unless it was cancelled, and shows the changes from
   * elsewhere that waited. A composition that cannot be written goes to `onUnsentComposition`.
   */
  finishComposition(view: EditorView): void {
    clearTimeout(this.ending);
    this.ending = undefined;
    const started = this.composition;
    if (started === undefined || this.failed) return;
    this.composition = undefined;
    if (started.cell !== undefined && started.incoming) { this.finishInCell(view, started, started.cell); return; }
    try {
      const draft = view.state.doc;
      const window = changedWindow(started.base, draft);
      const before = window === undefined ? [] : this.windowLines(started.base, window.from, window.toA);
      const after = window === undefined ? [] : this.windowLines(draft, window.from, window.toB);
      const offset = window === undefined ? 0 : this.windowStart(started.base, window.from, window.toA) ?? 0;
      let unsent = !draft.eq(started.base) && !started.cancelled;
      let rebased: number | undefined;
      // The caret ends the composed text, which places it within a run of equal elements.
      const head = view.state.selection.head;
      const change = splice(codePoints(before, this.shape), codePoints(after, this.shape), this.shape.elementAt(draft, head) - offset);
      if (unsent && this.canWrite()) {
        this.options.history?.stopCapturing();
        this.writing = true;
        try {
          if (!started.incoming) {
            // Nothing changed elsewhere: the usual comparison is exact.
            this.write(started.base, draft, head);
            unsent = false;
          } else if (this.tables === undefined || sameTables(started.base, draft)) {
            this.doc.transact(() => { rebased = this.writer.rebase(started, offset, before, after, change); });
            unsent = rebased === undefined;
          }
        } finally { this.writing = false; }
        this.options.history?.stopCapturing();
      }
      if (started.cancelled || unsent) this.selection = started.selection;
      else if (!started.incoming) this.selection = this.cursorsOf(view.state);
      else {
        // The caret in the draft: in the inserted text, or in the base lines around it.
        const element = this.shape.elementAt(draft, head), index = offset + change.index;
        const shift = change.insert.length - change.count;
        if (rebased !== undefined && element >= index && element <= index + change.insert.length) {
          const caret = this.text.cursorAt(rebased + element - index);
          this.selection = { from: caret, to: caret };
        } else {
          const gap = started.gaps[(element < index ? element : element - shift) - started.from];
          this.selection = gap === undefined ? started.selection : { from: gap.left, to: gap.left };
        }
      }
      // Shown even when unchanged, so the selection and other writers' carets are placed again.
      this.show(view, this.shape.doc(textLines(this.text)));
      if (unsent) this.reportUnsent(change.insert);
    } catch (error) { this.fail(error); }
  }

  private reportUnsent(inserted: readonly string[]): void {
    this.options.onUnsentComposition?.(inserted.map((token) => (isEmbed(token) ? EMBED_CHARACTER : token)).join("") || "(a deletion)");
  }

  /** As `finishComposition`, for text composed in a table cell while something changed elsewhere. */
  private finishInCell(view: EditorView, started: NonNullable<TextBinding["composition"]>, { key, offset }: { key: string; offset: number | undefined }): void {
    const tables = this.tables!;
    try {
      const draft = view.state.doc, base = tables.cell(started.base, key)!, now = tables.cell(draft, key);
      const before = tables.shape.lines(base.node), after = now === undefined ? before : tables.shape.lines(now.node);
      const head = tables.cellAt(draft, view.state.selection.head);
      const caret = head?.key === key ? tables.shape.elementAt(head.cell, view.state.selection.head - head.start) : undefined;
      const change = splice(codePoints(before, tables.shape), codePoints(after, tables.shape), caret);
      let unsent = !draft.eq(started.base) && !started.cancelled, written: number | undefined;
      if (unsent && this.canWrite() && tables.has(key) && tables.onlyChange(started.base, draft) === key) {
        this.options.history?.stopCapturing();
        this.writing = true;
        try {
          this.doc.transact(() => {
            // An empty cell has no place in the Text: its first paragraph is one of its own, whatever others typed in it since.
            if (offset === undefined) { tables.start(key, after); written = 1; } else written = tables.writer.rebase(started, offset, before, after, change);
          });
        } finally { this.writing = false; }
        unsent = written === undefined;
        this.options.history?.stopCapturing();
      }
      this.selection = started.selection;
      if (written !== undefined) {
        const place = tables.text.cursorAt(written + Math.max(0, Math.min((caret ?? change.index) - change.index, change.insert.length)));
        this.selection = { from: place, to: place, cell: key };
      }
      this.show(view, this.shape.doc(textLines(this.text)));
      if (unsent) this.reportUnsent(change.insert);
    } catch (error) { this.fail(error); }
  }
}

/** Cursors to every element gap of a range. */
function gapsOf(text: SyncedText, from: number, to: number): Gap[] {
  return Array.from({ length: to - from + 1 }, (_, at) => ({ left: text.cursorAt(from + at), right: text.cursorAt(from + at, "right") }));
}

/** Selects the cells between two positions, each right before a cell, with the selection prosemirror-tables registers. */
function selectCells(tr: Transaction, anchor: number, head: number): void {
  tr.setSelection(Selection.fromJSON(tr.doc, { type: "cell", anchor, head }));
}

/** Throws unless the document has the collections of `tables`, and the Text at `path` can hold them. */
function checkTables(doc: object, path: string, tables: AnyTables): void {
  for (const name of ["tables", "tableCells"] as const) {
    if (collectionSchema(doc, name) !== tables.collections[name]) {
      throw new TypeError(`The document lacks the collection ${name}: spread the collections of the tables into defineDocument()`);
    }
  }
  const schema = collectionSchema(doc, path);
  if (schema?.kind !== "text" || schema.embeds === undefined || !Object.hasOwn(schema.embeds, TABLE)) {
    throw new TypeError(`The Text ${path} cannot hold tables: declare it with embeds: { ${TABLE}: {} }`);
  }
}

/**
 * A ProseMirror plugin that keeps the editor and the Text at `path` in step. Local transactions are
 * compared with the Text only where they changed the document, and written as one batch; changes
 * from elsewhere rebuild only the top-level nodes they touched. The editor always shows the Text's
 * standard shape. An input method composition is written once confirmed, and not at all when
 * Escape cancels it.
 */
export function textSync<S extends SchemaShape>(
  doc: ClientDocument<S>, path: TextPath<S>, options: TextSyncOptions = {},
): Plugin<SyncState> {
  const synced: SyncedDocument = doc;
  if (!Object.hasOwn(synced.state, path)) throw new TypeError(`Unknown collection path: ${path}`);
  const collection = synced.state[path];
  if (typeof collection !== "object" || collection === null || !("toDelta" in collection)) throw new TypeError(`Not a Text collection: ${path}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A Text, checked above; its mark and block keys come from the mapping.
  const text = collection as unknown as SyncedText;
  if (options.tables !== undefined) checkTables(doc, path, options.tables);
  let binding: TextBinding | undefined;
  const bindingFor = (schema: Schema) => (binding ??= new TextBinding(synced, text, schema, options));
  return new Plugin<SyncState>({
    key: syncKey,
    state: {
      init: (_config, state) => {
        // Nodes and selections are checked by class: the editor must load the same ProseMirror as this package.
        if (!(state.doc instanceof Node) || !(state.selection instanceof Selection)) {
          throw new TypeError("The editor loads another copy of prosemirror-model or prosemirror-state than @articollab/prosemirror: " +
            "install one version of each, such as the one your editor depends on");
        }
        return { binding: bindingFor(state.schema), fromText: false };
      },
      apply: (tr, value) => {
        const fromText = tr.getMeta(syncKey) === "text";
        return value.fromText === fromText ? value : { binding: value.binding, fromText };
      },
    },
    filterTransaction(tr, state) {
      const own = bindingFor(state.schema);
      // A composition that started before its compositionstart event reached this editor.
      if (!own.composing && tr.getMeta("composition") !== undefined) own.startComposition(state);
      if (!tr.docChanged || tr.getMeta(syncKey) !== undefined || own.composing) return true;
      // Refused edits leave the editor as it was. A table stores every cell apart, so cells cannot be merged.
      return own.canWrite() && (own.tables === undefined || !mergesCells(tr.doc));
    },
    appendTransaction(transactions, oldState, newState) {
      const own = bindingFor(newState.schema);
      if (own.composing || own.failed || oldState.doc === newState.doc) return null;
      if (transactions.some((tr) => tr.getMeta(syncKey) === "text")) return null;
      const { tr } = newState;
      own.tables?.complete(tr, oldState.doc, (position) => {
        let at = position;
        for (const each of transactions) {
          const { pos, deletedAfter } = each.mapping.mapResult(at);
          if (deletedAfter) return undefined;
          at = pos;
        }
        return at;
      });
      const completed = tr.docChanged ? tr.setMeta(syncKey, "standard").setMeta("addToHistory", false) : null;
      return own.standardize(oldState.doc, tr.doc, tr) ?? completed;
    },
    view(view) {
      const own = bindingFor(view.state.schema);
      own.attach(view);
      return {
        update(updated, previous) {
          if (own.composing && !updated.composing) own.scheduleFinish(updated);
          own.updated(updated, previous);
        },
        destroy() { own.detach(); },
      };
    },
    props: {
      handleDOMEvents: {
        compositionstart(view) {
          const own = bindingFor(view.state.schema);
          // The last composition is still waiting to be written: write it first.
          if (own.finishing) own.finishComposition(view);
          own.startComposition(view.state);
          return false;
        },
        compositionend(view) { bindingFor(view.state.schema).scheduleFinish(view); return false; },
        keydown(view, event) {
          const own = bindingFor(view.state.schema);
          if (!own.composing) return false;
          // A key after the composition, which ProseMirror may end without compositionend: write it first.
          if (!view.composing) own.finishComposition(view);
          // macOS Zhuyin can end an Escape cancellation with the phonetic text still in the editor.
          else if (event.key === "Escape") own.cancelComposition();
          else if (event.isComposing) own.resumeComposition();
          return false;
        },
      },
    },
  });
}

/**
 * The ProseMirror document showing a Text, in the mapping's standard shape. Its tables show with
 * `tables`: what `defineTables()` returned, and the document whose state holds them.
 */
export function textToDoc(
  text: { toDelta(): readonly { readonly insert: string | Attributes; readonly attributes?: Attributes }[]; blocks(): readonly { readonly attributes: Attributes }[] },
  schema: Schema, mapping: TextMapping = basicMapping, tables?: { readonly tables: AnyTables; readonly document: { readonly state: object } },
): Node {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A document's state holds its collections by path.
  const store = tables && new TableStore(tables.tables, tables.document.state as Readonly<Record<string, unknown>>, schema, mapping);
  return new TextShape(schema, mapping, store).doc(textLines(text));
}

/** The editor's selection as cursors, for sharing as presence; undefined without the `textSync` plugin. */
export function selectionCursors(state: EditorState): CursorSelection | undefined {
  const sync = syncKey.getState(state);
  if (sync === undefined || sync.binding.composing) return undefined;
  return sync.binding.selection ?? sync.binding.cursorsOf(state);
}

/** Another writer's selection in this editor's positions, or undefined while its text is unknown here. */
export function resolveSelection(state: EditorState, cursors: CursorSelection): { from: number; to: number } | undefined {
  const sync = syncKey.getState(state);
  if (sync === undefined || sync.binding.composing) return undefined;
  return sync.binding.resolve(cursors, state.doc);
}

/** The binding of an editor with the `textSync` plugin. Internal, for the remote selections plugin. */
export function bindingOf(state: EditorState): TextBinding | undefined {
  return syncKey.getState(state)?.binding;
}

/** Whether an input method composition is open in the editor; commands and keys should wait for it. */
export function isComposing(view: EditorView): boolean {
  return view.composing || bindingOf(view.state)?.composing === true;
}

/** Whether `tr` shows a change from the Text, which positions from cursors already match. */
export function isFromText(tr: Transaction): boolean {
  return tr.getMeta(syncKey) === "text";
}

/** A command that undoes this writer's latest change; false when there is nothing to undo or undo is not possible now. */
export function undo(history: UndoManager): Command {
  return (state, dispatch, view) => {
    if (!history.canUndo || bindingOf(state)?.composing === true || view?.composing === true) return false;
    if (dispatch === undefined) return true;
    try { return history.undo(); } catch { return false; }
  };
}

/** A command that redoes the latest undone change. */
export function redo(history: UndoManager): Command {
  return (state, dispatch, view) => {
    if (!history.canRedo || bindingOf(state)?.composing === true || view?.composing === true) return false;
    if (dispatch === undefined) return true;
    try { return history.redo(); } catch { return false; }
  };
}
