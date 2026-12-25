import {
  Annotation, ChangeSet, EditorState, Facet, MapMode, StateEffect, StateField, Transaction,
  type ChangeSpec, type Extension, type Range, type StateEffectType,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type Command, type ViewUpdate } from "@codemirror/view";

import type { ClientDocument, Cursor, CursorRange, JsonValue, SchemaShape, TextChangeEvent, TextSchema, UndoManager } from "@articollab/core";
import { createMirror, editorEdits, editorOffset, elementIndexAt, textEdits, type ElementEdit, type TextMirror } from "./mirror.ts";

/** A selection as two cursors; `from === to` is a caret. */
export interface CursorSelection {
  readonly from: Cursor;
  readonly to: Cursor;
}

/** Marks or paragraph attributes, by key. */
export type Attributes = Readonly<Record<string, JsonValue>>;
/** An embed as the Text reads it: its kind as the only key, with its value. */
export type Embed = Readonly<Record<string, JsonValue>>;

/** Formatted text from `from` to `to`, in UTF-16 offsets. */
export interface MarkRange {
  readonly from: number;
  readonly to: number;
  readonly attributes: Attributes;
}
/** The paragraph attributes of the line that starts at `from`. */
export interface LineAttributes {
  readonly from: number;
  readonly attributes: Attributes;
}
/** An embed shown as the U+FFFC at `from`. */
export interface EmbedAt {
  readonly from: number;
  readonly embed: Embed;
}
/** The Text's formatting in the editor's offsets: only runs with marks, lines with attributes, and embeds. */
export interface TextFormatting {
  readonly marks: readonly MarkRange[];
  readonly lines: readonly LineAttributes[];
  readonly embeds: readonly EmbedAt[];
}

/** Decorations for the Text's formatting; return null to draw nothing. */
export interface TextDecorations {
  readonly mark?: (attributes: Attributes) => Decoration | null;
  readonly line?: (attributes: Attributes) => Decoration | null;
  readonly embed?: (embed: Embed) => Decoration | null;
}

export interface TextSyncOptions {
  /** Ends an undo step around a confirmed input method composition, so it is a step of its own. */
  readonly history?: UndoManager;
  /** Whether local edits may be written now; an edit is refused while it returns false. */
  readonly canEdit?: () => boolean;
  /** Called with an error that stopped the binding; local edits are refused from then on. */
  readonly onError?: (error: unknown) => void;
  /** Called with the text of a composition that could not be written, for the user to copy. */
  readonly onUnsentComposition?: (text: string) => void;
  /** How to draw marks, paragraph attributes and embeds. Without it the formatting is only kept in state. */
  readonly decorate?: TextDecorations;
}

/** Paths of a schema whose collection is a Text. */
export type TextPath<S extends SchemaShape> = { [K in keyof S & string]: S[K] extends TextSchema ? K : never }[keyof S & string];

/** The part of a Text the binding reads and writes. */
interface SyncedText extends Iterable<string> {
  readonly length: number;
  insert(index: number, value: string): void;
  delete(index: number, count?: number): void;
  moveBlocks(index: number, count: number, to: number): void;
  format(index: number, count: number, key: string, value: JsonValue | null): void;
  insertEmbed(index: number, key: string, value: JsonValue): void;
  formatBlocks(index: number, count: number, key: string, value: JsonValue | null): void;
  toString(): string;
  toDelta(index?: number, count?: number): readonly { readonly insert: string | Embed; readonly attributes?: Attributes }[];
  blocks(index?: number, count?: number): readonly { readonly index: number; readonly attributes: Attributes }[];
  cursorAt(index: number, bind?: "left" | "right"): Cursor;
  cursorIndex(cursor: Cursor): number | undefined;
  embedAt(index: number): Embed | undefined;
  observe(listener: (event: TextChangeEvent) => void): () => void;
}

/** The document a binding writes through: its Text, transactions and replay state. */
interface SyncedDocument {
  readonly state: Readonly<Record<string, unknown>>;
  transact(callback: () => void): void;
  readonly replayConflict: unknown;
  readonly readOnly?: boolean;
}

/** A change the editor shows because the Text changed: already in the Text, so never written back. */
const fromText = Annotation.define<boolean>();
/** A transaction on a composition's shadow state, which is no local edit either. */
const internal = Annotation.define<boolean>();

/** A selection in UTF-16 offsets, as the editor draws it. */
interface RemoteRange {
  readonly label: string;
  readonly from: number;
  readonly to: number;
}

const setMarks = StateEffect.define<readonly MarkRange[]>();
const setLines = StateEffect.define<readonly LineAttributes[]>();
const setEmbeds = StateEffect.define<readonly EmbedAt[]>();
const restoreFormatting = StateEffect.define<TextFormatting>();
/** Replaces the remote selections the editor draws. */
const setRemoteRanges: StateEffectType<readonly RemoteRange[]> = StateEffect.define<readonly RemoteRange[]>();

/** A highlight in UTF-16 offsets, as the editor draws it. */
interface HighlightRange {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly className: string | undefined;
}

/** Replaces the highlights the editor draws. */
const setHighlightRanges: StateEffectType<readonly HighlightRange[]> = StateEffect.define<readonly HighlightRange[]>();

/** Replaces the marks of each run; a run with no attributes clears it. */
function applyMarks(ranges: readonly MarkRange[], runs: readonly MarkRange[]): MarkRange[] {
  let result = [...ranges];
  for (const run of runs) {
    const next: MarkRange[] = [];
    for (const range of result) {
      if (range.to <= run.from || range.from >= run.to) { next.push(range); continue; }
      if (range.from < run.from) next.push({ ...range, to: run.from });
      if (range.to > run.to) next.push({ ...range, from: run.to });
    }
    if (Object.keys(run.attributes).length !== 0 && run.from < run.to) next.push(run);
    result = next.toSorted((left, right) => left.from - right.from);
  }
  return joinMarks(result);
}

/** Joins touching runs with the same marks; the Text sorts attribute keys, so JSON compares them. */
function joinMarks(ranges: readonly MarkRange[]): MarkRange[] {
  return ranges.reduce((joined: MarkRange[], range) => {
    const last = joined.at(-1);
    if (last !== undefined && last.to === range.from && JSON.stringify(last.attributes) === JSON.stringify(range.attributes)) {
      joined[joined.length - 1] = { ...last, to: range.to };
    } else joined.push(range);
    return joined;
  }, []);
}

const NO_FORMATTING: TextFormatting = { marks: [], lines: [], embeds: [] };

/**
 * The Text's formatting, kept in the editor's offsets. Text inserted at a run's edge is outside it
 * until the Text's change event says otherwise, which the binding applies right after the edit.
 */
const formatting = StateField.define<TextFormatting>({
  create: (state) => state.facet(bindings)[0]?.initialFormatting() ?? NO_FORMATTING,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(restoreFormatting)) return effect.value;
    let { marks, lines, embeds } = value;
    if (tr.docChanged) {
      // Deleting the text between two runs with the same marks makes them one.
      marks = joinMarks(marks.flatMap((range) => {
        const from = tr.changes.mapPos(range.from, 1), to = tr.changes.mapPos(range.to, -1);
        return from < to ? [{ ...range, from, to }] : [];
      }));
      const kept = new Map<number, Attributes>();
      for (const line of lines) {
        // A line whose "\n" was deleted, even if replaced, loses its entry: the Text says what a new one has.
        const from = line.from === 0 ? 0 : tr.changes.mapPos(line.from, -1, MapMode.TrackBefore);
        if (from !== null && tr.state.doc.lineAt(from).from === from) kept.set(from, line.attributes);
      }
      lines = [...kept].map(([from, attributes]) => ({ from, attributes }));
      // An embed whose U+FFFC was deleted, even if replaced, is gone.
      embeds = embeds.flatMap((entry) => {
        const from = tr.changes.mapPos(entry.from, 1, MapMode.TrackAfter);
        return from === null ? [] : [{ ...entry, from }];
      });
    }
    for (const effect of tr.effects) {
      if (effect.is(setMarks)) marks = applyMarks(marks, effect.value);
      else if (effect.is(setLines)) {
        const next = new Map(lines.map((line) => [line.from, line.attributes]));
        for (const { from, attributes } of effect.value) {
          if (Object.keys(attributes).length === 0) next.delete(from);
          else next.set(from, attributes);
        }
        lines = [...next].map(([from, attributes]) => ({ from, attributes }));
      } else if (effect.is(setEmbeds)) {
        const next = new Map(embeds.map((entry) => [entry.from, entry.embed]));
        for (const { from, embed } of effect.value) next.set(from, embed);
        embeds = [...next].map(([from, embed]) => ({ from, embed }));
      }
    }
    if (marks === value.marks && lines === value.lines && embeds === value.embeds) return value;
    return {
      marks, lines: lines.toSorted((left, right) => left.from - right.from),
      embeds: embeds.toSorted((left, right) => left.from - right.from),
    };
  },
});

/**
 * Other writers' selections, resolved from their cursors when they are set and after the document
 * changes. In between, a range start stays after text inserted at it, and an end or a caret before.
 */
export const remoteRanges = StateField.define<readonly RemoteRange[]>({
  create: () => [],
  update(ranges, tr) {
    for (const effect of tr.effects) if (effect.is(setRemoteRanges)) return effect.value;
    if (!tr.docChanged || ranges.length === 0) return ranges;
    return ranges.map((range) => {
      const to = tr.changes.mapPos(range.to, -1);
      const from = range.from === range.to ? to : Math.min(tr.changes.mapPos(range.from, 1), to);
      return { label: range.label, from, to };
    });
  },
});

/**
 * Highlights, resolved from their cursors when they are set and after the document changes. In
 * between, text inserted at either edge stays outside, as it does in the Text.
 */
export const highlightRanges = StateField.define<readonly HighlightRange[]>({
  create: () => [],
  update(ranges, tr) {
    for (const effect of tr.effects) if (effect.is(setHighlightRanges)) return effect.value;
    if (!tr.docChanged || ranges.length === 0) return ranges;
    return ranges.map((range) => {
      const to = tr.changes.mapPos(range.to, -1);
      return { ...range, from: Math.min(tr.changes.mapPos(range.from, 1), to), to };
    });
  },
});

/** A range of the Text to mark in the editor, such as the text a comment thread is about. */
export interface Highlight {
  /** Names the highlight: `highlightsAt` returns it, and its element has it as `data-highlight-id`. */
  readonly id: string;
  /** Where it is, from `text.rangeAt()`. */
  readonly range: CursorRange;
  /** A class added to this highlight's element, after the extension's own. */
  readonly class?: string;
}

/** Whether a highlight could be placed: false while its text has not reached this writer. */
export interface HighlightStatus {
  readonly id: string;
  readonly resolved: boolean;
}

/** A selection whose cursors resolved here or not, by label. */
export interface RemoteSelectionStatus {
  readonly label: string;
  readonly resolved: boolean;
}

/** Another writer's selection, with the label its caret shows. */
export interface RemoteSelection {
  readonly label: string;
  readonly selection: CursorSelection;
}

interface Composition {
  readonly base: EditorState;
  shared: EditorState;
  draft: ChangeSet;
  incoming: ChangeSet;
}

/** Text dropped elsewhere in the same editor: its elements before the drop, where they go after it, and their formatting. */
interface Drop {
  readonly start: number;
  readonly count: number;
  readonly to: number;
  readonly runs: readonly { readonly insert: string | Embed; readonly attributes?: Attributes }[];
  /** The attributes of the paragraph each dropped "\n" starts, by its offset in the dropped text. */
  readonly lines: readonly { readonly offset: number; readonly attributes: Attributes }[];
}

/** Lines a transaction moved: `count` lines at `index` go before line `to` of the old document, counted from 0. */
interface LineMove { readonly index: number; readonly count: number; readonly to: number }

/** How many unchanged lines past each edge of a change a move is looked for in. */
const MOVE_REACH = 8;

/**
 * The lines a transaction only reordered, as one move, or undefined. The lines its changes touch,
 * with repeated ones around them, must be a rotation of the old ones, which lines whose text repeats
 * can be with the text unchanged. Of the two parts that swapped
 * places, the moved one holds the selection; without a selection in them, it is the shorter one.
 */
function lineMove(tr: Transaction): LineMove | undefined {
  const before = tr.startState.doc, after = tr.newDoc;
  if (before.length !== after.length || before.lines < 2) return undefined;
  let fromA = Infinity, toA = -1, toB = -1;
  // Whether each change replaced text in place, with as much text as it took: a rewrite, not a move.
  let inPlace = true;
  tr.changes.iterChangedRanges((from, to, fromB, end) => {
    fromA = Math.min(fromA, from); toA = to; toB = end;
    if (from !== fromB || to - from !== end - fromB) inPlace = false;
  });
  if (toA < 0) return undefined;
  const changed = before.lineAt(fromA).number;
  const lastA = before.lineAt(toA).number, lastB = after.lineAt(toB).number;
  if (lastA !== lastB || lastA - changed < 1) return undefined;
  // The changed lines, and unchanged ones around them, which can belong to the move when their text repeats.
  const first = Math.max(1, changed - MOVE_REACH), last = Math.min(before.lines, lastA + MOVE_REACH);
  const old: string[] = [], now: string[] = [];
  for (let number = first; number <= last; number++) { old.push(before.line(number).text); now.push(after.line(number).text); }
  let start = 0, end = old.length;
  while (start < end && old[start] === now[start]) start++;
  while (end > start && old[end - 1] === now[end - 1]) end--;
  // Lines whose text repeats change places and leave the text as it was: the changed lines are the
  // ones to look in, without the line an insertion only starts. Text rewritten in place moved only
  // when the editor says so, as its move-line commands do.
  if (end === start) {
    if (inPlace && !tr.isUserEvent("move")) return undefined;
    start = changed - first;
    end = (toA === before.line(lastA).from ? lastA - 1 : lastA) - first + 1;
  }
  // One changed line is no reordering.
  if (end - start < 2) return undefined;
  const base = first - 1;
  const range = tr.selection?.main;
  // A selection over a dropped "line\n" ends on the next line, and one over "\nline" starts on the line before.
  const selected = range === undefined ? undefined : after.lineAt(range.empty ? range.from : Math.min(range.to, range.from + 1)).number - first;
  /** The move that turns the old lines from `from` to `to` into the new ones, if they are a rotation. */
  const rotation = (from: number, to: number): LineMove | undefined => {
    const count = to - from;
    for (let shift = 1; shift < count; shift++) {
      let rotated = true;
      for (let index = 0; index < count && rotated; index++) rotated = now[from + index] === old[from + (index + shift) % count];
      if (!rotated) continue;
      const up = { index: base + from + shift, count: count - shift, to: base + from };
      const down = { index: base + from, count: shift, to: base + to };
      if (selected !== undefined && selected >= from && selected < to) return selected < from + count - shift ? up : down;
      const size = (head: number, tail: number) => old.slice(head, tail).reduce((sum, line) => sum + line.length + 1, 0);
      return size(from + shift, to) <= size(from, from + shift) ? up : down;
    }
    return undefined;
  };
  // Unchanged lines at the edges can belong to the move all the same, when their text repeats. The
  // smallest rotation is the move, unless a larger one holds the selection: of two equal lines, the
  // one the selection is in moved.
  let smallest: LineMove | undefined;
  for (let from = start; from >= Math.max(0, start - MOVE_REACH); from--) {
    for (let to = end; to <= Math.min(old.length, end + MOVE_REACH); to++) {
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

/** Keeps one editor and one Text in step. */
export class TextBinding {
  private mirror: TextMirror;
  private view: EditorView | undefined;
  private unsubscribe: (() => void) | undefined;
  private local = false;
  private localMarks: MarkRange[] = [];
  private localLines: LineAttributes[] = [];
  private localEmbeds: EmbedAt[] = [];
  private flushScheduled = false;
  private remoteScheduled = false;
  private composition: Composition | undefined;
  private failure: { readonly error: unknown } | undefined;
  /** The editor did not start from the Text's content and waits to be replaced with it. */
  private resetting = false;
  /** Selections from `setRemoteSelections`, resolved again after each change. */
  remote: readonly RemoteSelection[] = [];
  /** Highlights from `setHighlights`, resolved again after each change. */
  highlights: readonly Highlight[] = [];

  private readonly doc: SyncedDocument;
  private readonly text: SyncedText;
  private readonly options: TextSyncOptions;

  constructor(doc: SyncedDocument, text: SyncedText, options: TextSyncOptions) {
    this.doc = doc;
    this.text = text;
    this.options = options;
    this.mirror = createMirror(text);
  }

  get composing(): boolean { return this.composition !== undefined; }
  get failed(): boolean { return this.failure !== undefined; }

  /** Whether a local edit may be written now. */
  canWrite(): boolean {
    return this.view !== undefined && this.failure === undefined && !this.resetting && this.takesEdits();
  }

  /** Whether the document takes this writer's edits now, and the app lets them through. */
  private takesEdits(): boolean {
    return this.doc.replayConflict === null && this.doc.readOnly !== true && (this.options.canEdit?.() ?? true);
  }

  /** The Text's formatting in UTF-16 offsets, for a new editor state. */
  initialFormatting(): TextFormatting {
    const mirror = createMirror(this.text);
    const marks: MarkRange[] = [];
    const embeds: EmbedAt[] = [];
    let index = 0;
    for (const { insert, attributes } of this.text.toDelta()) {
      // oxlint-disable-next-line typescript/no-misused-spread -- The Text counts code points, as the spread does.
      const count = typeof insert === "string" ? [...insert].length : 1;
      const from = editorOffset(mirror, index), to = editorOffset(mirror, index + count);
      if (attributes !== undefined && Object.keys(attributes).length !== 0) marks.push({ from, to, attributes });
      if (typeof insert !== "string") embeds.push({ from, embed: insert });
      index += count;
    }
    const lines = this.text.blocks().filter(({ attributes }) => Object.keys(attributes).length !== 0)
      .map(({ index: start, attributes }) => ({ from: editorOffset(mirror, start), attributes }));
    return { marks: applyMarks([], marks), lines, embeds };
  }

  /** Starts following `view`; after `detach`, such as for `view.setState()`, it can attach again. */
  attach(view: EditorView): void {
    if (this.view !== undefined) throw new Error("This textSync extension is already in an editor: create one per editor");
    this.view = view;
    this.mirror = createMirror(this.text);
    this.unsubscribe = this.text.observe((event) => { this.received(event); });
    if (view.state.doc.toString() !== this.text.toString()) {
      // Shown as a change from the Text once the editor has finished starting.
      this.resetting = true;
      queueMicrotask(() => { this.reset(); });
    }
  }

  detach(view: EditorView): void {
    if (this.view !== view) return;
    this.view = undefined;
    this.composition = undefined;
    this.resetting = false;
    this.localMarks = [];
    this.localLines = [];
    this.localEmbeds = [];
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private stop(error: unknown): never {
    if (this.failure !== undefined) throw this.failure.error;
    this.failure = { error };
    this.composition = undefined;
    try { this.options.onError?.(error); }
    catch { /* Reporting a failure must not replace it. */ }
    throw error;
  }

  /** Runs `work`, stopping the binding if it throws; an error that already stopped it is not reported again. */
  private guard(work: () => void): void {
    try { work(); } catch (error) {
      if (this.failure === undefined) {
        try { this.stop(error); } catch { /* Reported through onError. */ }
      }
    }
  }

  private reset(): void {
    const view = this.view;
    if (view === undefined || !this.resetting) return;
    this.guard(() => {
      this.mirror = createMirror(this.text);
      const insert = this.text.toString();
      this.resetting = false;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert },
        effects: restoreFormatting.of(this.initialFormatting()),
        annotations: [fromText.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
      });
    });
  }

  private writeEdits(edits: readonly ElementEdit[]): void {
    if (edits.length === 0) return;
    this.local = true;
    try {
      this.doc.transact(() => {
        for (const edit of edits) {
          if (edit.deleteCount !== 0) this.text.delete(edit.index, edit.deleteCount);
          if (edit.insert !== "") this.text.insert(edit.index, edit.insert);
        }
      });
    } finally { this.local = false; }
  }

  /**
   * Text that a drop moved within this editor, which the editor writes as a deletion and the same
   * text inserted elsewhere: undefined for any other change, or when the dropped text changed on the
   * way, such as by an input filter, or a change splits a surrogate pair.
   */
  private dropOf(tr: Transaction): Drop | undefined {
    if (!tr.isUserEvent("move.drop")) return undefined;
    const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }); });
    const deleted = ranges.find(({ fromA, toA, fromB, toB }) => toA > fromA && toB === fromB);
    const inserted = ranges.find(({ fromA, toA, fromB, toB }) => toA === fromA && toB > fromB);
    if (ranges.length !== 2 || deleted === undefined || inserted === undefined) return undefined;
    if (tr.startState.doc.sliceString(deleted.fromA, deleted.toA) !== tr.newDoc.sliceString(inserted.fromB, inserted.toB)) return undefined;
    const start = elementIndexAt(this.mirror, deleted.fromA), end = elementIndexAt(this.mirror, deleted.toA);
    const at = elementIndexAt(this.mirror, inserted.fromA);
    if ([[start, deleted.fromA], [end, deleted.toA], [at, inserted.fromA]].some(([index, offset]) => editorOffset(this.mirror, index!) !== offset)) return undefined;
    const count = end - start;
    const runs = this.text.toDelta(start, count);
    const lines: { offset: number; attributes: Attributes }[] = [];
    let offset = 0;
    for (const { insert } of runs) {
      // oxlint-disable-next-line typescript/no-misused-spread -- The Text counts code points, as the spread does.
      for (const element of typeof insert === "string" ? [...insert] : ["\ufffc"]) {
        if (element === "\n") {
          const next = start + offset + 1;
          lines.push({ offset, attributes: this.text.blocks(next, 0).find((block) => block.index === next)?.attributes ?? {} });
        }
        offset += 1;
      }
    }
    return { start, count, to: at > start ? at - count : at, runs, lines };
  }

  /**
   * Writes dropped text as a deletion and the same text where it was dropped, with its marks, embeds
   * and paragraph attributes: the editor's own text has none of them.
   */
  private writeDrop({ start, count, to, runs, lines }: Drop, tr: Transaction): void {
    const same = (left: JsonValue | undefined, right: JsonValue | undefined) => JSON.stringify(left) === JSON.stringify(right);
    this.local = true;
    try {
      this.doc.transact(() => {
        this.text.delete(start, count);
        let index = to;
        for (const { insert } of runs) {
          if (typeof insert === "string") {
            this.text.insert(index, insert);
            // oxlint-disable-next-line typescript/no-misused-spread -- The Text counts code points, as the spread does.
            index += [...insert].length;
          } else {
            const [key, value] = Object.entries(insert)[0]!;
            this.text.insertEmbed(index, key, value);
            index += 1;
          }
        }
        // Inserted text took marks from where it went, as the keys' expand rules say: set the dropped ones.
        index = to;
        for (const { insert, attributes = {} } of runs) {
          // oxlint-disable-next-line typescript/no-misused-spread -- The Text counts code points, as the spread does.
          const length = typeof insert === "string" ? [...insert].length : 1;
          for (const { insert: now, attributes: taken = {} } of this.text.toDelta(index, length)) {
            // oxlint-disable-next-line typescript/no-misused-spread -- The Text counts code points, as the spread does.
            const width = typeof now === "string" ? [...now].length : 1;
            for (const key of new Set([...Object.keys(taken), ...Object.keys(attributes)])) {
              if (!same(taken[key], attributes[key])) this.text.format(index, width, key, attributes[key] ?? null);
            }
            index += width;
          }
        }
        for (const { offset, attributes } of lines) {
          const at = to + offset + 1;
          const taken = this.text.blocks(at, 0).find((block) => block.index === at)?.attributes ?? {};
          for (const key of new Set([...Object.keys(taken), ...Object.keys(attributes)])) {
            if (!same(taken[key], attributes[key])) this.text.formatBlocks(at, 0, key, attributes[key] ?? null);
          }
        }
      });
    } finally { this.local = false; }
    // The Text's event compares its text before and after, so dropped formatting that ends up where
    // the same formatting stood before is no change there; the editor dropped it all the same. From the
    // place it left to the place it went, the editor takes the Text's formatting.
    let from = tr.newDoc.length, end = 0;
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => { from = Math.min(from, fromB); end = Math.max(end, toB); });
    this.refresh(from, end);
  }

  /** Writes lines the editor reordered as a move, which keeps their formatting and lets typing in them follow. */
  private writeMove({ index, count, to }: LineMove, tr: Transaction): void {
    this.local = true;
    try {
      this.doc.transact(() => { this.text.moveBlocks(index, count, to); });
    } finally { this.local = false; }
    // The editor mapped the formatting through its own changes, which can differ from the move when
    // lines repeat, and can leave a line's attributes on another line. What it changed, the lines
    // between the two places, the one after and the line break before take theirs from the Text.
    const doc = tr.newDoc;
    let from = Math.max(0, doc.line(Math.min(index, to) + 1).from - 1);
    let end = doc.line(Math.min(Math.max(index + count, to) + 1, doc.lines)).to;
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => { from = Math.min(from, fromB); end = Math.max(end, toB); });
    this.refresh(from, end);
  }

  /**
   * Shows the Text's marks, embeds and paragraph attributes from UTF-16 offset `from` to `to` again,
   * once the update ends: what the editor replaced it dropped, though the Text can have kept it.
   */
  private refresh(from: number, to: number): void {
    const start = elementIndexAt(this.mirror, from), end = elementIndexAt(this.mirror, to);
    let offset = editorOffset(this.mirror, start);
    for (const { insert, attributes } of this.text.toDelta(start, end - start)) {
      const next = offset + (typeof insert === "string" ? insert.length : 1);
      this.localMarks.push({ from: offset, to: next, attributes: attributes ?? {} });
      if (typeof insert !== "string") this.localEmbeds.push({ from: offset, embed: insert });
      offset = next;
    }
    // With the paragraph that holds `to`, which a line break just before it starts.
    for (const block of [...this.text.blocks(start, end - start), ...this.text.blocks(end, 0)]) {
      this.localLines.push({ from: editorOffset(this.mirror, block.index), attributes: block.attributes });
    }
  }

  /** The formatting the Text gave this writer's own edits, as effects; the pending lists empty. */
  private takeLocalFormatting(): StateEffect<unknown>[] {
    const effects = [setMarks.of(this.localMarks), setLines.of(this.localLines), setEmbeds.of(this.localEmbeds)];
    this.localMarks = [];
    this.localLines = [];
    this.localEmbeds = [];
    return effects;
  }

  private get hasLocalFormatting(): boolean {
    return this.localMarks.length !== 0 || this.localLines.length !== 0 || this.localEmbeds.length !== 0;
  }

  /** A change to the Text: from this editor, from another writer, or from undo. */
  private received(event: TextChangeEvent): void {
    this.guard(() => {
      if (this.failure !== undefined) throw this.failure.error;
      const next = textEdits(this.mirror, event);
      this.mirror = next.mirror;
      const { marks, lines, embeds } = this.formattingOf(event);
      // This editor's own edit: the editor already shows it, and its formatting follows once the update ends.
      if (this.local) {
        this.localMarks.push(...marks);
        this.localLines.push(...lines);
        this.localEmbeds.push(...embeds);
        return;
      }
      const view = this.view;
      if (view === undefined || this.resetting) return;
      const shared = this.composition?.shared ?? view.state;
      const changes = next.changes.filter(({ from, to, insert }) => shared.doc.sliceString(from, to, "\n") !== insert);
      if (changes.length === 0 && marks.length === 0 && lines.length === 0 && embeds.length === 0) return;
      let effects: StateEffect<unknown>[] = [setMarks.of(marks), setLines.of(lines), setEmbeds.of(embeds)];
      if (this.composition === undefined && this.hasLocalFormatting) {
        // This writer's own formatting is older: map it through the change and apply it first.
        this.mapLocalFormatting(view.state.changes(changes));
        effects = [...this.takeLocalFormatting(), ...effects];
      }
      if (this.composition !== undefined) {
        // Kept out of the composing editor until the composition ends.
        const tr = shared.update({ changes, effects, annotations: internal.of(true) });
        this.composition.shared = tr.state;
        this.composition.incoming = this.composition.incoming.compose(tr.changes);
        return;
      }
      view.dispatch({
        changes, effects,
        annotations: [fromText.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
      });
      this.scheduleRemote();
    });
  }

  /**
   * The formatting an event changed, as effects in the editor's offsets after it. Inserted text can
   * be text that is not new, such as text a rebase removed and put back with its marks, an embed or
   * a "\n" that starts a paragraph with attributes. So the marks of inserted runs, each inserted
   * U+FFFC and each paragraph after an inserted "\n" are read from the Text, along with what the
   * event lists as changed.
   */
  private formattingOf(event: TextChangeEvent): TextFormatting {
    const marks: MarkRange[] = [];
    const embeds = new Map<number, Embed>();
    const starts = new Set<number>();
    // In ascending order, each change's elements land after the shifts of the changes before it.
    let shift = 0;
    for (const { index, deleteCount, insert } of event.changes.toReversed()) {
      let position = index + shift;
      for (const { insert: run, attributes } of insert.length === 0 ? [] : this.text.toDelta(position, insert.length)) {
        const from = editorOffset(this.mirror, position), to = from + (typeof run === "string" ? run.length : 1);
        marks.push({ from, to, attributes: attributes ?? {} });
        // A run can join the two halves of a surrogate pair, each its own element, so the mirror counts them.
        position = elementIndexAt(this.mirror, to);
      }
      insert.forEach((element, offset) => {
        const at = index + shift + offset;
        if (element === "\n") starts.add(at + 1);
        else if (element === "\ufffc") {
          const embed = this.text.embedAt(at);
          if (embed !== undefined) embeds.set(at, embed);
        }
      });
      shift += insert.length - deleteCount;
    }
    for (const { index, count, attributes } of event.formats ?? []) {
      marks.push({ from: editorOffset(this.mirror, index), to: editorOffset(this.mirror, index + count), attributes });
    }
    for (const { index, embed } of event.embeds ?? []) embeds.set(index, embed);
    const lines = new Map<number, Attributes>();
    for (const start of starts) lines.set(start, this.text.blocks(start, 0).find((block) => block.index === start)?.attributes ?? {});
    for (const { index, attributes } of event.blocks ?? []) lines.set(index, attributes);
    return {
      marks,
      embeds: [...embeds].map(([index, embed]) => ({ from: editorOffset(this.mirror, index), embed })),
      lines: [...lines].map(([index, attributes]) => ({ from: editorOffset(this.mirror, index), attributes })),
    };
  }

  /** Writes the local edits of a view update to the Text; called from the plugin's update. */
  updated(update: ViewUpdate): void {
    if (this.view !== update.view || this.failure !== undefined) return;
    this.guard(() => {
      for (const tr of update.transactions) {
        // Formatting from an earlier transaction of this update is in that transaction's offsets.
        if (tr.docChanged && this.hasLocalFormatting) this.mapLocalFormatting(tr.changes);
        if (tr.annotation(fromText) === true) continue;
        // A composition whose compositionstart this editor did not see. A compose transaction after the
        // composition ended is the browser's final text, written as any other edit.
        if (this.composition === undefined && tr.docChanged && update.view.compositionStarted) this.startComposition(tr.startState);
        if (this.composition !== undefined) {
          if (tr.docChanged) this.composition.draft = this.composition.draft.compose(tr.changes);
          continue;
        }
        if (!tr.docChanged) continue;
        const move = lineMove(tr);
        if (move !== undefined) { this.writeMove(move, tr); continue; }
        const drop = this.dropOf(tr);
        if (drop !== undefined) { this.writeDrop(drop, tr); continue; }
        this.writeEdits(editorEdits(this.mirror, tr));
        // Text the editor replaced with the same text keeps its formatting in the Text, which sends no change.
        const shown = tr.startState.field(formatting, false);
        if (shown !== undefined) {
          tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
            if (toA > fromA && toB > fromB && (shown.embeds.some(({ from }) => from >= fromA && from < toA) ||
              shown.lines.some(({ from }) => from > fromA && from <= toA) ||
              shown.marks.some(({ from, to }) => from < toA && to > fromA))) this.refresh(fromB, toB);
          });
        }
      }
    });
    if (this.hasLocalFormatting) this.scheduleFlush();
    if (update.docChanged) this.scheduleRemote();
  }

  private mapLocalFormatting(changes: ChangeSet): void {
    this.localMarks = this.localMarks.map((range) => ({ ...range, from: changes.mapPos(range.from, 1), to: changes.mapPos(range.to, -1) }));
    // As in the editor's state, a line or an embed whose character was deleted is gone.
    this.localLines = this.localLines.flatMap((line) => {
      const from = line.from === 0 ? 0 : changes.mapPos(line.from, -1, MapMode.TrackBefore);
      return from === null ? [] : [{ ...line, from }];
    });
    this.localEmbeds = this.localEmbeds.flatMap((entry) => {
      const from = changes.mapPos(entry.from, 1, MapMode.TrackAfter);
      return from === null ? [] : [{ ...entry, from }];
    });
  }

  /** Applies the formatting of this writer's own edits once the editor's update has ended. */
  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      const view = this.view;
      if (view === undefined || !this.hasLocalFormatting) return;
      // Unformatted text where the editor shows no marks needs nothing, so plain typing costs no second update.
      const shown = view.state.field(formatting).marks;
      this.localMarks = this.localMarks.filter(({ from, to, attributes }) =>
        Object.keys(attributes).length !== 0 || shown.some((range) => range.from < to && range.to > from));
      if (!this.hasLocalFormatting) return;
      this.guard(() => { view.dispatch({ effects: this.takeLocalFormatting(), annotations: fromText.of(true) }); });
    });
  }

  /** Places the remote selections and highlights again from their cursors, once the editor's update has ended. */
  scheduleRemote(): void {
    if ((this.remote.length === 0 && this.highlights.length === 0) || this.remoteScheduled) return;
    this.remoteScheduled = true;
    queueMicrotask(() => {
      this.remoteScheduled = false;
      const view = this.view;
      if (view !== undefined && this.failure === undefined && this.composition === undefined) {
        this.guard(() => {
          if (this.remote.length > 0) this.resolveRemote(view);
          if (this.highlights.length > 0) this.resolveHighlights(view);
        });
      }
    });
  }

  /** Resolves the highlights and, unless a composition is open, shows them. */
  resolveHighlights(view: EditorView): HighlightStatus[] {
    const statuses: HighlightStatus[] = [];
    const ranges: HighlightRange[] = [];
    for (const highlight of this.highlights) {
      const from = this.text.cursorIndex(highlight.range.from);
      const to = this.text.cursorIndex(highlight.range.to);
      if (from === undefined || to === undefined) { statuses.push({ id: highlight.id, resolved: false }); continue; }
      statuses.push({ id: highlight.id, resolved: true });
      // A range whose text is all deleted is not drawn.
      if (from < to) ranges.push({ id: highlight.id, from: editorOffset(this.mirror, from), to: editorOffset(this.mirror, to), className: highlight.class });
    }
    if (this.composition === undefined && !this.resetting && view.state.field(highlightRanges, false) !== undefined) {
      view.dispatch({ effects: setHighlightRanges.of(ranges) });
    }
    return statuses;
  }

  /** Resolves the remote selections and, unless a composition is open, shows them. */
  resolveRemote(view: EditorView): RemoteSelectionStatus[] {
    const statuses: RemoteSelectionStatus[] = [];
    const ranges: RemoteRange[] = [];
    for (const { label, selection } of this.remote) {
      const from = this.text.cursorIndex(selection.from);
      const to = this.text.cursorIndex(selection.to);
      if (from === undefined || to === undefined) { statuses.push({ label, resolved: false }); continue; }
      statuses.push({ label, resolved: true });
      // A deleted selection collapses instead of inverting.
      const end = Math.max(from, to);
      ranges.push({ label, from: editorOffset(this.mirror, from), to: editorOffset(this.mirror, end) });
    }
    if (this.composition === undefined && !this.resetting && view.state.field(remoteRanges, false) !== undefined) {
      view.dispatch({ effects: setRemoteRanges.of(ranges) });
    }
    return statuses;
  }

  startComposition(state: EditorState): void {
    if (this.composition !== undefined || !this.canWrite()) return;
    // Formatting of this writer's last edits is part of what the composition starts from.
    const base = this.hasLocalFormatting ? state.update({ effects: this.takeLocalFormatting(), annotations: internal.of(true) }).state : state;
    const empty = ChangeSet.empty(state.doc.length);
    this.composition = { base, shared: base, draft: empty, incoming: empty };
  }

  /** Writes a finished composition once, or none if `cancelled`, and shows what arrived meanwhile. */
  finishComposition(cancelled: boolean): void {
    const completed = this.composition;
    const view = this.view;
    if (completed === undefined || view === undefined || this.failure !== undefined) return;
    this.guard(() => {
      const { base, shared, draft, incoming } = completed;
      const changed: ChangeSpec[] = [];
      draft.iterChanges((from, to, _fromB, _toB, insert) => {
        if (!base.doc.slice(from, to).eq(insert)) changed.push({ from, to, insert });
      });
      const net = base.changes(changed);
      const allowed = this.takesEdits();
      const discard = cancelled || !allowed;
      const translated = discard ? undefined : shared.update({ changes: net.map(incoming), annotations: internal.of(true) });
      const edits = translated === undefined ? [] : editorEdits(this.mirror, translated);
      let final = shared;
      if (translated !== undefined && edits.length !== 0) {
        this.options.history?.stopCapturing();
        this.writeEdits(edits);
        this.options.history?.stopCapturing();
        final = translated.state.update({ effects: this.takeLocalFormatting(), annotations: internal.of(true) }).state;
      }
      // The editor shows the draft over `base`: undo it, or keep it and add what arrived, ordered before it.
      const changes = discard ? draft.invert(base.doc).compose(incoming) : incoming.map(net, true);
      this.composition = undefined;
      view.dispatch({
        changes, selection: view.state.selection.map(changes),
        effects: restoreFormatting.of(final.field(formatting)),
        annotations: [fromText.of(true), Transaction.addToHistory.of(false)],
      });
      if (!cancelled && !allowed && !net.empty) {
        const unsent: string[] = [];
        net.iterChanges((from, to, _fromB, _toB, insert) => {
          unsent.push(insert.length === 0 ? "Delete: " + base.doc.sliceString(from, to) : insert.toString());
        });
        this.options.onUnsentComposition?.(unsent.join("\n"));
      }
      this.scheduleRemote();
    });
  }

  /** The main selection in Text element indices; undefined while a composition is open. */
  indicesOf(state: EditorState): { readonly start: number; readonly end: number } | undefined {
    if (this.composition !== undefined || this.resetting || this.failure !== undefined) return undefined;
    const { from, to } = state.selection.main;
    return { start: elementIndexAt(this.mirror, from), end: elementIndexAt(this.mirror, to) };
  }

  cursorsOf(state: EditorState): CursorSelection | undefined {
    const indices = this.indicesOf(state);
    if (indices === undefined) return undefined;
    const { start, end } = indices;
    if (start === end) {
      const caret = this.text.cursorAt(start);
      return { from: caret, to: caret };
    }
    return { from: this.text.cursorAt(start, "right"), to: this.text.cursorAt(end) };
  }

  resolve(cursors: CursorSelection): { from: number; to: number } | undefined {
    if (this.composition !== undefined || this.resetting || this.failure !== undefined) return undefined;
    const from = this.text.cursorIndex(cursors.from), to = this.text.cursorIndex(cursors.to);
    if (from === undefined || to === undefined) return undefined;
    return { from: editorOffset(this.mirror, from), to: editorOffset(this.mirror, Math.max(from, to)) };
  }
}

/** The binding of the editor's `textSync` extension. */
const bindings = Facet.define<TextBinding>();

/** The binding of an editor with the `textSync` extension. Internal, for the remote selections extension. */
export function bindingOf(state: EditorState): TextBinding | undefined {
  return state.facet(bindings)[0];
}

/** Composition events, which CodeMirror may send to an EditContext instead of the content element. */
class CompositionWatcher {
  private target: EventTarget | undefined;
  /** The composition this watcher is following, by number; a later one ignores an earlier one's timer. */
  private generation = 0;
  private following = false;
  private cancelled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly view: EditorView;
  private readonly binding: TextBinding;

  constructor(view: EditorView, binding: TextBinding) {
    this.view = view;
    this.binding = binding;
    view.contentDOM.addEventListener("keydown", this.key, true);
    this.watch();
  }

  /** Listens where composition events arrive now: CodeMirror attaches an EditContext when the editor becomes editable. */
  watch(): void {
    const content = this.view.contentDOM;
    const context = "editContext" in content ? content.editContext : undefined;
    const next = context instanceof EventTarget ? context : content;
    if (next === this.target) return;
    this.target?.removeEventListener("compositionstart", this.start, true);
    this.target?.removeEventListener("compositionend", this.end);
    this.target = next;
    next.addEventListener("compositionstart", this.start, true);
    next.addEventListener("compositionend", this.end);
    // The content element sends them too while an EditContext is not in use.
    if (next !== content) {
      content.addEventListener("compositionstart", this.start, true);
      content.addEventListener("compositionend", this.end);
    }
  }

  readonly start = (): void => {
    // The last composition is still waiting to be written: write it first.
    if (this.timer !== undefined) this.finish();
    if (!this.binding.composing) this.binding.startComposition(this.view.state);
    this.follow();
  };

  /** Follows the binding's open composition, which it may have started from a transaction. */
  private follow(): void {
    if (this.following || !this.binding.composing) return;
    this.following = true;
    this.generation++;
    this.cancelled = false;
  }

  private readonly key = (event: KeyboardEvent): void => {
    if (!this.binding.composing) return;
    // A key after the composition, before it was written: write it first.
    if (this.timer !== undefined && !this.view.compositionStarted) { this.finish(); return; }
    // macOS Zhuyin can end an Escape cancellation with the phonetic text still in the editor.
    if (event.key === "Escape") this.cancelled = true;
    else if (event.isComposing || this.view.compositionStarted) this.cancelled = false;
  };

  readonly end = (): void => {
    this.follow();
    if (!this.binding.composing || this.timer !== undefined) return;
    const current = this.generation;
    // The browser's final text can reach CodeMirror after compositionend: wait for it.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.generation !== current) return;
      if (this.view.compositionStarted) return; // Another composition went on; its end writes both.
      this.finish();
    }, 0);
  };

  /** Called after each update: a composition the view ended without compositionend ends here. */
  updated(): void {
    this.watch();
    this.follow();
    if (this.binding.composing && !this.view.compositionStarted) this.end();
  }

  private finish(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.following = false;
    this.binding.finishComposition(this.cancelled);
  }

  destroy(): void {
    clearTimeout(this.timer);
    const content = this.view.contentDOM;
    content.removeEventListener("keydown", this.key, true);
    for (const target of new Set([this.target, content])) {
      target?.removeEventListener("compositionstart", this.start, true);
      target?.removeEventListener("compositionend", this.end);
    }
  }
}

/**
 * An extension that keeps the editor and the Text at `path` in step. Local edits are written to the
 * Text, all of a transaction's changes in one batch, and changes from elsewhere are shown in the
 * editor. Offsets are converted between the Text's code points and CodeMirror's UTF-16 units. An
 * input method composition is written once confirmed, and not at all when Escape cancels it. Create
 * the editor with the Text's string as its document; one extension serves one editor.
 */
export function textSync<S extends SchemaShape>(
  doc: ClientDocument<S>, path: TextPath<S>, options: TextSyncOptions = {},
): Extension {
  const synced: SyncedDocument = doc;
  if (!Object.hasOwn(synced.state, path)) throw new TypeError(`Unknown collection path: ${path}`);
  const collection = synced.state[path];
  if (typeof collection !== "object" || collection === null || !("toDelta" in collection) || !("observe" in collection)) {
    throw new TypeError(`Not a Text collection: ${path}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A Text, checked above.
  const binding = new TextBinding(synced, collection as unknown as SyncedText, options);
  const plugin = ViewPlugin.define((view) => {
    binding.attach(view);
    const watcher = new CompositionWatcher(view, binding);
    return {
      update(update: ViewUpdate) {
        binding.updated(update);
        watcher.updated();
      },
      destroy() {
        watcher.destroy();
        binding.detach(view);
      },
    };
  });
  const extensions: Extension[] = [
    bindings.of(binding),
    formatting,
    // Refused edits leave the editor as it was. A composition's edits wait for it to end.
    EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged || tr.annotation(fromText) === true || tr.annotation(internal) === true || binding.composing) return tr;
      return binding.canWrite() ? tr : [];
    }),
    plugin,
  ];
  const { decorate } = options;
  if (decorate !== undefined) {
    extensions.push(EditorView.decorations.compute([formatting], (state) => {
      const { marks, lines, embeds } = state.field(formatting);
      const ranges: Range<Decoration>[] = [];
      if (decorate.mark !== undefined) {
        for (const { from, to, attributes } of marks) {
          const decoration = decorate.mark(attributes);
          if (decoration !== null) ranges.push(decoration.range(from, to));
        }
      }
      if (decorate.line !== undefined) {
        for (const { from, attributes } of lines) {
          const decoration = decorate.line(attributes);
          if (decoration !== null) ranges.push(decoration.range(from));
        }
      }
      if (decorate.embed !== undefined) {
        for (const { from, embed } of embeds) {
          const decoration = decorate.embed(embed);
          if (decoration !== null) ranges.push(decoration.range(from, from + 1));
        }
      }
      return Decoration.set(ranges, true);
    }));
  }
  return extensions;
}

/** The Text's marks, paragraph attributes and embeds in the editor's offsets; empty without `textSync`. */
export function textFormatting(state: EditorState): TextFormatting {
  return state.field(formatting, false) ?? NO_FORMATTING;
}

/** The main selection in Text element indices, for formatting the Text; undefined while composing or without `textSync`. */
export function selectionIndices(state: EditorState): { readonly start: number; readonly end: number } | undefined {
  return bindingOf(state)?.indicesOf(state);
}

/** The editor's selection as cursors, for sharing as presence; undefined while composing or without `textSync`. */
export function selectionCursors(state: EditorState): CursorSelection | undefined {
  return bindingOf(state)?.cursorsOf(state);
}

/** Another writer's selection in this editor's offsets, or undefined while its text is unknown here. */
export function resolveSelection(state: EditorState, cursors: CursorSelection): { from: number; to: number } | undefined {
  return bindingOf(state)?.resolve(cursors);
}

/** Whether an input method composition is open in the editor; commands and keys should wait for it. */
export function isComposing(view: EditorView): boolean {
  return view.compositionStarted || bindingOf(view.state)?.composing === true;
}

/** A command that undoes this writer's latest change; false when there is nothing to undo or undo is not possible now. */
export function undo(history: UndoManager): Command {
  return (view) => {
    if (!history.canUndo || isComposing(view)) return false;
    try { return history.undo(); } catch { return false; }
  };
}

/** A command that redoes the latest undone change. */
export function redo(history: UndoManager): Command {
  return (view) => {
    if (!history.canRedo || isComposing(view)) return false;
    try { return history.redo(); } catch { return false; }
  };
}
