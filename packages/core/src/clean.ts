import { IdList, type ElementId } from "articulated";
import { requireCursor, type Cursor, type CursorRange } from "./cursor.ts";
import { ListState, type SavedIdRange } from "./list.ts";
import { gapRank, InvertedMarkError, type TextMark } from "./marks.ts";
import type { ClientBatch, Operation } from "./runtime.ts";
import type { JsonValue } from "./schema.ts";
import { applyOperations, isStructuredState, type CollectionState } from "./state.ts";
import { TextState } from "./text.ts";

type Id = Readonly<ElementId>;
type States = ReadonlyMap<string, CollectionState>;

/** Counters by bunch: the deleted elements that stay. */
type KeptIds = Map<string, Set<number>>;

export interface CleanOptions {
  /**
   * Cursors and ranges stored outside the document, such as comments in a database: what they name
   * stays known. Those inside the document's own values are found without it.
   */
  readonly keep?: Iterable<Cursor | CursorRange>;
  /** Do nothing unless at least this many deleted ranges of IDs would go. Default 1. */
  readonly minRanges?: number;
}

function isCursor(value: object): value is Cursor {
  if (!("anchor" in value && "bind" in value)) return false;
  try { requireCursor(value); return true; } catch { return false; }
}

/** The element each cursor inside a JSON value names. */
export function* anchorsIn(value: unknown): Iterable<Id> {
  if (typeof value !== "object" || value === null) return;
  if (!isCursor(value)) { for (const each of Object.values(value)) yield* anchorsIn(each); }
  else if (value.anchor !== null) yield value.anchor;
}

/** `ranges` without the deleted elements that are not in `kept`. */
function withoutDeleted(ranges: readonly SavedIdRange[], kept: KeptIds): { readonly ranges: readonly SavedIdRange[]; readonly removed: number } {
  let removed = 0;
  const left = ranges.flatMap((range) => {
    if (!range.isDeleted) return [range];
    const counters = kept.get(range.bunchId), stays: SavedIdRange[] = [];
    if (counters !== undefined) {
      for (let counter = range.startCounter; counter < range.startCounter + range.count; counter++) {
        if (counters.has(counter)) stays.push({ ...range, startCounter: counter, count: 1 });
      }
    }
    if (stays.length < range.count) removed++;
    return stays;
  });
  return { ranges: left, removed };
}

/**
 * The marks on what is left of `old`. Text typed where everything was deleted goes right after the
 * element on its left. So an end among deleted elements becomes the gap right before the next one,
 * and such text stays on the same side of it.
 */
function moveMarks(marks: readonly TextMark[], old: IdList, left: IdList): TextMark[] {
  // Where each element that is left was, in order, to find the next one by binary search.
  const places = Array.from(left.knownIds, (id) => old.knownIds.indexOf(id));
  const move = (cursor: Cursor): Cursor => {
    if (cursor.anchor === null || left.isKnown(cursor.anchor)) return cursor;
    const place = old.knownIds.indexOf(cursor.anchor);
    let low = 0, high = places.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (places[middle]! < place) low = middle + 1; else high = middle;
    }
    return { anchor: low === places.length ? null : left.knownIds.at(low), bind: "right" };
  };
  return marks.map((mark) => ({ ...mark, start: move(mark.start), end: move(mark.end) }))
    .filter(({ start, end }) => gapRank(left, start) < gapRank(left, end));
}

/**
 * `states` without the deleted elements nothing refers to, and how many ranges of them went. What
 * the document shows does not change. Kept are the elements in `keep`, those a cursor in the
 * document's values names, and the original IDs of moved List elements.
 */
export function cleanStates(states: States, keep: Iterable<Id>): { readonly states: Map<string, CollectionState>; readonly removed: number } {
  const kept: KeptIds = new Map();
  const add = ({ bunchId, counter }: Id) => {
    const counters = kept.get(bunchId);
    if (counters === undefined) kept.set(bunchId, new Set([counter])); else counters.add(counter);
  };
  const next = new Map(states), cleanings: (() => void)[] = [];
  let removed = 0;
  const clean = (path: string, ranges: readonly SavedIdRange[], load: (idList: readonly SavedIdRange[]) => CollectionState) => {
    cleanings.push(() => {
      const cleaned = withoutDeleted(ranges, kept);
      if (cleaned.removed === 0) return;
      removed += cleaned.removed;
      next.set(path, load(cleaned.ranges));
    });
  };
  for (const id of keep) add(id);
  for (const [path, state] of states) {
    if (state instanceof TextState) {
      const { marks = [], ...data } = state.save();
      for (const id of anchorsIn([data.embeds, data.blocks, marks.map(({ value }) => value)])) add(id);
      clean(path, data.idList, (idList) => TextState.load({
        ...data, idList, marks: moveMarks(marks, state.idList, IdList.load([...idList])),
      }));
    } else if (state instanceof ListState) {
      const data = state.save();
      for (const id of anchorsIn(data.values)) add(id);
      for (const { id } of data.moves ?? []) add(id);
      clean(path, data.idList, (idList) => ListState.load({ ...data, idList }));
    } else for (const id of anchorsIn(isStructuredState(state) ? state.save() : state)) add(id);
  }
  for (const each of cleanings) each();
  return { states: next, removed };
}

function idListOf(states: States, path: string): IdList | undefined {
  const state = states.get(path);
  return state instanceof ListState || state instanceof TextState ? state.idList : undefined;
}

/** Moves operations made on `old` off the elements that a cleaning dropped from `now`. */
class Mover {
  private readonly now: States;
  private readonly old: States;

  constructor(now: States, old: States) {
    this.now = now;
    this.old = old;
  }

  private gone(path: string, id: Id): boolean {
    return idListOf(this.now, path)?.isKnown(id) === false && idListOf(this.old, path)?.isKnown(id) === true;
  }

  /** The nearest element still known, on the left (-1) or right (1) of one that is gone. */
  private near(path: string, id: Id, step: -1 | 1): Id | null {
    const now = idListOf(this.now, path)!, { knownIds } = idListOf(this.old, path)!;
    for (let at = knownIds.indexOf(id) + step; at >= 0 && at < knownIds.length; at += step) {
      const each = knownIds.at(at);
      if (now.isKnown(each)) return each;
    }
    return null;
  }

  /** What to insert after in place of `id`: what comes right before the next element still there. */
  private place(path: string, id: Id | null): Id | null {
    if (id === null || !this.gone(path, id)) return id;
    const { knownIds } = idListOf(this.now, path)!, next = this.near(path, id, 1);
    const at = (next === null ? knownIds.length : knownIds.indexOf(next)) - 1;
    return at < 0 ? null : knownIds.at(at);
  }

  private cursor(path: string, cursor: Cursor): Cursor {
    const { anchor, bind } = cursor;
    if (anchor === null || !this.gone(path, anchor)) return cursor;
    return { anchor: bind === "left" ? this.place(path, anchor) : this.near(path, anchor, 1), bind };
  }

  /** `value` with the cursors inside it moved, or `value` itself when none had to. */
  value<T extends JsonValue>(value: T): T;
  value(value: JsonValue): JsonValue {
    if (typeof value !== "object" || value === null) return value;
    if (isCursor(value)) {
      const { anchor } = value;
      const path = anchor === null ? undefined : [...this.old.keys()].find((each) => this.gone(each, anchor));
      return path === undefined ? value : this.cursor(path, value);
    }
    let changed = false;
    const move = (each: JsonValue): JsonValue => {
      const moved = this.value(each);
      if (moved !== each) changed = true;
      return moved;
    };
    const moved = Array.isArray(value) ? value.map(move)
      : Object.fromEntries(Object.entries(value).map(([key, each]) => [key, move(each)]));
    return changed ? moved : value;
  }

  /** `operation` moved, itself when it did not have to, or undefined when what it edits is gone. */
  operation(operation: Operation): Operation | undefined {
    const { path } = operation;
    switch (operation.type) {
      case "list/insert": {
        const before = this.place(path, operation.before), value = this.value(operation.value);
        return before === operation.before && value === operation.value ? operation : { ...operation, before, value };
      }
      case "list/move": {
        if (this.gone(path, operation.id)) return undefined;
        const before = this.place(path, operation.before);
        return before === operation.before ? operation : { ...operation, before };
      }
      case "list/delete":
        return this.gone(path, operation.id) ? undefined : operation;
      case "text/insert": {
        const before = this.place(path, operation.before);
        const copyOf = operation.copyOf?.filter((copy) => copy.start === null || this.left(path, copy.start, copy.count).every(({ count }) => count === copy.count));
        if (before === operation.before && copyOf?.length === operation.copyOf?.length) return operation;
        const { copyOf: _, ...insert } = operation;
        return { ...insert, before, ...(copyOf === undefined || copyOf.length === 0 ? {} : { copyOf }) };
      }
      case "text/embed": {
        const before = this.place(path, operation.before), value = this.value(operation.value);
        return before === operation.before && value === operation.value ? operation : { ...operation, before, value };
      }
      case "text/delete": {
        const ranges = operation.ranges.flatMap(({ start, count }) => this.left(path, start, count));
        if (ranges.length === 0) return undefined;
        const same = ranges.length === operation.ranges.length && ranges.every(({ count }, index) => count === operation.ranges[index]!.count);
        return same ? operation : { ...operation, ranges };
      }
      case "text/mark": {
        const start = this.cursor(path, operation.start), end = this.cursor(path, operation.end), value = this.value(operation.value);
        return start === operation.start && end === operation.end && value === operation.value ? operation : { ...operation, start, end, value };
      }
      case "list/set": case "text/set": case "text/block": {
        if (operation.id !== null && this.gone(path, operation.id)) return undefined;
        const value = this.value(operation.value);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same operation with another value: only cursors inside it moved.
        return value === operation.value ? operation : { ...operation, value } as Operation;
      }
      case "value/set": case "map/set": {
        const value = this.value(operation.value);
        return value === operation.value ? operation : { ...operation, value };
      }
      case "map/update": {
        const fields = this.value(operation.fields);
        return fields === operation.fields ? operation : { ...operation, fields };
      }
      default:
        return operation;
    }
  }

  /** The runs of `count` elements from `start` that are not gone. */
  private left(path: string, start: Id, count: number): { readonly start: Id; readonly count: number }[] {
    const runs: { start: Id; count: number }[] = [];
    let open: { start: Id; count: number } | undefined;
    for (let offset = 0; offset < count; offset++) {
      const id = { bunchId: start.bunchId, counter: start.counter + offset };
      if (this.gone(path, id)) { open = undefined; continue; }
      if (open === undefined) runs.push(open = { start: id, count: 1 }); else open.count++;
    }
    return runs;
  }
}

/**
 * Moves a writer's pending batches off the elements that `now`, the server's state after a cleaning,
 * no longer knows. `old` is what the writer saw when it made them. Every batch stays, even without
 * operations, so their sequence numbers have no holes. Batches that need no change are returned as
 * they are.
 */
export function moveBatches<TOperation extends Operation>(
  batches: readonly ClientBatch<TOperation>[], now: States, old: States,
  freeze: (operations: readonly TOperation[]) => readonly TOperation[]
): ClientBatch<TOperation>[] {
  // Later edits can name what earlier ones insert.
  const states = new Map(now), mover = new Mover(states, old);
  return batches.map((batch) => {
    const operations: Operation[] = [];
    for (const operation of batch.operations) {
      const moved = mover.operation(operation);
      if (moved === undefined) continue;
      try { applyOperations(states, [moved]); } catch (error) {
        // Both ends moved to one place: it covers nothing. Replaying reports any other error.
        if (error instanceof InvertedMarkError && moved !== operation) continue;
      }
      operations.push(moved);
    }
    const { action } = batch, args = action === undefined ? undefined : mover.value(action.args);
    const same = operations.length === batch.operations.length && operations.every((operation, index) => operation === batch.operations[index]);
    if (same && args === action?.args) return batch;
    return Object.freeze({
      ...batch,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each is an operation of the batch with other IDs, for the same path.
      operations: same ? batch.operations : freeze(operations as unknown as TOperation[]),
      ...(action === undefined ? {} : { action: Object.freeze({ ...action, args: args! }) }),
    });
  });
}
