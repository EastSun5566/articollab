import { equalsId, type ElementId } from "articulated";
import { historyWriter } from "./history-access.ts";
import { canonicalJson, isJsonObject, jsonEquals } from "./json.ts";
import { ListState, RuntimeList } from "./list.ts";
import { RuntimeMap, type MapState } from "./map.ts";
import { counterDeltas, RuntimeCounter, RuntimeCounterMap, type CounterMapState } from "./counter.ts";
import { attachHistory, clientSchemas, isTransacting, type ClientDocument, type HistoryStep, type Operation, type Value } from "./runtime.ts";
import { CELL, cellTexts, type JsonValue, type SchemaShape } from "./schema.ts";
import type { CollectionState } from "./state.ts";
import { RuntimeText, startSwaps, type EmbedJson, type TextCopyRange, type TextIdRange, TextState } from "./text.ts";
import type { Cursor } from "./cursor.ts";
import { attributeValue, type TextAttributes } from "./marks.ts";

export interface UndoManagerOptions<S extends SchemaShape = SchemaShape> {
  /** Local batches less than this many milliseconds apart form one step. Default 500; 0 never merges. */
  readonly captureTimeout?: number;
  /** The collections whose changes are recorded. Default: all. */
  readonly paths?: readonly (keyof S & string)[];
  /** The most undo steps kept, and the most redo steps; the oldest is dropped beyond it. Default 1000. */
  readonly maxSteps?: number;
}

/** Undo and redo for one writer's own changes. Create it with `createUndoManager`. */
export interface UndoManager {
  /** Reverts the latest step that still has an effect; returns whether anything changed. */
  undo(): boolean;
  /** Reapplies the latest undone step that still has an effect; returns whether anything changed. */
  redo(): boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Makes the next local change start a new step, even within `captureTimeout`, and ends open groups. */
  stopCapturing(): void;
  /**
   * Starts one step that takes every local change until the returned function is called, however far
   * apart. Groups nest; undo, redo, stopCapturing, clear and destroy end them all.
   */
  startGroup(): () => void;
  /** Runs `callback` without recording the local changes it makes, and returns its result. */
  ignore<T>(
    callback: () => T,
    ...mustBeSynchronous: [T] extends [never]
      ? []
      : T extends PromiseLike<unknown>
        ? [never]
        : []
  ): T;
  /** Forgets every step. */
  clear(): void;
  /** Called whenever the undo or redo stack changes. Returns an unsubscribe function. */
  on(event: "change", listener: () => void): () => void;
  /** Stops recording and forgets every step; the document can then get a new manager. */
  destroy(): void;
}

/** What one step changed in one collection: the states around it and the targets it touched. */
interface PathStep {
  readonly before: CollectionState;
  after: CollectionState;
  /** Map keys, List element IDs or Text ID ranges, as the operations named them. */
  readonly keys: Set<string>;
  /** Map keys only updated, not set or deleted, and the fields the updates named. */
  readonly fields: Map<string, Set<string>>;
  readonly ids: Readonly<ElementId>[];
  readonly ranges: TextIdRange[];
  /** Text marks the step set, by their gaps and key. */
  readonly marks: { readonly start: Cursor; readonly end: Cursor; readonly key: string }[];
  /** Paragraph attributes the step set, by the line break that starts the paragraph, or `null`. */
  readonly blocks: { readonly id: Readonly<ElementId> | null; readonly key: string }[];
  /** Text embeds whose value the step set. */
  readonly embeds: Readonly<ElementId>[];
  /** Text elements the step inserted as copies of others, as `moveBlocks()` marks them: `null` for the text start. */
  readonly copies: {
    readonly copy: Readonly<ElementId>;
    readonly source: Readonly<ElementId> | null;
    /** The line break that became the text start in this move. */
    readonly swap?: Readonly<ElementId>;
  }[];
  /**
   * Copies an undo deleted without bringing back what they copy, which was there again: redo
   * leaves them deleted, as it cannot move the text again. With `TEXT_START`, the move went to the
   * top: redo leaves the first paragraph's attributes too.
   */
  readonly kept: Set<string>;
  /** Counter paths: the net amount each key changed, summed over the step's batches ("" for a Counter). */
  readonly deltas: Map<string, bigint>;
  /** For an answered action: whether the server's run did here what the page showed. */
  same?: boolean;
}

/** Local batches recorded together, or one action or undo. */
interface Part {
  paths: Map<string, PathStep>;
  /** When the part was recorded: replacements made since stand for the elements it names. */
  readonly stamp: number;
  /** For an action: `pending` until the server answers, which can run it to another result; then the part holds that result. */
  action?: "pending" | "answered";
  /** Plain counter edits can share a step. Keep it until the last one's answer. */
  lastCounterSeq?: number;
  /** An undo already sent for this step cannot be corrected if a contribution is unknown. */
  unknownCounter?: boolean;
  /**
   * For an action, and for its undo until that is finished: runs the action again. A redo does so
   * while the server's result is not known, as what the page showed may not fit it.
   */
  again?: (() => void) | undefined;
}

/**
 * What one undo reverts, the last part first and each in a batch of its own. Only a group has
 * several: an action is a part by itself, as the server's result replaces it.
 */
interface Step { readonly parts: Part[] }

/** One part being undone or redone. */
interface Travel {
  /** Whether there was anything to revert. */
  wrote?: boolean;
  /** The batch it made, and the part recorded for it, unless ignored or without a net effect. */
  seq?: number;
  part?: Part;
}

/** An undo made before the server answered, with the part that redoes it. */
interface UndoneAction {
  readonly part: Part;
  readonly redo: Part | undefined;
}

interface PendingCounters {
  part: Part;
  readonly shown: Map<string, Map<string, bigint>>;
  /** When this batch reverses counter edits that were still pending. */
  undoOf?: Part;
  /** A redo already sent before this undo was answered. */
  reversedBy?: PendingCounters;
  /** What the original edit and its early undo left on the server before this redo. */
  remainder?: Part;
}

/** One the server answered, whose `undone`, what it did, is not what reverts `part`. */
interface UnfinishedUndo extends UndoneAction { readonly undone: Part }

type Collection =
  | RuntimeList<JsonValue> | RuntimeText | RuntimeMap<JsonValue> | RuntimeCounter | RuntimeCounterMap | Value<JsonValue>;

/** The first paragraph starts here instead of after a line break. */
const TEXT_START = "start";

function idKey(id: Readonly<ElementId>): string {
  return JSON.stringify([id.bunchId, id.counter]);
}

function* idsIn(ranges: readonly TextIdRange[]): IterableIterator<Readonly<ElementId>> {
  for (const range of ranges) {
    for (let offset = 0; offset < range.count; offset++) {
      yield { bunchId: range.start.bunchId, counter: range.start.counter + offset };
    }
  }
}

/** The same elements in the same order, in as few ranges as they fit. */
function joined(ranges: readonly TextIdRange[]): TextIdRange[] {
  const result: TextIdRange[] = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last !== undefined && last.start.bunchId === range.start.bunchId && last.start.counter + last.count === range.start.counter) {
      result[result.length - 1] = { start: last.start, count: last.count + range.count };
    } else result.push(range);
  }
  return result;
}

/**
 * The fields to write to revert an update: each field the step changed, back to its old value or
 * `undefined` for absent, where nothing has changed it since. Undefined when there are none.
 */
function fieldReverts(
  was: JsonValue | undefined, is: JsonValue | undefined, now: JsonValue | undefined, names: ReadonlySet<string>
): Record<string, JsonValue | undefined> | undefined {
  if (!isJsonObject(was) || !isJsonObject(is) || !isJsonObject(now)) return undefined;
  const field = (value: Record<string, unknown>, name: string) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A JSON object's fields are JSON values.
    (Object.hasOwn(value, name) ? value[name] : undefined) as JsonValue | undefined;
  const revert: [string, JsonValue | undefined][] = [];
  for (const name of names) {
    const before = field(was, name), after = field(is, name);
    if (!sameEntry(before, after) && sameEntry(field(now, name), after)) revert.push([name, before]);
  }
  return revert.length === 0 ? undefined : Object.fromEntries(revert);
}

/** Absent and present-but-equal compare as JSON; `undefined` stands for an absent Map key. */
function sameEntry(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  return left === undefined || right === undefined ? left === right : jsonEquals(left, right);
}

/** Undo changes to a moved element one key at a time, keeping later edits to its copy. */
function movedAttributes(was: TextAttributes, is: TextAttributes, now: TextAttributes): TextAttributes {
  if (was === is || jsonEquals(was, is)) return now;
  if (now === is || jsonEquals(now, is)) return was;
  const result: [string, JsonValue][] = [];
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const current = attributeValue(now, key);
    const value = sameEntry(current, attributeValue(is, key)) ? attributeValue(was, key) : current;
    if (value !== undefined) result.push([key, value]);
  }
  return Object.fromEntries(result);
}

/** Keep both ends of a cell run, including the break that starts its empty separator. */
function boundsCellRun(state: TextState, id: Readonly<ElementId>): boolean {
  if (!state.has(id) || state.valueFor(id) !== "\n") return false;
  const cell = (start: Readonly<ElementId> | null) => attributeValue(state.blockAttributesOf(start), CELL);
  return !sameEntry(cell(id), cell(state.blockStartAt(state.indexOf(id))));
}

/** Whether two adjacent Text elements would merge into one code point if inserted together. */
function joinsSurrogates(left: string, right: string): boolean {
  const high = left.charCodeAt(left.length - 1), low = right.charCodeAt(0);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

type MarkWriter = (start: Cursor, end: Cursor, key: string, value: JsonValue | null) => void;

const NO_BLOCK: TextAttributes = Object.freeze({});

/** Gaps around exactly the elements from `first` to `last`: text typed at either edge stays outside. */
function exactly(first: Readonly<ElementId>, last: Readonly<ElementId>): [Cursor, Cursor] {
  return [{ anchor: first, bind: "right" }, { anchor: last, bind: "left" }];
}

/** Sets the marks of consecutive visible elements to `attributes` where their current marks differ. */
function restoreAttributes(
  elements: readonly { readonly id: Readonly<ElementId>; readonly attributes: TextAttributes }[],
  state: TextState, format: MarkWriter
): void {
  const current = elements.map(({ id }) => state.attributesOf(id));
  const keys = new Set([...elements.flatMap(({ attributes }) => Object.keys(attributes)),
    ...current.flatMap((attributes) => Object.keys(attributes))]);
  for (const key of keys) {
    for (let start = 0; start < elements.length;) {
      const wanted = attributeValue(elements[start]!.attributes, key);
      let end = start + 1;
      while (end < elements.length && sameEntry(attributeValue(elements[end]!.attributes, key), wanted)) end++;
      if (current.slice(start, end).some((attributes) => !sameEntry(attributeValue(attributes, key), wanted))) {
        format(...exactly(elements[start]!.id, elements[end - 1]!.id), key, wanted ?? null);
      }
      start = end;
    }
  }
}

/**
 * Records this writer's local batches as undoable steps. Undo and redo write ordinary local batches
 * that revert only what nobody has changed since; see the reference for the exact rules.
 */
export function createUndoManager<S extends SchemaShape>(
  doc: ClientDocument<S>, options: UndoManagerOptions<S> = {}
): UndoManager {
  // Mid-transaction, earlier edits of the open batch already happened and would be recorded wrongly.
  if (isTransacting(doc)) throw new Error("Cannot create an undo manager inside a transaction");
  const captureTimeout = options.captureTimeout ?? 500;
  if (typeof captureTimeout !== "number") throw new TypeError("captureTimeout must be a number");
  if (!(captureTimeout >= 0)) throw new RangeError("captureTimeout must be a non-negative number");
  const maxSteps = options.maxSteps ?? 1000;
  if (typeof maxSteps !== "number") throw new TypeError("maxSteps must be a number");
  if (maxSteps !== Infinity && !(Number.isSafeInteger(maxSteps) && maxSteps > 0)) {
    throw new RangeError("maxSteps must be a positive integer or Infinity");
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every document path holds one runtime collection.
  const collections = doc.state as unknown as Readonly<Record<string, Collection>>;
  const paths = new Set(options.paths ?? Object.keys(collections));
  for (const path of paths) {
    if (!Object.hasOwn(collections, path)) throw new Error(`Unknown document path: ${path}`);
  }

  const definition = clientSchemas.get(doc)!.definition;

  const undoStack: Step[] = [], redoStack: Step[] = [];
  /**
   * Per path, IDs that undo or redo replaced. `elements`: a reinserted element's old ID to the new
   * ones, each with the stamp of when it replaced the old one. `positions`: an old List position to
   * the one that now stands in its place, after a reinsertion or a move back, so earlier steps'
   * move checks still recognize it.
   */
  const elements = new Map<string, Map<string, { readonly id: Readonly<ElementId>; readonly stamp: number }[]>>();
  const positions = new Map<string, Map<string, Readonly<ElementId>>>();
  /** Orders steps and replacements: a replacement stands for an element only in steps recorded before it. */
  let clock = 0;
  /** Per path, copies the undo running now deletes without bringing back what they copy. */
  const keeping = new Map<string, Set<string>>();
  const listeners = new Set<() => void>();
  /** The undo or redo running now, which takes the batch it makes. */
  let traveling: Travel | undefined;
  /** Parts of actions the server has not answered, by batch sequence. */
  const waiting = new Map<number, Part>();
  /** What each unanswered plain batch contributed to its step, before any merging. */
  const counters = new Map<number, PendingCounters>();
  /** Undos made while the server's result of their action, or of another, was not known, by batch sequence. */
  const undoing = new Map<number, UndoneAction>();
  /** Those answered that did not revert exactly the server's result, which is still to be done. */
  const unfinished: UnfinishedUndo[] = [];
  /** Whether steps went away since the last `change` event. */
  let stepsDropped = false;
  let lastEdit = -Infinity, separate = true, destroyed = false;
  /** Open groups, and a token that ends their stale end functions once groups are forced closed. */
  let groupDepth = 0, groupToken = {};
  let ignoring = 0;
  const push = (stack: Step[], step: Step) => {
    stack.push(step);
    if (stack.length > maxSteps) stack.shift();
  };
  /** The next local change starts a new step; open groups end and their end functions do nothing. */
  const endGroups = () => {
    groupDepth = 0;
    groupToken = {};
    separate = true;
  };

  const forget = () => {
    undoStack.length = 0; redoStack.length = 0; unfinished.length = 0;
    for (const map of [elements, positions, waiting, undoing, counters]) map.clear();
  };

  const emit = () => { for (const listener of [...listeners]) listener(); };
  const resolve = (path: string, id: Readonly<ElementId>): Readonly<ElementId> => {
    const map = positions.get(path);
    let resolved = id;
    for (let next = map?.get(idKey(resolved)); next !== undefined; next = map!.get(idKey(resolved))) resolved = next;
    return resolved;
  };
  const replacePosition = (path: string, from: Readonly<ElementId>, to: Readonly<ElementId>) => {
    let map = positions.get(path);
    if (map === undefined) positions.set(path, map = new Map<string, Readonly<ElementId>>());
    map.set(idKey(from), to);
  };
  const replace = (path: string, from: Readonly<ElementId>, to: Readonly<ElementId>) => {
    let map = elements.get(path);
    if (map === undefined) elements.set(path, map = new Map<string, { readonly id: Readonly<ElementId>; readonly stamp: number }[]>());
    const replacements = map.get(idKey(from)) ?? [];
    replacements.push({ id: to, stamp: ++clock });
    map.set(idKey(from), replacements);
  };
  /**
   * What stands for an element in a step stamped `stamp`: the element undo or redo put in its place
   * since, through every replacement. One made before the step does not: an element the step names
   * after it was replaced is the element itself, visible again once a server dropped its deletion.
   * Of several replacements since, the earliest that leads to text still in `now` stands for it, or
   * else the element itself if it is there again, or else the earliest.
   */
  const current = (
    path: string, id: Readonly<ElementId>, stamp: number, now: { has(id: Readonly<ElementId>): boolean }
  ): Readonly<ElementId> => {
    const map = elements.get(path);
    const follow = (from: Readonly<ElementId>): Readonly<ElementId> => {
      let fallback: Readonly<ElementId> | undefined;
      for (const replacement of map?.get(idKey(from)) ?? []) {
        if (replacement.stamp <= stamp) continue;
        const found = follow(replacement.id);
        if (now.has(found)) return found;
        fallback ??= found;
      }
      return now.has(from) ? from : fallback ?? from;
    };
    return follow(id);
  };
  /** For a path, the ID an element stood for in a step stamped `stamp`, before undo or redo replaced it since. */
  const sourceOf = (path: string, stamp: number) => {
    const earlier = new Map<string, Readonly<ElementId>>();
    for (const [old, replacements] of elements.get(path) ?? []) {
      const parsed: unknown = JSON.parse(old);
      if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "number") continue;
      for (const { id, stamp: replaced } of replacements) {
        if (replaced > stamp) earlier.set(idKey(id), { bunchId: parsed[0], counter: parsed[1] });
      }
    }
    return (id: Readonly<ElementId>): Readonly<ElementId> => {
      let found = id;
      for (let previous = earlier.get(idKey(found)); previous !== undefined; previous = earlier.get(idKey(found))) found = previous;
      return found;
    };
  };

  function capture(step: HistoryStep<S>): Map<string, PathStep> {
    const entries = new Map<string, PathStep>();
    for (const operation of step.operations) {
      if (!paths.has(operation.path)) continue;
      let entry = entries.get(operation.path);
      if (entry === undefined) {
        entry = { before: step.before.get(operation.path)!, after: step.after.get(operation.path)!,
          keys: new Set(), fields: new Map(), ids: [], ranges: [], marks: [], blocks: [], embeds: [], copies: [],
          kept: new Set(keeping.get(operation.path)), deltas: new Map() };
        entries.set(operation.path, entry);
      }
      switch (operation.type) {
        case "map/set": case "map/delete": entry.keys.add(operation.key); break;
        case "map/update": {
          const fields = entry.fields.get(operation.key) ?? new Set<string>();
          for (const field of [...Object.keys(operation.fields), ...operation.remove ?? []]) fields.add(field);
          entry.fields.set(operation.key, fields);
          break;
        }
        case "list/insert": case "list/delete": case "list/set": case "list/move": entry.ids.push(operation.id); break;
        // oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
        case "text/insert": entry.ranges.push({ start: operation.id, count: [...operation.value].length }); break;
        case "text/delete": entry.ranges.push(...operation.ranges); break;
        case "text/mark": entry.marks.push({ start: operation.start, end: operation.end, key: operation.key }); break;
        case "text/block": entry.blocks.push({ id: operation.id, key: operation.key }); break;
        case "text/embed": entry.ranges.push({ start: operation.id, count: 1 }); break;
        case "text/set": entry.embeds.push(operation.id); break;
        case "counter/add": entry.keys.add(""); break;
        case "counterMap/add": case "counterMap/delete": entry.keys.add(operation.key); break;
        case "value/set": break;
      }
      if ((operation.type === "text/insert" || operation.type === "text/embed") && operation.copyOf !== undefined) {
        for (const range of operation.copyOf) {
          const swap = range.start === null && operation.type === "text/insert" ? startSwaps.get(operation) : undefined;
          for (let offset = 0; offset < range.count; offset++) {
            const copy = { bunchId: operation.id.bunchId, counter: operation.id.counter + range.offset + offset };
            const source = range.start === null ? null : { bunchId: range.start.bunchId, counter: range.start.counter + offset };
            entry.copies.push(swap === undefined ? { copy, source } : { copy, source, swap });
          }
        }
      }
    }
    // A batch's net effect on a counter is its after state less its before state: additions commute.
    for (const [path, entry] of entries) {
      const collection = collections[path];
      if (collection instanceof RuntimeCounter) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Counter paths keep their total as state.
        entry.deltas.set("", BigInt(entry.after as number) - BigInt(entry.before as number));
      } else if (collection instanceof RuntimeCounterMap) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CounterMap paths keep CounterMapState snapshots.
        const before = entry.before as CounterMapState, after = entry.after as CounterMapState;
        for (const key of entry.keys) entry.deltas.set(key, BigInt(after.get(key)) - BigInt(before.get(key)));
      }
    }
    return entries;
  }

  function merge(into: Part, part: Part): void {
    for (const [path, entry] of part.paths) {
      const existing = into.paths.get(path);
      if (existing === undefined) { into.paths.set(path, entry); continue; }
      existing.after = entry.after;
      for (const key of entry.keys) existing.keys.add(key);
      for (const [key, fields] of entry.fields) {
        const all = existing.fields.get(key) ?? new Set<string>();
        for (const field of fields) all.add(field);
        existing.fields.set(key, all);
      }
      existing.ids.push(...entry.ids);
      existing.ranges.push(...entry.ranges);
      existing.marks.push(...entry.marks);
      existing.blocks.push(...entry.blocks);
      existing.embeds.push(...entry.embeds);
      existing.copies.push(...entry.copies);
      for (const id of entry.kept) existing.kept.add(id);
      for (const [key, delta] of entry.deltas) existing.deltas.set(key, (existing.deltas.get(key) ?? 0n) + delta);
    }
  }

  function rememberCounters(seq: number, part: Part, entries: Map<string, PathStep>): void {
    let shown: PendingCounters["shown"] | undefined;
    for (const [path, entry] of entries) {
      if (entry.deltas.size === 0) continue;
      shown ??= new Map();
      shown.set(path, new Map(entry.deltas));
    }
    if (shown === undefined) return;
    part.lastCounterSeq = seq;
    counters.set(seq, { part, shown });
  }

  /** Include all tracked counter paths, even when the resolver sent an addition to another path. */
  function addCounters(into: Part, entries: Map<string, PathStep>): void {
    for (const [path, entry] of entries) {
      if (entry.deltas.size === 0) continue;
      const existing = into.paths.get(path);
      if (existing === undefined) into.paths.set(path, { ...entry, deltas: new Map(entry.deltas) });
      else for (const [key, delta] of entry.deltas) existing.deltas.set(key, (existing.deltas.get(key) ?? 0n) + delta);
    }
  }

  /** Replace just this batch's contribution. Even an unchanged reset can remove a different total. */
  function settleCounters(seq: number, committed?: HistoryStep<S>, transformed = false): void {
    const pending = counters.get(seq);
    if (pending === undefined) return;
    counters.delete(seq);
    const { part, shown, undoOf, reversedBy, remainder } = pending;
    if (committed === undefined) part.unknownCounter = true;
    if (committed === undefined || transformed || committed.operations.some((op) => op.type === "counterMap/delete")) {
      for (const [path, deltas] of shown) {
        const total = part.paths.get(path)!.deltas;
        for (const [key, delta] of deltas) total.set(key, total.get(key)! - delta);
      }
      if (committed !== undefined) addCounters(part, capture(committed));
    }
    // An unchanged redo cancels the early undo. The next undo must reverse the net of all three.
    // A rewritten or refused redo stands on its own, so the earlier undo still needs its correction.
    if (remainder !== undefined && committed !== undefined) {
      if (transformed) unfinished.push({ part: remainder, undone: { paths: new Map(), stamp: part.stamp }, redo: undefined });
      else addCounters(part, remainder.paths);
    }
    // The undo went out before we knew the original amount. Correct only an undo accepted as sent.
    // Never retry a refused undo or guess what a missing commit did.
    if (undoOf !== undefined && !undoOf.unknownCounter && committed !== undefined && !transformed) {
      const rest: Part = { paths: new Map(), stamp: undoOf.stamp };
      addCounters(rest, undoOf.paths);
      addCounters(rest, part.paths);
      if (reverts(rest).length > 0) {
        if (reversedBy !== undefined) {
          delete reversedBy.undoOf;
          reversedBy.remainder = rest;
        } else unfinished.push({ part: rest, undone: { paths: new Map(), stamp: part.stamp }, redo: part });
      }
    }
    if (part.lastCounterSeq !== seq) return;
    delete part.lastCounterSeq;
    for (const [path, { deltas }] of part.paths) {
      if (deltas.size > 0 && [...deltas.values()].every((delta) => delta === 0n)) part.paths.delete(path);
    }
    if (part.paths.size === 0) dropEmpty();
  }

  function record(local: HistoryStep<S>): void {
    const { batch: { seq, action }, again } = local;
    if (traveling !== undefined) { traveling.seq = seq; traveling.wrote = true; }
    if (ignoring > 0) return;
    const entries = capture(local);
    if (entries.size === 0) return;
    const part: Part = { paths: entries, stamp: ++clock };
    if (action !== undefined) {
      part.action = "pending";
      part.again = again;
      waiting.set(seq, part);
    // A batch whose effects cancel out, such as inserting and deleting one element, is no step.
    } else if (reverts(part).length === 0) return;
    if (traveling !== undefined) {
      if (action === undefined) rememberCounters(seq, part, entries);
      traveling.part = part;
      return;
    }
    redoStack.length = 0;
    const now = Date.now();
    const top = undoStack.at(-1);
    let target = part;
    // Within a group every change joins its step; otherwise only plain edits within captureTimeout do.
    if (top === undefined || separate || (groupDepth === 0 && (action !== undefined || now - lastEdit >= captureTimeout))) {
      push(undoStack, { parts: [part] });
    } else {
      const last = top.parts.at(-1)!;
      if (action === undefined && last.action === undefined) { merge(last, part); target = last; }
      else top.parts.push(part);
    }
    if (action === undefined) rememberCounters(seq, target, entries);
    lastEdit = now;
    separate = action !== undefined && groupDepth === 0;
    emit();
  }

  /** Makes `part` revert what the server committed for its batch. */
  function amend(part: Part, committed: HistoryStep<S>, transformed: boolean): void {
    const entries = capture(committed);
    if (transformed) {
      // Commits do not say what was moved: that is known only for the copies the server kept.
      for (const [path, entry] of entries) {
        const sent = part.paths.get(path), before = entry.before, after = entry.after;
        if (sent === undefined || sent.copies.length === 0 || !(collections[path] instanceof RuntimeText)) continue;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text paths keep TextState snapshots.
        const was = before as TextState, is = after as TextState;
        // An action can change on another path. Keep intermediate copies too when all
        // moves on this path survived, so a second move can follow the first.
        entry.same = sameEffect(path, sent, entry, committed);
        if (entry.same) {
          entry.copies.push(...sent.copies);
          continue;
        }
        entry.copies.push(...sent.copies.filter(({ copy, source }) =>
          !was.has(copy) && is.has(copy) && (source === null || (was.has(source) && !is.has(source)))));
      }
    }
    for (const [path, entry] of entries) for (const id of part.paths.get(path)?.kept ?? []) entry.kept.add(id);
    part.paths = entries;
  }

  /** Whether the server's run did the same to a path as the page's: the same operations, which replaced the same. */
  function sameEffect(path: string, page: PathStep | undefined, entry: PathStep, { batch, operations }: HistoryStep<S>): boolean {
    if (page === undefined) return false;
    if (operations !== batch.operations) {
      // Commits do not say what was moved, and can delete one run of elements in several ranges.
      const on = (all: readonly Operation[]) => all.filter((operation) => operation.path === path)
        .map((operation) => ({ ...operation, copyOf: null, ...operation.type === "text/delete" ? { ranges: joined(operation.ranges) } : {} }));
      if (!jsonEquals(on(operations), on(batch.operations))) return false;
    }
    if (page.before === entry.before) return true;
    const collection = collections[path];
    /* oxlint-disable typescript/no-unsafe-type-assertion -- Each path keeps its collection's snapshots. */
    if (collection instanceof RuntimeList) {
      const was = page.before as ListState<JsonValue>, is = entry.before as ListState<JsonValue>;
      return !entry.ids.some((id) => was.has(id) && is.has(id) &&
        (!jsonEquals(was.valueFor(id), is.valueFor(id)) || !equalsId(was.positionFor(id), is.positionFor(id))));
    }
    if (collection instanceof RuntimeText) {
      const was = page.before as TextState, is = entry.before as TextState, after = entry.after as TextState;
      const differ = (id: Readonly<ElementId>) => was.has(id) && is.has(id) && (!jsonEquals(was.attributesOf(id), is.attributesOf(id)) ||
        !jsonEquals(was.blockAttributesOf(id), is.blockAttributesOf(id)) || !jsonEquals(was.embedOf(id)?.value ?? null, is.embedOf(id)?.value ?? null));
      /** Whether a new mark covers text the page did not have, or that had other marks there. */
      const covers = ({ start, end }: PathStep["marks"][number]) => {
        const last = end.anchor === null ? after.knownLength - 1 : after.knownIndexOf(end.anchor);
        for (let index = start.anchor === null ? 0 : after.knownIndexOf(start.anchor); index <= last; index++) {
          const id = after.knownIdAt(index);
          if (is.has(id) && (!was.has(id) || differ(id))) return true;
        }
        return false;
      };
      return ![...idsIn(entry.ranges), ...entry.embeds].some(differ) &&
        !entry.blocks.some(({ id }) => id === null ? !jsonEquals(was.blockAttributesOf(null), is.blockAttributesOf(null)) : differ(id)) &&
        !entry.marks.some(covers);
    }
    if (collection instanceof RuntimeMap) {
      const was = page.before as MapState<JsonValue>, is = entry.before as MapState<JsonValue>;
      return ![...entry.keys, ...entry.fields.keys()].some((key) => !sameEntry(was.get(key), is.get(key)));
    }
    return collection instanceof RuntimeCounter || collection instanceof RuntimeCounterMap || jsonEquals(page.before, entry.before);
    /* oxlint-enable typescript/no-unsafe-type-assertion */
  }

  /** Drops steps that hold nothing any more, as after the server refused their action. */
  function dropEmpty(): void {
    for (const stack of [undoStack, redoStack]) {
      for (let index = stack.length - 1; index >= 0; index--) {
        if (stack[index]!.parts.some((part) => part.paths.size > 0)) continue;
        stack.splice(index, 1);
        stepsDropped = true;
      }
    }
  }

  function unknown(seq: number): void {
    settleCounters(seq);
    const action = waiting.get(seq), undo = undoing.get(seq);
    if (action === undefined && undo === undefined) return;
    if (action !== undefined) {
      waiting.delete(seq);
      action.action = "answered";
      action.paths.clear();
      // Its undo could still be waiting for an answer. There is no known result to correct it against.
      for (const [id, pending] of undoing) {
        if (pending.part !== action) continue;
        if (pending.redo !== undefined) { pending.redo.paths.clear(); pending.redo.again = undefined; }
        undoing.delete(id);
      }
    }
    if (undo !== undefined) {
      undoing.delete(seq);
      if (undo.redo !== undefined) { undo.redo.paths.clear(); undo.redo.again = undefined; }
    }
    dropEmpty();
  }

  function answered(committed: HistoryStep<S>, transformed: boolean): void {
    const { seq } = committed.batch;
    settleCounters(seq, committed, transformed);
    const part = waiting.get(seq), undo = undoing.get(seq);
    if (part !== undefined) {
      waiting.delete(seq);
      const shown = part.paths;
      amend(part, committed, transformed);
      part.action = "answered";
      for (const [path, entry] of part.paths) entry.same ??= sameEffect(path, shown.get(path), entry, committed);
      dropEmpty();
    } else if (undo !== undefined) {
      undoing.delete(seq);
      if (undo.redo !== undefined) amend(undo.redo, committed, transformed);
      // It reverted what the page showed, which can differ from the server's result.
      const undone = remaining(undo, committed);
      if (undone !== undefined) unfinished.push({ ...undo, undone });
      else if (undo.redo !== undefined) undo.redo.again = undefined;
    }
  }

  /** Forgets the replacements an undo made with elements the server did not take: what they replaced stands for itself again. */
  function forgetRefused({ batch, after }: HistoryStep<S>): void {
    for (const operation of batch.operations) {
      if (operation.type !== "list/insert" && operation.type !== "list/move" && operation.type !== "text/insert" && operation.type !== "text/embed") continue;
      const { path } = operation, start = operation.type === "list/move" ? operation.position : operation.id;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- List and Text operations are on List and Text paths.
      const state = after.get(path) as ListState<JsonValue> | TextState;
      if (state.knows(start)) continue;
      // oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
      const end = start.counter + (operation.type === "text/insert" ? [...operation.value].length : 1);
      forgetReplacements(path, (id) => id.bunchId === start.bunchId && id.counter >= start.counter && id.counter < end);
    }
  }

  /**
   * Forgets the replacements an undo made that is about to be taken back: what they replaced comes
   * back at its own place. One deleted since, as by a later undo or redo, is not taken back: it
   * still stands for what it replaced, which stays deleted too.
   */
  function forgetInserted(undone: Part, part: Part): void {
    for (const [path, { before, after, ids, ranges }] of undone.paths) {
      const collection = collections[path];
      if (!(collection instanceof RuntimeList || collection instanceof RuntimeText)) continue;
      /* oxlint-disable typescript/no-unsafe-type-assertion -- List and Text paths keep their own snapshots. */
      const from = before as ListState<JsonValue> | TextState, to = after as ListState<JsonValue> | TextState;
      /* oxlint-enable typescript/no-unsafe-type-assertion */
      const now = collection.state, back = new Set<string>(), gone = new Set<string>();
      for (const id of [...ids, ...idsIn(ranges)]) {
        if (!from.has(id) && to.has(id)) (now.has(current(path, id, undone.stamp, now)) ? back : gone).add(idKey(id));
      }
      const did = part.paths.get(path);
      if (did !== undefined && gone.size > 0) {
        for (const id of [...did.ids, ...idsIn(did.ranges)]) {
          if (gone.has(idKey(current(path, id, part.stamp, to)))) did.kept.add(idKey(id));
        }
      }
      if (back.size > 0) forgetReplacements(path, (id) => back.has(idKey(id)));
    }
  }

  function forgetReplacements(path: string, gone: (id: Readonly<ElementId>) => boolean): void {
    for (const [old, replacements] of elements.get(path) ?? []) {
      elements.get(path)!.set(old, replacements.filter(({ id }) => !gone(id)));
    }
    for (const [old, id] of positions.get(path) ?? []) if (gone(id)) positions.get(path)!.delete(old);
  }

  /**
   * Whether an earlier undo that is still to be finished wrote this Map entry, or Value: an undo that
   * replaced it then went on from there, and nothing of another writer's is to be given back.
   */
  function wroteByUndo(path: string, key: string, entry: JsonValue | undefined): boolean {
    return unfinished.some(({ undone }) => {
      const wrote = undone.paths.get(path);
      if (wrote === undefined) return false;
      /* oxlint-disable typescript/no-unsafe-type-assertion -- Map paths keep MapState snapshots, Value paths their JSON value. */
      if (!(collections[path] instanceof RuntimeMap)) return jsonEquals(wrote.after, entry);
      return (wrote.keys.has(key) || wrote.fields.has(key)) && sameEntry((wrote.after as MapState<JsonValue>).get(key), entry);
      /* oxlint-enable typescript/no-unsafe-type-assertion */
    });
  }

  /**
   * What the server committed for the undo of an action, or undefined when that was exactly right.
   * Judged by the server's states, as the page can show other pending edits. Takes what the undo
   * did revert out of both: a redo since can have written an equal value, which must stay.
   */
  function remaining({ part, redo }: UndoneAction, undo: HistoryStep<S>): Part | undefined {
    forgetRefused(undo);
    const undone: Part = { paths: capture(undo), stamp: redo?.stamp ?? ++clock };
    for (const [path, entry] of redo?.paths ?? []) undone.paths.get(path)?.copies.splice(0, Infinity, ...entry.copies);
    for (const [path, did] of [...part.paths]) {
      const collection = collections[path]!, reverted = undone.paths.get(path);
      if (reverted === undefined) continue;
      const drop = () => { part.paths.delete(path); undone.paths.delete(path); };
      if (collection instanceof RuntimeCounter || collection instanceof RuntimeCounterMap) {
        for (const [key, delta] of reverted.deltas) did.deltas.set(key, (did.deltas.get(key) ?? 0n) + delta);
        undone.paths.delete(path);
      } else if (collection instanceof RuntimeMap) {
        /* oxlint-disable typescript/no-unsafe-type-assertion -- Map paths keep MapState snapshots. */
        const before = did.before as MapState<JsonValue>, after = did.after as MapState<JsonValue>;
        const from = reverted.before as MapState<JsonValue>, to = reverted.after as MapState<JsonValue>;
        /* oxlint-enable typescript/no-unsafe-type-assertion */
        for (const key of new Set([...did.keys, ...did.fields.keys()])) {
          if (!sameEntry(to.get(key), before.get(key)) ||
            !(sameEntry(from.get(key), after.get(key)) || wroteByUndo(path, key, from.get(key)))) continue;
          for (const { keys, fields } of [did, reverted]) { keys.delete(key); fields.delete(key); }
        }
      } else if (collection instanceof RuntimeList || collection instanceof RuntimeText) {
        // With the same effect, the undo named the right elements; it can only have missed some.
        if (did.same && reverts({ ...part, paths: new Map([[path, did]]) }, undo.after).length === 0) drop();
        else dropReverted(path, did, reverted, part.stamp, undo);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Value paths keep their JSON value as state.
      } else if (jsonEquals(reverted.after, did.before) && (jsonEquals(reverted.before, did.after) || wroteByUndo(path, "", reverted.before as JsonValue))) drop();
    }
    return reverts(undone, undo.after).length > 0 || reverts(part, undo.after).length > 0 ? undone : undefined;
  }

  /**
   * Takes the elements `undone` put back as they were, or took away again, out of it and of `did`,
   * so that they are not undone twice: that would lose what the writer has changed in them since.
   */
  function dropReverted(path: string, did: PathStep, undone: PathStep, stamp: number, { operations }: HistoryStep<S>): void {
    // Where moved text belongs is not told by its elements alone.
    if (did.copies.length > 0 || undone.copies.length > 0) return;
    /* oxlint-disable typescript/no-unsafe-type-assertion -- List and Text paths keep their own snapshots. */
    const before = did.before as ListState<JsonValue> | TextState, after = did.after as ListState<JsonValue> | TextState;
    const from = undone.before as ListState<JsonValue> | TextState, to = undone.after as ListState<JsonValue> | TextState;
    /* oxlint-enable typescript/no-unsafe-type-assertion */
    const anchors = new Map(operations.flatMap((operation) =>
      operation.type === "list/insert" && operation.path === path ? [[idKey(operation.id), operation.before] as const] : []));
    const restored = (id: Readonly<ElementId>, back: Readonly<ElementId>): boolean => {
      if (!jsonEquals(before.valueFor(id), to.valueFor(back))) return false;
      if (before instanceof ListState) {
        const anchor = anchors.get(idKey(back));
        return anchor !== undefined && anchor !== null && equalsId(anchor, before.positionFor(id));
      }
      if (!(to instanceof TextState)) return false;
      const was = before.embedOf(id), is = to.embedOf(back);
      return jsonEquals(before.attributesOf(id), to.attributesOf(back)) && jsonEquals(before.blockAttributesOf(id), to.blockAttributesOf(back)) &&
        was?.key === is?.key && jsonEquals(was?.value, is?.value);
    };
    const done = new Set<string>();
    for (const id of [...did.ids, ...idsIn(did.ranges)]) {
      const was = before.has(id), is = after.has(id);
      if (!was && from.has(id) && !to.has(id)) done.add(idKey(id));
      if (!was || is) continue;
      const back = current(path, id, stamp, to);
      if (!from.has(back) && to.has(back) && restored(id, back)) done.add(idKey(id)).add(idKey(back));
    }
    for (const { ids, ranges } of [did, undone]) {
      ids.splice(0, Infinity, ...ids.filter((id) => !done.has(idKey(id))));
      ranges.splice(0, Infinity, ...[...idsIn(ranges)].filter((id) => !done.has(idKey(id))).map((start) => ({ start, count: 1 })));
    }
  }

  /**
   * Undoes again, from the server's result, each action whose undo did not revert exactly that: takes
   * back what the first undo did wrong, then reverts what it missed. It waits until the server has
   * answered every action and undo, as what the page shows for one can hide the result of another.
   */
  function finishUndos(): void {
    while (unfinished.length > 0 && waiting.size === 0 && undoing.size === 0 && doc.replayConflict === null) {
      const { part, undone, redo } = unfinished.shift()!, trip: Travel = {};
      forgetInserted(undone, part);
      try {
        revertParts([undone, part], trip);
      } catch (error) {
        // Its batch was made, and a listener threw.
        if (trip.seq !== undefined) throw error;
        // A payload schema refused a write: the action can be undone by hand.
        push(undoStack, { parts: [part] });
        stepsDropped = true;
      } finally {
        if (redo !== undefined) {
          redo.again = undefined;
          // One redo brings back what both undos took; none does once the writer redid it or went on.
          const step = redoStack.find(({ parts }) => parts.includes(redo));
          if (step !== undefined && trip.part !== undefined && trip.seq !== undefined) {
            if (part.action === undefined) {
              // Redo the net amount in one batch, even if an offline undo needed a correction.
              merge(redo, trip.part);
              const pending = counters.get(trip.seq);
              if (pending !== undefined) {
                pending.part = redo;
                redo.lastCounterSeq = trip.seq;
              }
            } else step.parts.splice(step.parts.indexOf(redo) + 1, 0, trip.part);
          }
        }
        dropEmpty();
      }
    }
  }

  attachHistory(doc, {
    local: record, answered, unknown,
    received(editable) {
      if (editable) finishUndos();
      if (!stepsDropped) return;
      stepsDropped = false;
      emit();
    },
  });

  /** The writes that revert `part` where nothing has changed it since, against current state or `states`. */
  function reverts(step: Part, states?: ReadonlyMap<string, CollectionState>): (() => void)[] {
    const writes: (() => void)[] = [];
    for (const [path, entry] of step.paths) {
      const collection = collections[path]!;
      const state = states?.get(path);
      if (collection instanceof RuntimeList) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- List paths keep ListState snapshots.
        writes.push(...listReverts(path, collection, entry, step.stamp, state as ListState<JsonValue> | undefined));
      } else if (collection instanceof RuntimeText) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text paths keep TextState snapshots.
        writes.push(...textReverts(path, collection, entry, step.stamp, state as TextState | undefined));
      } else if (collection instanceof RuntimeCounter) {
        // Additions commute, so the inverse applies whatever other writers added since.
        const delta = entry.deltas.get("") ?? 0n;
        if (delta !== 0n) writes.push(() => {
          for (const part of counterDeltas(collection.value, -delta, path)) collection.add(part);
        });
      } else if (collection instanceof RuntimeCounterMap) {
        for (const [key, delta] of entry.deltas) {
          if (delta !== 0n) writes.push(() => {
            for (const part of counterDeltas(collection.get(key), -delta, `${path}/${key}`)) collection.add(key, part);
          });
        }
      } else if (collection instanceof RuntimeMap) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Map paths keep MapState snapshots.
        const before = entry.before as MapState<JsonValue>, after = entry.after as MapState<JsonValue>;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- As above.
        const now = state === undefined ? collection : state as MapState<JsonValue>;
        for (const key of entry.keys) {
          const was = before.get(key), is = after.get(key);
          if (sameEntry(was, is) || !sameEntry(now.get(key), is)) continue;
          writes.push(was === undefined ? () => { collection.delete(key); } : () => { collection.set(key, was); });
        }
        for (const [key, names] of entry.fields) {
          // A key the step also set or deleted is reverted whole, above.
          if (entry.keys.has(key)) continue;
          const revert = fieldReverts(before.get(key), after.get(key), now.get(key), names);
          if (revert === undefined) continue;
          // Reverting some fields can leave a value its schema refuses, given other writers' changes.
          if (!collection.accepts(key, revert)) continue;
          writes.push(() => { collection.update(key, revert); });
        }
      } else {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Value paths keep their JSON value as state.
        const was = entry.before as JsonValue, is = entry.after as JsonValue, now = states === undefined ? collection.value : state as JsonValue;
        if (!jsonEquals(was, is) && jsonEquals(now, is)) writes.push(() => { collection.set(was); });
      }
    }
    return writes;
  }

  function listReverts(path: string, list: RuntimeList<JsonValue>, entry: PathStep, stamp: number, now = list.state): (() => void)[] {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- List paths keep ListState snapshots.
    const before = entry.before as ListState<JsonValue>, after = entry.after as ListState<JsonValue>;
    const writer = list[historyWriter]();
    const writes: (() => void)[] = [], seen = new Set<string>();
    for (const id of entry.ids) {
      if (seen.has(idKey(id))) continue;
      seen.add(idKey(id));
      const target = current(path, id, stamp, now), was = before.has(id), is = after.has(id);
      if (!was && is) {
        if (now.has(target)) writes.push(() => { writer.delete(target); });
      } else if (was && !is) {
        // Reinsert at its old place: right after its last position, which is a known tombstone.
        const anchor = before.positionFor(id), value = before.valueFor(id);
        if (!now.has(target) && now.knows(anchor) && !entry.kept.has(idKey(id))) {
          writes.push(() => {
            const inserted = writer.insertAfter(anchor, value);
            // The new element stands for the old one and, for move checks, for its old position.
            replace(path, target, inserted);
            replacePosition(path, anchor, inserted);
          });
        }
      } else if (was && is && now.has(target)) {
        const value = before.valueFor(id), changed = after.valueFor(id);
        if (!jsonEquals(value, changed) && jsonEquals(now.valueFor(target), changed)) {
          writes.push(() => { writer.set(target, value); });
        }
        const from = before.positionFor(id), to = after.positionFor(id);
        if (!equalsId(from, to) && equalsId(now.positionFor(target), resolve(path, to)) && now.knows(from)) {
          // The new position, right after `from`, stands for it in earlier steps' move checks.
          writes.push(() => { replacePosition(path, from, writer.moveAfter(target, from)); });
        }
      }
    }
    return writes;
  }

  /** Leave the boundaries of each run in place so that other writers' text stays in its cell. */
  function keepingCells(path: string, entry: PathStep, stamp: number, now: TextState): PathStep {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text paths keep TextState snapshots.
    const after = entry.after as TextState;
    const kept = new Set<string>();
    for (const id of idsIn(entry.ranges)) {
      if (after.has(id) && boundsCellRun(now, current(path, id, stamp, now))) kept.add(idKey(id));
    }
    if (kept.size === 0) return entry;
    return {
      ...entry,
      ranges: joined([...idsIn(entry.ranges)].filter((id) => !kept.has(idKey(id))).map((start) => ({ start, count: 1 }))),
      blocks: entry.blocks.filter(({ id }) => id === null || !kept.has(idKey(id))),
    };
  }

  function textReverts(path: string, text: RuntimeText, entry: PathStep, stamp: number, now = text.state): (() => void)[] {
    if (cellTexts.has(definition[path]!)) entry = keepingCells(path, entry, stamp, now);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text paths keep TextState snapshots.
    const before = entry.before as TextState, after = entry.after as TextState;
    const writer = text[historyWriter]();
    // A step that moved text is taken back as a move: what it moved comes back as a copy of where
    // the text is now, as it reads now, with the text typed in it since.
    const copies = new Map<string, Readonly<ElementId> | null>();
    // Undo or redo since this step can have given a copy a new ID.
    const copiedTo = new Map<string, { copy: Readonly<ElementId>; target: Readonly<ElementId> }>();
    // Within a step, a copy of a copy copies what the step started from. A copy the step deleted
    // again, or of what the step typed, moved nothing: what it copies the step deleted or typed.
    // Each swap gives the next move a different first paragraph. Follow these
    // swaps just like copies of characters, so only the original start maps to null.
    const stepCopies = new Map<string, Readonly<ElementId> | null>();
    let startSource: Readonly<ElementId> | null = null;
    for (const { copy, source, swap } of entry.copies) {
      stepCopies.set(idKey(copy), source ?? startSource);
      if (swap !== undefined) startSource = swap;
    }
    const origin = (source: Readonly<ElementId> | null) => {
      for (let steps = stepCopies.size; source !== null && stepCopies.has(idKey(source)) && steps > 0; steps--) source = stepCopies.get(idKey(source))!;
      return source;
    };
    const sources = new Set<string>(), copiedAny = new Set<string>();
    // Copies the step deleted again, by where they are now, with what they copy: that comes back.
    const deadCopies = new Map<string, Readonly<ElementId>>();
    let starts = 0, stepStarts = 0;
    let startCopy: Readonly<ElementId> | undefined, startId: Readonly<ElementId> | undefined;
    // What the step moved, and whether its new line break came before it, as moved from the top.
    const moved: Readonly<ElementId>[] = [];
    let startFirst = false;
    // Text a redo leaves where its undo put it: the undo's copies of it stay too.
    const keptCopies = new Set<string>();
    for (const { copy } of entry.copies) {
      const source = origin(copy);
      if (source !== null && entry.kept.has(idKey(source))) { keptCopies.add(idKey(copy)); continue; }
      if (source !== null) copiedAny.add(idKey(source));
      if (!after.has(copy) && source !== null && before.has(source)) deadCopies.set(idKey(current(path, copy, stamp, now)), source);
      if (!after.has(copy) || (source !== null && !before.has(source))) continue;
      if (source !== null) {
        sources.add(idKey(source));
        moved.push(source);
      } else {
        stepStarts++;
        startId = copy;
        startFirst = moved.length === 0;
      }
      const target = current(path, copy, stamp, now);
      if (!now.has(target)) continue;
      copies.set(idKey(target), source);
      if (source === null) { starts++; startCopy = target; } else copiedTo.set(idKey(source), { copy, target });
    }
    // Moved to or from the top, the line break the move deleted without copying it took the text
    // start's place: it comes back in place of the new line break.
    const originalStart = origin(startSource);
    let stepTakerId: Readonly<ElementId> | undefined;
    if (stepStarts === 1) {
      if (originalStart !== null && before.has(originalStart)) stepTakerId = originalStart;
      else {
        // Undo-generated copies only have the wire metadata. Find the deleted
        // line break adjacent to the moved text among the other deletions.
        const uncopied = new Map<string, Readonly<ElementId>>();
        for (const id of idsIn(entry.ranges)) {
          if (before.has(id) && !after.has(id) && !copiedAny.has(idKey(id))) uncopied.set(idKey(id), id);
        }
        stepTakerId = before.swapTaker([...uncopied.values()], moved, startFirst);
      }
    }
    const stepTaker = stepTakerId === undefined ? undefined : idKey(stepTakerId);
    // With the new line break deleted since, the line break it replaced stays deleted too.
    const taker = starts === 1 ? stepTaker : undefined;
    // Moved to the top, the new line break starts the old first paragraph, which did not move: the
    // line break it replaced started the moved text.
    let toTop = false;
    if (stepTaker !== undefined) {
      for (let index = before.knownIndexOf(stepTakerId!) + 1; index < before.knownLength; index++) {
        const id = before.knownIdAt(index);
        if (!before.has(id)) continue;
        toTop = sources.has(idKey(id));
        break;
      }
    }
    // Typing at a swapped boundary stays put if the first paragraph stayed
    // there. With several moves, the old and new first paragraphs can both move.
    const stayedFirst = (first: TextState, other: TextState, boundary: Readonly<ElementId>) =>
      first.length === 0 || (other.has(first.idAt(0)) && other.indexOf(first.idAt(0)) > other.indexOf(boundary));
    // A line break the step deleted that does not come back as a copy, before a paragraph whose
    // copy goes back: a move since swapped its copy with the text start. With that copy first now,
    // the line break comes back in place of the text start; otherwise in place of the line break
    // that starts the copy's paragraph now, which goes with it.
    let swappedAway: string | undefined;
    const adopted = new Map<string, Readonly<ElementId>>();
    if (copiedTo.size > 0) {
      for (const id of idsIn(entry.ranges)) {
        if (!before.has(id) || after.has(id) || before.valueFor(id) !== "\n" || copiedTo.has(idKey(id)) || adopted.has(idKey(id))) continue;
        let next: Readonly<ElementId> | undefined;
        for (let index = before.knownIndexOf(id) + 1; index < before.knownLength && next === undefined; index++) {
          if (before.has(before.knownIdAt(index))) next = before.knownIdAt(index);
        }
        const copy = next === undefined ? undefined : copiedTo.get(idKey(next))?.target;
        if (copy === undefined) continue;
        let left: Readonly<ElementId> | undefined;
        for (let index = now.knownIndexOf(copy) - 1; index >= 0 && left === undefined; index--) {
          if (now.has(now.knownIdAt(index))) left = now.knownIdAt(index);
        }
        if (left === undefined) {
          if (taker === undefined && swappedAway === undefined) swappedAway = idKey(id);
        } else if (idKey(id) !== taker && now.valueFor(left) === "\n" && !copies.has(idKey(left)) &&
          ![...adopted.values()].some((other) => equalsId(other, left))) {
          adopted.set(idKey(id), left);
        }
      }
    }
    const inserted: Readonly<ElementId>[] = [];
    const deleted: {
      index: number; target: Readonly<ElementId>; value: string; attributes: TextAttributes; block: TextAttributes;
      embed: { readonly key: string; readonly value: EmbedJson } | undefined;
      /** What the element comes back as a copy of: its copy, `null` for the text start, or nothing. */
      copyOf: Readonly<ElementId> | null | undefined;
    }[] = [];
    const seen = new Set<string>();
    for (const id of idsIn(entry.ranges)) {
      if (seen.has(idKey(id))) continue;
      seen.add(idKey(id));
      const target = current(path, id, stamp, now), was = before.has(id), is = after.has(id);
      if (!was && is && now.has(target)) { if (!keptCopies.has(idKey(id))) inserted.push(target); }
      else if (was && !is && !now.has(target) && now.knows(target) && !entry.kept.has(idKey(id))) {
        const destination = copiedTo.get(idKey(id));
        const copy = destination?.target ?? adopted.get(idKey(id));
        // Moved, and its copy deleted since: it stays deleted.
        if (copy === undefined && idKey(id) !== swappedAway && (sources.has(idKey(id)) || (idKey(id) === stepTaker && taker === undefined))) continue;
        const value = before.valueFor(id);
        const swapped = idKey(id) === taker || idKey(id) === swappedAway;
        let attributes = before.attributesOf(id), embed = before.embedOf(id);
        let block = value === "\n" ? before.blockAttributesOf(id) : NO_BLOCK;
        if (destination !== undefined) {
          // Compare the same element before the move, at the end of the step and now.
          attributes = movedAttributes(attributes, after.attributesOf(destination.copy), now.attributesOf(destination.target));
          if (value === "\n") block = movedAttributes(block, after.blockAttributesOf(destination.copy), now.blockAttributesOf(destination.target));
          if (embed !== undefined) {
            const latest = now.embedOf(destination.target);
            if (!sameEntry(after.embedOf(destination.copy)?.value, latest?.value)) embed = latest;
          }
        } else if (copy !== undefined) {
          // A later move supplied this break. Its formatting belongs to that move.
          attributes = now.attributesOf(copy);
          block = now.blockAttributesOf(copy);
        } else if (idKey(id) === taker) {
          block = movedAttributes(block, after.blockAttributesOf(null), now.blockAttributesOf(null));
        } else if (swapped) block = now.blockAttributesOf(null);
        deleted.push({ index: now.knownIndexOf(target), target, value, attributes, block, embed, copyOf: copy ?? (swapped ? null : undefined) });
      }
    }
    // Text typed in the moved paragraphs since goes back with them: each run after the copy of
    // what it was typed after, as the text reads now, up to the next line break.
    const originalOf = sourceOf(path, stamp);
    const restoresBreak = deleted.some(({ copyOf }) => copyOf === null);
    let prependedBreak: Readonly<ElementId> | null = null;
    let beforePrefix = false;
    const carried: { copy: string; elements: Readonly<ElementId>[] }[] = [];
    if (copies.size > 0) {
      const removed = new Set(inserted.map(idKey));
      // A move to or from the top swaps the text start with a line break. Look
      // for typing at that boundary as well as after each copied character.
      const prefix: typeof carried[number] | undefined = taker !== undefined && restoresBreak
        ? { copy: TEXT_START, elements: [] } : undefined;
      let group = prefix;
      for (let index = 0; index < now.knownLength; index++) {
        const id = now.knownIdAt(index), key = idKey(id);
        if (copies.has(key) || deadCopies.has(key)) {
          if (copies.get(key) === null && stayedFirst(before, after, startId!)) { group = undefined; continue; }
          // Typed after a copy the step deleted again, it follows what that copy copied.
          group = { copy: key, elements: [] };
          carried.push(group);
        } else if (group !== undefined && now.has(id) && !removed.has(key)) {
          // Undo and redo can give existing text new IDs. Only later typing follows a copy.
          if (after.knows(originalOf(id))) group = undefined;
          else if (now.valueFor(id) !== "\n") group.elements.push(id);
          else if (group.copy === TEXT_START) {
            // Leave whole new paragraphs and their line breaks ahead of the original first one.
            prependedBreak = id;
            group.elements.length = 0;
          } else group = undefined;
        }
      }
      if (prefix !== undefined && prefix.elements.length > 0) {
        // When the first paragraph stays, put the returning paragraphs before its
        // prefix. Copying the prefix would tell followMoves that it moved too.
        beforePrefix = stayedFirst(after, before, stepTakerId!);
        if (!beforePrefix) carried.push(prefix);
      }
    }
    const moving = carried.flatMap(({ copy, elements: ids }) => ids.map((id) => ({ copy, id, value: now.valueFor(id),
      attributes: now.attributesOf(id), block: now.valueFor(id) === "\n" ? now.blockAttributesOf(id) : NO_BLOCK, embed: now.embedOf(id) })));
    // Marks first: later writes insert elements that exact mark ranges must not cover.
    const writes: (() => void)[] = [
      ...markReverts(entry, before, after, now, (id) => current(path, id, stamp, now), originalOf, writer.mark),
      ...blockReverts(entry.kept.has(TEXT_START) ? { ...entry, blocks: entry.blocks.filter(({ id }) => id !== null) } : entry,
        before, after, now, (id) => current(path, id, stamp, now), writer.block),
      ...embedReverts(entry, before, after, now, (id) => current(path, id, stamp, now), writer.set),
    ];
    // Moved back from the top, the line break that now starts the first paragraph left goes, so
    // the text starts there: the new line break only while no paragraph was moved before it.
    let first = startCopy;
    if ((taker !== undefined && toTop && startCopy !== undefined && prependedBreak === null) || swappedAway !== undefined) {
      const gone = new Set([...inserted, ...adopted.values(), ...moving.map(({ id }) => id)].map(idKey));
      // Before all that stays, it is the one, also when an empty paragraph follows it.
      if (startCopy !== undefined) gone.delete(idKey(startCopy));
      for (let index = 0; index < now.knownLength; index++) {
        const id = now.knownIdAt(index);
        if (!now.has(id) || gone.has(idKey(id))) continue;
        // A break already here after the step belongs to an unmoved paragraph.
        if (now.valueFor(id) === "\n" && (swappedAway !== undefined || !after.has(originalOf(id)))) first = id;
        break;
      }
    }
    const replaced = first !== startCopy;
    const removing = [...inserted.filter((id) => !replaced || startCopy === undefined || !equalsId(id, startCopy)),
      ...replaced && first !== undefined ? [first] : [], ...adopted.values(), ...moving.map(({ id }) => id)];
    if (removing.length > 0) {
      writes.push(() => {
        // A copy whose text is there again, which the undo does not bring back, goes alone, as does
        // a new line break no line break comes back in place of: redo leaves them deleted, and the
        // text typed in them since where the undo put it.
        const restored = new Set(deleted.flatMap(({ copyOf }) => copyOf === null || copyOf === undefined ? [] : [idKey(copyOf)]));
        const start = lead !== undefined || restoresBreak;
        const kept = keeping.get(path) ?? new Set<string>();
        for (const [key, source] of copies) if (source === null ? !start : !restored.has(key)) kept.add(key);
        for (const { copy, elements: ids } of carried) if (kept.has(copy)) for (const id of ids) kept.add(idKey(id));
        // The first paragraph's attributes went with the move to the top, which stays.
        if ([...copies.values()].includes(null) && !start) kept.add(TEXT_START);
        if (kept.size > 0) keeping.set(path, kept);
        writer.delete(removing);
      });
    }
    /**
     * Inserts elements after `anchor` in order, each embed on its own, and returns the new IDs.
     * With `stand`, each new element stands for the one it reinserts in earlier steps.
     */
    const insertRun = (
      anchor: Readonly<ElementId> | null, stand: boolean,
      run: readonly { readonly target: Readonly<ElementId>; readonly value: string; readonly embed: typeof deleted[number]["embed"];
        readonly copyOf: Readonly<ElementId> | null | undefined }[]
    ): Readonly<ElementId>[] => {
      const ids: Readonly<ElementId>[] = [];
      for (let piece = 0; piece < run.length;) {
        const { embed, copyOf } = run[piece]!;
        if (embed !== undefined) {
          const id = writer.insertEmbedAfter(anchor, embed.key, embed.value, copyOf === undefined ? undefined : [{ offset: 0, start: copyOf, count: 1 }]);
          if (stand) replace(path, run[piece]!.target, id);
          ids.push(id);
          anchor = id;
          piece++;
          continue;
        }
        // Insert piecewise where joining would merge separate surrogate halves into one code point.
        let stop = piece + 1;
        while (stop < run.length && run[stop]!.embed === undefined && !joinsSurrogates(run[stop - 1]!.value, run[stop]!.value)) stop++;
        const chunk = run.slice(piece, stop);
        const ranges: TextCopyRange[] = [];
        chunk.forEach(({ copyOf: copied }, offset) => {
          if (copied === undefined) return;
          const last = ranges.at(-1);
          if (copied !== null && last !== undefined && last.start !== null && last.offset + last.count === offset &&
            last.start.bunchId === copied.bunchId && last.start.counter + last.count === copied.counter) {
            ranges[ranges.length - 1] = { ...last, count: last.count + 1 };
          } else {
            ranges.push({ offset, start: copied, count: 1 });
          }
        });
        const head = writer.insertAfter(anchor, chunk.map(({ value }) => value).join(""), ranges.length === 0 ? undefined : ranges);
        chunk.forEach(({ target }, offset) => {
          const id = { bunchId: head.bunchId, counter: head.counter + offset };
          if (stand) replace(path, target, id);
          ids.push(id);
        });
        anchor = ids.at(-1)!;
        piece = stop;
      }
      return ids;
    };
    /** Gives new elements their marks and, for line breaks, their paragraph attributes. */
    const restore = (run: readonly { readonly id: Readonly<ElementId>; readonly attributes: TextAttributes; readonly block: TextAttributes }[]) => {
      // New IDs take whatever marks surround them; give them back the marks they had.
      restoreAttributes(run, text.state, writer.mark);
      // A line break that comes back starts its paragraph again, with the paragraph's attributes.
      for (const { id, block } of run) {
        for (const [key, value] of Object.entries(block)) writer.block(id, key, value);
      }
    };
    // Each run of deleted elements with no other known element between them, tombstones included,
    // goes back right after the tombstone of its last element, so it keeps its place and order.
    // Moved back, each paragraph is a run of its own: what was typed after its text follows the
    // paragraph's own tombstones, not the next paragraph's.
    deleted.sort((left, right) => left.index - right.index);
    const runs: (typeof deleted)[] = [];
    // A prefix can precede all the old positions. Restore the moved text and
    // its closing line break together, ahead of that prefix.
    const topEnd = beforePrefix ? deleted.findIndex(({ copyOf }) => copyOf === null) + 1 : 0;
    if (topEnd > 0) runs.push(deleted.slice(0, topEnd));
    for (let start = topEnd; start < deleted.length;) {
      let end = start + 1;
      while (end < deleted.length && deleted[end]!.index === deleted[end - 1]!.index + 1 &&
        !(deleted[end]!.value === "\n" && deleted[end]!.copyOf !== undefined)) end++;
      runs.push(deleted.slice(start, end));
      start = end;
    }
    // Moved back before all the text that stays, paragraphs go to the top, as a move to the top
    // does: their first line break gives way to the text start, and a new line break after them
    // starts the paragraph that was first.
    let lead: typeof deleted[number] | undefined, last: (typeof deleted)[number][] | undefined;
    if (!restoresBreak) {
      const gone = new Set(removing.map(idKey));
      let stays = now.knownLength;
      for (let index = 0; index < now.knownLength; index++) {
        const id = now.knownIdAt(index);
        if (now.has(id) && !gone.has(idKey(id))) { stays = index; break; }
      }
      const top = runs.filter((run) => run.at(-1)!.index < stays);
      const opening = top[0]?.[0];
      // After an empty first paragraph that is still there, they go back after it.
      const afterEmpty = () => equalsId(current(path, before.idAt(0), stamp, now), opening!.target) &&
        (now.valueFor(now.knownIdAt(stays)) === "\n" || after.has(originalOf(now.knownIdAt(stays))));
      if (opening !== undefined && opening.value === "\n" && opening.copyOf !== undefined && stays < now.knownLength &&
        top.reduce((count, run) => count + run.length, 0) > 1 && !afterEmpty()) {
        lead = opening;
        last = top.at(-1);
        top[0]!.shift();
      }
    }
    const leadTarget = lead === undefined ? undefined : idKey(lead.target);
    for (const run of runs) {
      if (run.length === 0 && run !== last) continue;
      const anchor = beforePrefix && run === runs[0] ? prependedBreak : run.at(-1)?.target ?? lead!.target;
      const parts = run !== last ? run : [...run, { ...lead!, value: "\n", attributes: NO_BLOCK, block: now.blockAttributesOf(null), embed: undefined,
        copyOf: null }];
      writes.push(() => {
        const ids = insertRun(anchor, run !== last, parts);
        if (run === last) {
          // The new line break stands for none of the step's elements; what came before it does.
          parts.slice(0, -1).forEach(({ target }, index) => { replace(path, target, ids[index]!); });
        }
        restore(parts.map(({ attributes, block }, index) => ({ id: ids[index]!, attributes, block })));
      });
    }
    for (const { copy, elements: ids } of carried) {
      if (ids.length === 0) continue;
      const run = moving.filter((element) => element.copy === copy).map((element) => ({ ...element, target: element.id, copyOf: element.id }));
      writes.push(() => {
        const source = copy === TEXT_START ? stepTakerId : copies.get(copy) ?? deadCopies.get(copy);
        const anchor = source === null || source === undefined ? null : current(path, source, stamp, now);
        // Carried text is not this step's, but a later step that typed it is still there when this one is
        // undone again from the server's result. Typed at the start of a paragraph moved to the top, it
        // goes to the text start.
        const added = insertRun(anchor !== null && idKey(anchor) === leadTarget ? null : anchor, true, run);
        restore(run.map(({ attributes, block }, index) => ({ id: added[index]!, attributes, block })));
      });
    }
    // Taken back with a move, the step's own typing goes as moved text does, to a copy, which goes
    // too: a server tells the move from a deletion of text its writer saw.
    if (copies.size > 0) {
      const dropped = new Set(inserted.filter((id) => !copies.has(idKey(id))).map(idKey));
      const dropRuns: Readonly<ElementId>[][] = [];
      let dropRun: Readonly<ElementId>[] | undefined;
      for (let index = 0; index < now.knownLength; index++) {
        const id = now.knownIdAt(index);
        if (dropped.has(idKey(id))) {
          if (dropRun === undefined) dropRuns.push(dropRun = []);
          dropRun.push(id);
        } else if (now.has(id)) dropRun = undefined;
      }
      for (const run of dropRuns) {
        const parts = run.map((id) => ({ target: id, value: now.valueFor(id), embed: now.embedOf(id), copyOf: id }));
        writes.push(() => { writer.delete(insertRun(run.at(-1)!, false, parts)); });
      }
    }
    // The paragraph moved to the top gives its attributes to the first paragraph.
    if (lead !== undefined) {
      const wanted = lead.block;
      writes.push(() => {
        const has = text.state.blockAttributesOf(null);
        for (const key of new Set([...Object.keys(has), ...Object.keys(wanted)])) {
          const value = attributeValue(wanted, key);
          if (!sameEntry(attributeValue(has, key), value)) writer.block(null, key, value ?? null);
        }
      });
    }
    // The first paragraph's attributes, back from the paragraph the new line break started.
    if ((taker !== undefined || swappedAway !== undefined) && first !== undefined) {
      const wanted = startId !== undefined && first === startCopy
        ? movedAttributes(before.blockAttributesOf(null), after.blockAttributesOf(startId), now.blockAttributesOf(first))
        : now.blockAttributesOf(first);
      writes.push(() => {
        const has = text.state.blockAttributesOf(null);
        for (const key of new Set([...Object.keys(has), ...Object.keys(wanted)])) {
          const value = attributeValue(wanted, key);
          if (!sameEntry(attributeValue(has, key), value)) writer.block(null, key, value ?? null);
        }
      });
    }
    return writes;
  }

  /**
   * For each key a step's marks set, the writes that give the elements now inside those marks their
   * earlier value, where their value is still the one the step left. Text typed into a mark since
   * takes the earlier value of the element before it. The step's own gaps get the most common
   * earlier value, which also covers those marks completely, so their edges stop expanding; runs
   * that should differ then get exact marks.
   */
  function markReverts(
    entry: PathStep, before: TextState, after: TextState, now: TextState,
    resolveId: (id: Readonly<ElementId>) => Readonly<ElementId>,
    originalOf: (id: Readonly<ElementId>) => Readonly<ElementId>, mark: MarkWriter
  ): (() => void)[] {
    const byKey = new Map<string, { readonly start: Cursor; readonly end: Cursor }[]>();
    for (const { start, end, key } of entry.marks) {
      // On text whose insertion was refused or cancelled, the mark was cancelled too, as is one whose ends
      // the server put in another order: nothing to take back.
      if (!now.canMark(start, end)) continue;
      const ranges = byKey.get(key) ?? [];
      ranges.push({ start, end });
      byKey.set(key, ranges);
    }
    const writes: (() => void)[] = [];
    for (const [key, ranges] of byKey) {
      // The step's elements under their current IDs, which undo or redo may have replaced.
      const original = new Map<string, { readonly id: Readonly<ElementId>; readonly source: Readonly<ElementId> }>();
      for (const { start, end } of ranges) {
        for (const source of after.visibleIdsBetween(start, end)) {
          const id = resolveId(source);
          original.set(idKey(id), { id, source });
        }
      }
      const inside = new Map<string, Readonly<ElementId>>();
      for (const { start, end } of ranges) for (const id of now.visibleIdsBetween(start, end)) inside.set(idKey(id), id);
      // Text that undo or redo put back after a deleted edge can sit outside the step's gaps.
      const members = new Map(inside);
      for (const [name, { id }] of original) if (now.has(id)) members.set(name, id);
      const ordered = [...members].map(([name, id]) => ({ id, index: now.indexOf(id), covered: inside.has(name) }))
        .sort((left, right) => left.index - right.index);
      /** Each element's value now, the value the step left, and the value it should get. */
      const plan = ordered.map(({ id, index, covered }) => {
        const value = attributeValue(now.attributesOf(id), key), source = original.get(idKey(id))?.source;
        let target = value, stepValue = value;
        if (source !== undefined && before.has(source)) {
          const was = attributeValue(before.attributesOf(source), key);
          stepValue = attributeValue(after.attributesOf(source), key);
          if (!sameEntry(was, stepValue) && sameEntry(value, stepValue)) target = was;
        }
        // Only text new since the step follows its neighbors; text undo or redo put back keeps its value.
        return { id, index, covered, value, is: stepValue, target, typed: source === undefined && !after.knows(originalOf(id)) };
      });
      // Text typed into the mark since the step follows its neighbor, the one before it first,
      // when it took the same value.
      const follow = (order: typeof plan) => {
        for (const [position, element] of order.entries()) {
          const neighbor = order[position - 1];
          if (!element.typed || neighbor === undefined || Math.abs(neighbor.index - element.index) !== 1) continue;
          if (sameEntry(element.value, neighbor.is)) { element.target = neighbor.target; element.is = neighbor.is; element.typed = false; }
        }
      };
      follow(plan);
      follow(plan.toReversed());
      if (plan.every(({ target, value }) => sameEntry(target, value))) continue;
      const counts = new Map<string, { value: JsonValue | undefined; count: number }>();
      for (const { target } of plan) {
        const name = target === undefined ? "" : canonicalJson(target);
        const tally = counts.get(name) ?? { value: target, count: 0 };
        tally.count++;
        counts.set(name, tally);
      }
      const common = [...counts.values()].reduce((best, next) => (next.count > best.count ? next : best)).value;
      writes.push(() => { for (const { start, end } of ranges) mark(start, end, key, common ?? null); });
      for (let start = 0; start < plan.length;) {
        let end = start + 1;
        while (end < plan.length && plan[end]!.index === plan[end - 1]!.index + 1 &&
          sameEntry(plan[end]!.target, plan[start]!.target)) end++;
        const { target } = plan[start]!;
        // The marks over the step's gaps set `common` only on the elements inside them.
        if (!sameEntry(target, common) || plan.slice(start, end).some(({ covered }) => !covered)) {
          const gaps = exactly(plan[start]!.id, plan[end - 1]!.id);
          writes.push(() => { mark(...gaps, key, target ?? null); });
        }
        start = end;
      }
    }
    return writes;
  }

  /**
   * The writes that give each paragraph whose attributes the step set its earlier value, where the
   * paragraph still exists and still has the value the step left.
   */
  function blockReverts(
    entry: PathStep, before: TextState, after: TextState, now: TextState,
    resolveId: (id: Readonly<ElementId>) => Readonly<ElementId>,
    block: (id: Readonly<ElementId> | null, key: string, value: JsonValue | null) => void
  ): (() => void)[] {
    const writes: (() => void)[] = [], seen = new Set<string>();
    for (const { id, key } of entry.blocks) {
      const name = JSON.stringify([id === null ? null : idKey(id), key]);
      if (seen.has(name)) continue;
      seen.add(name);
      // Paragraphs the step started go away with their line break.
      if (id !== null && !(before.has(id) && after.has(id))) continue;
      const target = id === null ? null : resolveId(id);
      if (target !== null && !now.has(target)) continue;
      const was = attributeValue(before.blockAttributesOf(id), key), is = attributeValue(after.blockAttributesOf(id), key);
      if (sameEntry(was, is) || !sameEntry(attributeValue(now.blockAttributesOf(target), key), is)) continue;
      writes.push(() => { block(target, key, was ?? null); });
    }
    return writes;
  }

  /** The writes that give each embed the step set its earlier value, where it still has the value the step left. */
  function embedReverts(
    entry: PathStep, before: TextState, after: TextState, now: TextState,
    resolveId: (id: Readonly<ElementId>) => Readonly<ElementId>,
    set: (id: Readonly<ElementId>, key: string, value: EmbedJson) => void
  ): (() => void)[] {
    const writes: (() => void)[] = [], seen = new Set<string>();
    for (const id of entry.embeds) {
      if (seen.has(idKey(id))) continue;
      seen.add(idKey(id));
      // An embed the step inserted or deleted goes or comes back whole.
      const was = before.has(id) ? before.embedOf(id) : undefined, is = after.has(id) ? after.embedOf(id) : undefined;
      if (was === undefined || is === undefined || jsonEquals(was.value, is.value)) continue;
      const target = resolveId(id), value = now.has(target) ? now.embedOf(target) : undefined;
      if (value === undefined || !jsonEquals(value.value, is.value)) continue;
      writes.push(() => { set(target, was.key, was.value); });
    }
    return writes;
  }

  /** Reverts what is left of `part`, or redoes an unanswered action, in one batch. */
  function revertPart(part: Part, trip: Travel): void {
    // An action's own part has `action`; one with only `again` is its undo.
    if (part.action !== undefined || part.again === undefined) { revertParts([part], trip); return; }
    traveling = trip;
    try { part.again(); } finally { traveling = undefined; }
  }

  /** Reverts what is left of `parts`, in their order, in one batch. */
  function revertParts(parts: readonly Part[], trip: Travel): void {
    traveling = trip;
    try {
      doc.transact(() => {
        for (const part of parts) for (const write of reverts(part)) { write(); trip.wrote = true; }
      });
    } finally {
      traveling = undefined;
      keeping.clear();
    }
  }

  function travel(direction: "undo" | "redo"): boolean {
    if (destroyed) throw new Error("This undo manager was destroyed");
    if (isTransacting(doc)) throw new Error(`Cannot ${direction} inside a transaction`);
    if (doc.replayConflict !== null) throw new Error("Cannot mutate while pending replay is blocked");
    finishUndos();
    const [from, to] = direction === "undo" ? [undoStack, redoStack] : [redoStack, undoStack];
    let changed = false;
    try {
      for (let index = from.length - 1; index >= 0; index--) {
        const { parts } = from[index]!, taken: Step = { parts: [] };
        let wrote = false;
        try {
          for (let last = parts.length - 1; last >= 0; last--) {
            const part = parts[last]!, trip: Travel = {};
            const covered = waiting.size + undoing.size > (part.action === "pending" ? 1 : 0);
            const open = part.action === "pending" || (part.action !== undefined && covered);
            revertPart(part, trip);
            // An action that no longer fits shows nothing now, but the server's result may: it stays.
            if (trip.wrote !== true && open) continue;
            parts.splice(last, 1);
            changed = true;
            if (trip.wrote !== true) continue;
            wrote = true;
            if (trip.part !== undefined && trip.part.paths.size > 0) taken.parts.push(trip.part);
            if (open && trip.seq !== undefined) {
              // The action's undo is amended as a whole when its answer comes.
              counters.delete(trip.seq);
              if (trip.part !== undefined) {
                delete trip.part.lastCounterSeq;
                trip.part.again = part.again;
              }
              undoing.set(trip.seq, { part, redo: trip.part });
            } else if (part.lastCounterSeq !== undefined && trip.seq !== undefined) {
              const pending = counters.get(trip.seq);
              if (pending !== undefined) {
                // Contributions lost to an earlier rebase were already excluded from this undo.
                delete part.unknownCounter;
                pending.undoOf = part;
                const previous = counters.get(part.lastCounterSeq);
                if (previous !== undefined) previous.reversedBy = pending;
              }
            }
          }
        } finally {
          if (taken.parts.length > 0) push(to, taken);
          // Otherwise everything this step did was changed since by someone else, or never took effect.
          if (parts.length === 0) from.splice(index, 1);
        }
        if (!wrote) continue;
        endGroups();
        return true;
      }
      return false;
    } finally {
      if (changed) emit();
    }
  }

  function ignore<T>(
    callback: () => T,
    ...mustBeSynchronous: [T] extends [never]
      ? []
      : T extends PromiseLike<unknown>
        ? [never]
        : []
  ): T;
  function ignore<T>(callback: () => T, ..._synchronous: readonly unknown[]): T {
    // Inside a transaction the batch commits after the callback, outside its reach.
    if (isTransacting(doc)) throw new Error("Cannot ignore changes inside a transaction");
    ignoring++;
    try {
      return callback();
    } finally {
      ignoring--;
    }
  }

  return Object.freeze({
    undo: () => travel("undo"),
    redo: () => travel("redo"),
    get canUndo() { return undoStack.length > 0; },
    get canRedo() { return redoStack.length > 0; },
    stopCapturing() { endGroups(); },
    startGroup() {
      // The group's first change starts its own step.
      if (groupDepth === 0) separate = true;
      groupDepth++;
      const token = groupToken;
      let ended = false;
      return () => {
        if (ended || token !== groupToken) return;
        ended = true;
        groupDepth--;
        // The change after a group starts a new step.
        if (groupDepth === 0) separate = true;
      };
    },
    ignore,
    clear() {
      const had = undoStack.length > 0 || redoStack.length > 0;
      forget();
      endGroups();
      if (had) emit();
    },
    on(event: "change", listener: () => void) {
      if (event !== "change") throw new Error(`Unknown event: ${String(event)}`);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      endGroups();
      attachHistory(doc, undefined);
      forget();
      listeners.clear();
    },
  });
}
