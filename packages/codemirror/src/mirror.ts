import type { TextChangeEvent } from "@articollab/core";
import type { Transaction } from "@codemirror/state";

/**
 * Text counts code points; CodeMirror counts UTF-16 units. They differ only at elements two units
 * long, such as most emoji, so the mirror keeps just those elements' indices, sorted.
 */
export interface TextMirror {
  readonly length: number;
  readonly wide: readonly number[];
}

/** One replacement in Text element indices. */
export interface ElementEdit {
  readonly index: number;
  readonly deleteCount: number;
  readonly insert: string;
}

export function createMirror(elements: Iterable<string>): TextMirror {
  const wide: number[] = [];
  let length = 0;
  for (const element of elements) {
    if (element.length === 2) wide.push(length);
    length++;
  }
  return { length, wide };
}

/** Number of entries in sorted `values` that are less than `limit`. */
function countBelow(values: readonly number[], limit: number): number {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const value = values[middle];
    if (value !== undefined && value < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The UTF-16 offset of an element gap. */
export function editorOffset(mirror: TextMirror, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0 || index > mirror.length) {
    throw new Error("Position is outside the Text mirror");
  }
  return mirror.wide.length === 0 ? index : index + countBelow(mirror.wide, index);
}

/** The element gap at or before a UTF-16 offset, and whether the offset splits a wide element. */
function elementAt(mirror: TextMirror, offset: number): { readonly index: number; readonly inside: boolean } {
  const { wide } = mirror;
  // Wide element k ends at wide[k] + k + 2, which increases strictly with k.
  let low = 0, high = wide.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const start = wide[middle];
    if (start !== undefined && start + middle + 2 <= offset) low = middle + 1;
    else high = middle;
  }
  const next = wide[low];
  if (next !== undefined && next + low + 1 === offset) return { index: next, inside: true };
  const index = offset - low;
  if (index < 0 || index > mirror.length) throw new Error("Position is outside the Text mirror");
  return { index, inside: false };
}

/** The element gap at or before a UTF-16 offset; an offset inside a surrogate pair maps to the gap before it. */
export function elementIndexAt(mirror: TextMirror, offset: number): number {
  return elementAt(mirror, offset).index;
}

/**
 * A transaction's changes as Text edits, in descending element order so that each applies in the
 * coordinates the earlier ones left. A change inside a wide element replaces the whole element, and
 * a region whose text is the same afterwards is left out.
 */
export function editorEdits(mirror: TextMirror, transaction: Transaction): ElementEdit[] {
  if (editorOffset(mirror, mirror.length) !== transaction.startState.doc.length) {
    throw new Error("Editor and Text mirror lengths differ");
  }
  const regions: { start: number; end: number }[] = [];
  transaction.changes.iterChanges((from, to) => {
    const start = elementAt(mirror, from).index;
    const last = elementAt(mirror, to);
    const end = last.inside ? last.index + 1 : last.index;
    const previous = regions.at(-1);
    if (previous !== undefined && start <= previous.end) previous.end = Math.max(previous.end, end);
    else regions.push({ start, end });
  });
  return regions.flatMap(({ start, end }) => {
    const oldFrom = editorOffset(mirror, start), oldTo = editorOffset(mirror, end);
    const from = transaction.changes.mapPos(oldFrom, -1);
    const to = transaction.changes.mapPos(oldTo, 1);
    const insert = transaction.newDoc.sliceString(from, to, "\n");
    return transaction.startState.doc.sliceString(oldFrom, oldTo, "\n") === insert ? [] : [{
      index: start, deleteCount: end - start, insert,
    }];
  }).toReversed();
}

/**
 * A Text change event as editor changes in the event's pre-event UTF-16 offsets, and the mirror
 * after it. Throws if the event does not start from the mirror's length.
 */
export function textEdits(mirror: TextMirror, event: TextChangeEvent): {
  readonly changes: { readonly from: number; readonly to: number; readonly insert: string }[];
  readonly mirror: TextMirror;
} {
  if (mirror.length !== event.beforeLength) throw new Error("Text observer baseline differs");
  const changes = event.changes.map(({ index, deleteCount, insert }) => ({
    from: editorOffset(mirror, index), to: editorOffset(mirror, index + deleteCount), insert: insert.join(""),
  })).toReversed();
  const wide = [...mirror.wide];
  let length = mirror.length;
  // Changes arrive in descending order, so each leaves the indices of the next ones alone.
  for (const { index, deleteCount, insert } of event.changes) {
    const first = countBelow(wide, index), last = countBelow(wide, index + deleteCount);
    const inserted: number[] = [];
    insert.forEach((element, offset) => { if (element.length === 2) inserted.push(index + offset); });
    wide.splice(first, last - first, ...inserted);
    const shift = insert.length - deleteCount;
    if (shift !== 0) {
      for (let position = first + inserted.length; position < wide.length; position++) {
        const value = wide[position];
        if (value !== undefined) wide[position] = value + shift;
      }
    }
    length += shift;
  }
  if (length !== event.afterLength) throw new Error("Text observer result length differs");
  return { changes, mirror: { length, wide } };
}
