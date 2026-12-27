import type { Cursor, JsonValue, TextChangeEvent } from "@articollab/core";
import { EMBED_CHARACTER, lineLength, ownValue, sameJson, textLines, type Attributes, type Embed, type Line, type TextShape } from "./mapping.ts";

/** The part of a Text the binding reads and writes. */
export interface SyncedText {
  readonly length: number;
  insert(index: number, value: string): void;
  insertEmbed(index: number, key: string, value: JsonValue): void;
  setEmbed(index: number, value: JsonValue): void;
  delete(index: number, count?: number): void;
  format(index: number, count: number, key: string, value: JsonValue | null): void;
  formatBlocks(index: number, count: number, key: string, value: JsonValue | null): void;
  moveBlocks(index: number, count: number, to: number): void;
  toDelta(index?: number, count?: number): readonly { readonly insert: string | Attributes; readonly attributes?: Attributes }[];
  attributesAt(index: number): Attributes;
  blockAt(index: number): Attributes;
  blocks(index?: number, count?: number): readonly { readonly index: number; readonly length: number; readonly attributes: Attributes }[];
  cursorAt(index: number, bind?: "left" | "right"): Cursor;
  cursorIndex(cursor: Cursor): number | undefined;
  observe(listener: (event: TextChangeEvent) => void): () => void;
}

/**
 * What each element of some lines compares as, with "\n" between lines: a code point, or for an
 * embed its token. So an embed of one kind becomes one of another, and a table another table, by a
 * deletion and an insertion, but a new value does not.
 */
export function codePoints(lines: readonly Line[], shape: TextShape): string[] {
  const points: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (index > 0) points.push("\n");
    for (const run of line.runs) {
      if ("embed" in run) points.push(shape.token(run.embed));
      else for (const point of run.text) points.push(point);
    }
  }
  return points;
}

/** Each element's marks, with `undefined` for the "\n" between lines. */
function pointMarks(lines: readonly Line[]): (Attributes | undefined)[] {
  const marks: (Attributes | undefined)[] = [];
  for (const [index, line] of lines.entries()) {
    if (index > 0) marks.push(undefined);
    for (const run of line.runs) {
      if ("embed" in run) marks.push(run.marks);
      else for (const _ of run.text) marks.push(run.marks);
    }
  }
  return marks;
}

/** The embeds of some lines by element index, as `codePoints` counts. */
function embedsOf(lines: readonly Line[]): Map<number, Embed> {
  const embeds = new Map<number, Embed>();
  let element = 0;
  for (const [index, line] of lines.entries()) {
    if (index > 0) element++;
    for (const run of line.runs) {
      if ("embed" in run) embeds.set(element++, run.embed);
      else for (const _ of run.text) element++;
    }
  }
  return embeds;
}

/** Whether a token stands for an embed, not for a code point, which is at most two UTF-16 units and never U+FFFC and more. */
export function isEmbed(token: string): boolean {
  return token.length > 1 && token.startsWith(EMBED_CHARACTER);
}

/**
 * The one replacement that turns `before` into `after`: `count` code points from `index` become
 * `insert`. An insertion or deletion within a run of equal elements could be at any place in the
 * run; with `caret`, the element gap of the caret after the edit, it is where the caret is, so that
 * deleting one of two equal embeds deletes the one the user deleted.
 */
export function splice(before: readonly string[], after: readonly string[], caret?: number) {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  let index = prefix;
  const count = before.length - prefix - suffix, length = after.length - prefix - suffix;
  if (caret !== undefined && (count === 0) !== (length === 0)) {
    // The longest common prefix puts the edit last in the run: move it back toward the caret.
    const changed = count === 0 ? after : before, size = count + length, target = count === 0 ? caret - length : caret;
    while (index > target && index > 0 && changed[index - 1] === changed[index - 1 + size]) index--;
  }
  return { index, count, insert: after.slice(index, index + length) };
}

/** The length in elements of some lines joined by line breaks. */
export function textLength(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + lineLength(line), 0) + Math.max(0, lines.length - 1);
}

/** Cursors to one element gap, bound to the element before it and to the one after it. */
export interface Gap { readonly left: Cursor; readonly right: Cursor }

/** Writes lines to a Text where they differ from what it holds. */
export class LineWriter {
  private readonly text: SyncedText;
  private readonly shape: TextShape;

  constructor(text: SyncedText, shape: TextShape) {
    this.text = text;
    this.shape = shape;
  }

  /** Formats `want` from `offset` where the Text's marks there now, `have`, differ: one format per run. */
  private formatRuns(want: readonly (Attributes | undefined)[], have: readonly (Attributes | undefined)[], offset: number): void {
    for (const key of Object.keys(this.shape.mapping.marks)) {
      for (let index = 0; index < want.length;) {
        const wanted = ownValue(want[index], key), had = ownValue(have[index], key);
        if (want[index] === undefined || sameJson(wanted ?? null, had ?? null)) { index++; continue; }
        let end = index + 1;
        while (end < want.length && want[end] !== undefined && sameJson(ownValue(want[end], key) ?? null, wanted ?? null) &&
          !sameJson(ownValue(have[end], key) ?? null, wanted ?? null)) end++;
        this.text.format(offset + index, end - index, key, wanted ?? null);
        index = end;
      }
    }
  }

  /**
   * Writes `after` over the Text's `before` lines at element `offset`, in the current transaction.
   * Returns whether the Text's lines there hold an embed.
   */
  writeLines(offset: number, before: readonly Line[], after: readonly Line[], caret: number | undefined, plain: boolean): boolean {
    const beforePoints = codePoints(before, this.shape);
    const change = splice(beforePoints, codePoints(after, this.shape), caret === undefined ? undefined : caret - offset);
    if (plain && change.count === 0 && change.insert.length > 0 &&
      change.index > 0 && change.index < beforePoints.length && beforePoints.length === this.text.length) {
      // A mapped attribute can be hidden in a plain paragraph, such as an indent outside a list.
      const block = this.text.blockAt(0), line = after[0]!;
      if (this.shape.keys().blocks.every((key) => this.shape.sameAttribute(key, line.attributes[key], block[key]))) {
        this.text.insert(change.index, change.insert.join(""));
        // Hidden marks can expand from tombstones into the new text. Existing elements keep their marks.
        const wantedMarks = change.insert.map(() => line.runs[0]!.marks);
        const actualMarks = change.insert.map((_, index) => this.text.attributesAt(change.index + index));
        this.formatRuns(wantedMarks, actualMarks, change.index);
        return false;
      }
    }
    const wanted = embedsOf(after);
    if (change.count > 0) this.text.delete(offset + change.index, change.count);
    if (wanted.size === 0) {
      if (change.insert.length > 0) this.text.insert(offset + change.index, change.insert.join(""));
    } else {
      // Runs of text in one insertion, and each embed in one of its own.
      let at = offset + change.index, run = "", length = 0;
      const flush = () => { if (length > 0) this.text.insert(at, run); at += length; run = ""; length = 0; };
      for (const [position, token] of change.insert.entries()) {
        const embed = wanted.get(change.index + position);
        if (embed === undefined) { run += token; length++; continue; }
        flush();
        this.text.insertEmbed(at++, embed.key, embed.value);
      }
      flush();
    }
    const now = textLines(this.text, offset, textLength(after)), current = embedsOf(now);
    // An embed whose node changed in place keeps its element and takes the new value.
    for (const [index, embed] of current) {
      const want = wanted.get(index);
      if (want !== undefined && want.key === embed.key && this.shape.tableId(embed) === undefined && !sameJson(want.value, embed.value)) this.text.setEmbed(offset + index, want.value);
    }
    this.formatRuns(pointMarks(after), pointMarks(now), offset);
    // Paragraph attributes: each line against the Text's line at the same place. Keys the mapping
    // does not use stay as they are.
    let start = offset;
    const keys = this.shape.keys().blocks;
    for (const [index, line] of after.entries()) {
      const have = now[index]?.attributes ?? {};
      for (const key of keys) {
        const value = line.attributes[key];
        if (!this.shape.sameAttribute(key, value, have[key])) this.text.formatBlocks(start, 0, key, value ?? null);
      }
      start += lineLength(line) + 1;
    }
    return current.size > 0;
  }

  /**
   * Writes a composition's replacement into a Text that changed since it started: elements deleted
   * elsewhere stay deleted, and text inserted elsewhere stays. Returns where the inserted text
   * starts, or undefined when the change is not inside the composition's paragraphs.
   */
  rebase(
    started: { readonly from: number; readonly gaps: readonly Gap[] }, offset: number, before: readonly Line[], after: readonly Line[],
    change: ReturnType<typeof splice>,
  ): number | undefined {
    const index = offset + change.index, { count, insert } = change, { from, gaps } = started;
    // A composition types text: a replacement with a line break or an embed is something else.
    if (index < from || index + count > from + gaps.length - 1 || insert.includes("\n") || insert.some(isEmbed)) return undefined;
    // Formatting outside the replacement is not a composition's: leave such a change unsent.
    const marksBefore = pointMarks(before), marksAfter = pointMarks(after), shift = insert.length - count;
    for (const [at, marks] of marksAfter.entries()) {
      if (at >= change.index && at < change.index + insert.length) continue;
      if (!sameJson(marks ?? null, marksBefore[at < change.index ? at : at - shift] ?? null)) return undefined;
    }
    if (!sameJson(after.map((line) => line.attributes), before.map((line) => line.attributes))) return undefined;
    const gap = (element: number) => {
      const found = gaps[element - from];
      if (found === undefined) throw new Error("Composition gap out of range");
      return found;
    };
    const removed: number[] = [];
    for (let element = index; element < index + count; element++) {
      // Both cursors bind to the element: the gaps before and after it are one apart while it exists.
      const start = this.text.cursorIndex(gap(element).right), end = this.text.cursorIndex(gap(element + 1).left);
      if (start !== undefined && end === start + 1) removed.push(start);
    }
    for (const element of removed.toSorted((a, b) => b - a)) this.text.delete(element, 1);
    // The text goes where what it replaces was, or at the start of its line, before what follows
    // there: the element before it may stand elsewhere now, in a paragraph moved since or text the
    // server placed differently than this writer did. Otherwise, and at the text end, where text
    // added since would come first, it goes after the element before it.
    const points = codePoints(before, this.shape);
    const lineStart = change.index === 0 || points[change.index - 1] === "\n";
    const textEnd = gap(index).right.anchor === null;
    const side = insert.length > 0 && (count > 0 || (lineStart && !textEnd)) ? "right" : "left";
    const at = this.text.cursorIndex(gap(index)[side]);
    if (at === undefined) throw new Error("Composition position is not known");
    if (insert.length === 0) return at;
    this.text.insert(at, insert.join(""));
    const wanted = marksAfter.slice(change.index, change.index + insert.length);
    const have = pointMarks(textLines(this.text, at, insert.length));
    this.formatRuns(wanted, have, at);
    return at;
  }
}
