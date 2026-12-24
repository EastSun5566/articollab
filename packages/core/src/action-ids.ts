// Gives what the server's run of an action inserts the IDs its writer already uses for the same
// content, so later edits of it still find it. What differs keeps the server's own IDs.
import type { ElementId } from "articulated";
import { canonicalJson } from "./json.ts";
import type { Cursor } from "./cursor.ts";
import type { Operation } from "./runtime.ts";
import type { TextCopyRange, TextIdRange } from "./text.ts";

type Id = Readonly<ElementId>;

/** One thing an operation allocates IDs for: an element, a move's position, or a run of characters. */
interface Allocation {
  readonly kind: "insert" | "move" | "embed" | "text";
  readonly id: Id;
  /** Equal content has an equal key. */
  readonly key: string;
  /** The characters of a Text insertion. */
  readonly text: readonly string[] | undefined;
}

/**
 * The most pairs of new elements compared for one collection, besides those that both runs start and
 * end with: 1,000 on each side, which takes about 20 ms. Beyond it the rest gets new IDs.
 */
const MAX_COMPARED = 1_000_000;

/** `made` holds the keys of what the same run inserted before, by ID. */
function allocation(operation: Operation, made: ReadonlyMap<string, string>): Allocation | undefined {
  switch (operation.type) {
    case "list/insert":
      return { kind: "insert", id: operation.id, key: `insert${canonicalJson(operation.value)}`, text: undefined };
    case "list/move":
      // An element the action itself inserted has other IDs in the other run: it counts by its content.
      return { kind: "move", id: operation.position, key: `move${made.get(idKey(operation.id)) ?? idKey(operation.id)}`, text: undefined };
    case "text/embed":
      return { kind: "embed", id: operation.id, key: `embed${canonicalJson([operation.key, operation.value])}`, text: undefined };
    case "text/insert":
      // oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
      return { kind: "text", id: operation.id, key: `text${operation.value}`, text: [...operation.value] };
    default:
      return undefined;
  }
}

const idKey = (id: Id): string => JSON.stringify([id.bunchId, id.counter]);

function allocationsByPath(operations: readonly Operation[]): Map<string, Allocation[]> {
  const paths = new Map<string, Allocation[]>(), inserted = new Map<string, string>();
  for (const operation of operations) {
    const made = allocation(operation, inserted);
    if (made === undefined) continue;
    if (made.kind === "insert") inserted.set(idKey(made.id), made.key);
    const list = paths.get(operation.path);
    if (list === undefined) paths.set(operation.path, [made]);
    else list.push(made);
  }
  return paths;
}

/** How many items two lists start with in common, and how many they end with after those. */
function commonEnds<T>(left: readonly T[], right: readonly T[], same: (a: T, b: T) => boolean): [start: number, end: number] {
  const shorter = Math.min(left.length, right.length);
  let start = 0, end = 0;
  while (start < shorter && same(left[start]!, right[start]!)) start++;
  while (end < shorter - start && same(left[left.length - 1 - end]!, right[right.length - 1 - end]!)) end++;
  return [start, end];
}

/** The longest list of equal allocations that keeps their order, as `[rerun index, sent index]` pairs. */
function matching(rerun: readonly Allocation[], sent: readonly Allocation[]): [number, number][] {
  const [start, end] = commonEnds(rerun, sent, (a, b) => a.key === b.key);
  const pairs: [number, number][] = Array.from({ length: start }, (_, index) => [index, index]);
  const rows = rerun.length - start - end, columns = sent.length - start - end;
  if (rows * columns <= MAX_COMPARED) {
    // lengths[row * (columns + 1) + column]: the longest match of what follows both.
    const width = columns + 1, lengths = new Uint32Array((rows + 1) * width);
    const same = (row: number, column: number) => rerun[start + row]!.key === sent[start + column]!.key;
    for (let row = rows - 1; row >= 0; row--) {
      for (let column = columns - 1; column >= 0; column--) {
        lengths[row * width + column] = same(row, column) ? lengths[(row + 1) * width + column + 1]! + 1
          : Math.max(lengths[(row + 1) * width + column]!, lengths[row * width + column + 1]!);
      }
    }
    for (let row = 0, column = 0; row < rows && column < columns;) {
      if (same(row, column)) pairs.push([start + row++, start + column++]);
      else if (lengths[(row + 1) * width + column]! >= lengths[row * width + column + 1]!) row++;
      else column++;
    }
  }
  for (let index = end; index > 0; index--) pairs.push([rerun.length - index, sent.length - index]);
  return pairs;
}

/** A run of consecutive IDs of the server's run and the first of the writer's IDs that replace them. */
interface Replacement {
  readonly from: number;
  readonly count: number;
  readonly to: Id;
}

const after = (id: Id, offset: number): Id => offset === 0 ? id : Object.freeze({ bunchId: id.bunchId, counter: id.counter + offset });

/** The IDs to replace in one collection, by bunch, in counter order. */
class Replacements {
  private readonly bunches = new Map<string, Replacement[]>();

  add(from: Id, count: number, to: Id): void {
    if (count === 0) return;
    const runs = this.bunches.get(from.bunchId);
    const run = { from: from.counter, count, to };
    if (runs === undefined) this.bunches.set(from.bunchId, [run]);
    else runs.push(run);
  }

  sort(): void {
    for (const runs of this.bunches.values()) runs.sort((left, right) => left.from - right.from);
  }

  /** `count` IDs from `start`, as runs of consecutive IDs after the replacement. */
  ranges(start: Id, count: number): TextIdRange[] {
    const runs = this.bunches.get(start.bunchId);
    if (runs === undefined) return [{ start, count }];
    const ranges: TextIdRange[] = [];
    const end = start.counter + count;
    let next = start.counter;
    // The first run that ends after `next`.
    let low = 0, high = runs.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (runs[middle]!.from + runs[middle]!.count <= next) low = middle + 1;
      else high = middle;
    }
    const push = (first: Id, length: number) => {
      const last = ranges.at(-1);
      if (last !== undefined && last.start.bunchId === first.bunchId && last.start.counter + last.count === first.counter) {
        ranges[ranges.length - 1] = { start: last.start, count: last.count + length };
      } else ranges.push({ start: first, count: length });
    };
    for (let index = low; index < runs.length && runs[index]!.from < end; index++) {
      const run = runs[index]!;
      if (run.from > next) { push(after(start, next - start.counter), run.from - next); next = run.from; }
      const stop = Math.min(end, run.from + run.count);
      push(after(run.to, next - run.from), stop - next);
      next = stop;
    }
    if (next < end) push(after(start, next - start.counter), end - next);
    return ranges;
  }

  id(id: Id): Id {
    return this.ranges(id, 1)[0]!.start;
  }

  anchor(id: Id | null): Id | null {
    return id === null ? null : this.id(id);
  }

  cursor(cursor: Cursor): Cursor {
    return cursor.anchor === null ? cursor : { anchor: this.id(cursor.anchor), bind: cursor.bind };
  }
}

function replacementsFor(rerun: readonly Allocation[], sent: readonly Allocation[]): Replacements {
  const replacements = new Replacements();
  const pairs = matching(rerun, sent);
  // Text left between the same neighbours in both runs keeps the characters both versions start and
  // end with: when "1. ann" becomes "2. ann", only the number is new.
  let row = 0, column = 0;
  for (const [nextRow, nextColumn] of [...pairs, [rerun.length, sent.length] as const]) {
    const made = rerun.slice(row, nextRow).filter(({ kind }) => kind === "text");
    const had = sent.slice(column, nextColumn).filter(({ kind }) => kind === "text");
    if (made.length === had.length) {
      for (const [index, { id, text }] of made.entries()) {
        const other = had[index]!;
        const [start, end] = commonEnds(text!, other.text!, (a, b) => a === b);
        replacements.add(id, start, other.id);
        replacements.add(after(id, text!.length - end), end, after(other.id, other.text!.length - end));
      }
    }
    if (nextRow < rerun.length) replacements.add(rerun[nextRow]!.id, rerun[nextRow]!.text?.length ?? 1, sent[nextColumn]!.id);
    row = nextRow + 1; column = nextColumn + 1;
  }
  replacements.sort();
  return replacements;
}

/** The part of `copyOf` that covers `count` elements from `offset`, counted from there. */
function copiedPart(copyOf: readonly TextCopyRange[], offset: number, count: number): readonly TextCopyRange[] {
  return copyOf.flatMap((range) => {
    const from = Math.max(range.offset, offset), to = Math.min(range.offset + range.count, offset + count);
    if (from >= to) return [];
    // A copy of the text start is one element.
    return [{ offset: from - offset, start: range.start === null ? null : after(range.start, from - range.offset), count: to - from }];
  });
}

function copied(copyOf: readonly TextCopyRange[], replacements: Replacements): readonly TextCopyRange[] {
  return copyOf.flatMap((range): TextCopyRange[] => {
    if (range.start === null) return [range];
    let { offset } = range;
    return replacements.ranges(range.start, range.count).map(({ start, count }) => {
      const part = { offset, start, count };
      offset += count;
      return part;
    });
  });
}

function rewrite(operation: Operation, replacements: Replacements): Operation[] {
  switch (operation.type) {
    case "list/insert":
      return [{ ...operation, before: replacements.anchor(operation.before), id: replacements.id(operation.id) }];
    case "list/delete": case "list/set":
      return [{ ...operation, id: replacements.id(operation.id) }];
    case "list/move":
      return [{ ...operation, id: replacements.id(operation.id), before: replacements.anchor(operation.before),
        position: replacements.id(operation.position) }];
    case "text/insert": {
      // One insertion for each run of consecutive IDs, each after the one before it.
      // oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
      const characters = [...operation.value];
      const { copyOf, ...plain } = operation;
      let before = replacements.anchor(operation.before), offset = 0;
      return replacements.ranges(operation.id, characters.length).map(({ start, count }) => {
        const copies = copyOf === undefined ? [] : copied(copiedPart(copyOf, offset, count), replacements);
        const part: Operation = { ...plain, before, id: start, value: characters.slice(offset, offset + count).join(""),
          ...(copies.length === 0 ? {} : { copyOf: copies }) };
        before = after(start, count - 1);
        offset += count;
        return part;
      });
    }
    case "text/embed":
      return [{ ...operation, before: replacements.anchor(operation.before), id: replacements.id(operation.id),
        ...(operation.copyOf === undefined ? {} : { copyOf: copied(operation.copyOf, replacements) }) }];
    case "text/delete":
      return [{ ...operation, ranges: operation.ranges.flatMap(({ start, count }) => replacements.ranges(start, count)) }];
    case "text/mark":
      return [{ ...operation, start: replacements.cursor(operation.start), end: replacements.cursor(operation.end) }];
    case "text/block":
      return [{ ...operation, id: replacements.anchor(operation.id) }];
    case "text/set":
      return [{ ...operation, id: replacements.id(operation.id) }];
    default:
      return [operation];
  }
}

/**
 * The operations of the server's run, with the IDs of the `sent` operations wherever both insert the
 * same content in the same order. Content is compared, not order alone: giving a sent ID to other
 * content would turn the writer's later edits onto something it never saw.
 */
export function reuseSentIds(rerun: readonly Operation[], sent: readonly Operation[]): readonly Operation[] {
  const sentPaths = allocationsByPath(sent);
  const replacements = new Map<string, Replacements>();
  for (const [path, made] of allocationsByPath(rerun)) {
    const had = sentPaths.get(path);
    if (had !== undefined) replacements.set(path, replacementsFor(made, had));
  }
  return rerun.flatMap((operation) => {
    const forPath = replacements.get(operation.path);
    return forPath === undefined ? [operation] : rewrite(operation, forPath);
  });
}
