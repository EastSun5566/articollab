import {
  ElementIdGenerator,
  equalsId,
  IdList,
  type ElementId,
} from "articulated";

import { loadIdList, validatedIdLists, type SavedIdRange } from "./list.ts";
import { CollectionConflictError } from "./conflict.ts";
import { HamtMap } from "./vendor/hamt.ts";
import { TextValues } from "./text-values.ts";
import { jsonArray, jsonEquals, jsonPointer, validateJsonValue, type JsonPathSegment } from "./json.ts";
import { CollectionObservers, elementTargets } from "./observe.ts";
import { cursorAt, cursorIndex, requireCursor, type Cursor, type CursorRange } from "./cursor.ts";
import { historyWriter } from "./history-access.ts";
import { requireNumber } from "./options.ts";
import {
  addMark, attributesAtKnown, attributeValue, changedIntervals, knownAttributes, gapRank, NO_ATTRIBUTES, sameMarks, withAttribute,
  type TextAttributes, type TextMark,
} from "./marks.ts";
import { checkPayload } from "./payload.ts";
import type { BlockShape, EmbedShape, JsonValue, MarkShape, MarkValue } from "./schema.ts";

export interface TextSnapshotData {
  readonly idList: readonly SavedIdRange[];
  readonly value: string;
  /** UTF-16 offsets where adjacent surrogate halves belong to separate elements. */
  readonly surrogateBoundaries?: readonly number[];
  /** Formatting marks in the order they were applied; absent when there are none. */
  readonly marks?: readonly TextMark[];
  /** Paragraph attributes in document order, for paragraphs that have any; absent when none do. */
  readonly blocks?: readonly TextBlockEntry[];
  /** The visible embeds in document order; absent when there are none. Each is a U+FFFC in `value`. */
  readonly embeds?: readonly TextEmbedEntry[];
}

/** One embedded object: the element that holds it, its kind and its value. */
export interface TextEmbedEntry {
  readonly id: Readonly<ElementId>;
  readonly key: string;
  readonly value: EmbedJson;
}

/** What an embed reads as in the Text's string: U+FFFC OBJECT REPLACEMENT CHARACTER. */
export const EMBED_CHARACTER = "\uFFFC";

/** Any JSON but `null`, which an embed never holds. */
export type EmbedJson = NonNullable<JsonValue>;

/** One paragraph's attributes, by the "\n" that starts it, or `null` for the first paragraph. */
export interface TextBlockEntry {
  readonly id: Readonly<ElementId> | null;
  readonly attributes: TextAttributes;
}

type BoundaryFailure = (path: readonly JsonPathSegment[], message: string) => never;

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function snapshotElements(value: string, input: unknown, fail: BoundaryFailure): string[] {
  const boundaries = jsonArray(input, [], "Text snapshot surrogateBoundaries", fail);
  if (boundaries.length === 0) fail([], "surrogateBoundaries must not be empty");
  const values: string[] = [];
  let start = 0;
  for (const [index, offset] of boundaries.entries()) {
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) ||
      offset <= start || offset >= value.length) {
      fail([index], "boundary must be an increasing safe integer within the string");
    }
    if (!isHighSurrogate(value.charCodeAt(offset - 1)) || !isLowSurrogate(value.charCodeAt(offset))) {
      fail([index], "boundary must separate a high and low surrogate");
    }
    for (const element of value.slice(start, offset)) values.push(element);
    start = offset;
  }
  for (const element of value.slice(start)) values.push(element);
  return values;
}

/**
 * Inserted elements that copy others: code points `offset` to `offset + count - 1` of the inserted
 * value copy the elements of `start`'s bunch from `start.counter` on.
 *
 * A `null` start, with a count of 1, marks a new line break that takes the place of the text's
 * start: what started the text, the first paragraph, now starts after it. The one element the same
 * commit deletes without copying, the line break of the paragraph that now comes first, takes the
 * text start's place in turn.
 */
export interface TextCopyRange {
  readonly offset: number;
  readonly start: Readonly<ElementId> | null;
  readonly count: number;
}

/**
 * What one committed insertion copies, as the server keeps it beside the commit: only its rules
 * read it, so other writers receive the insertion without `copyOf`.
 */
export interface TextCopy {
  readonly path: string;
  /** The insertion's first element. */
  readonly id: Readonly<ElementId>;
  readonly copyOf: readonly TextCopyRange[];
}

export interface TextInsertOperation<Path extends string = string> {
  readonly type: "text/insert";
  readonly path: Path;
  readonly before: Readonly<ElementId> | null;
  readonly id: Readonly<ElementId>;
  readonly value: string;
  /**
   * The elements this insertion copies, in order, when it moves them: `moveBlocks` sets it. The
   * server keeps it out of its commits, for `concurrent.followMoves`.
   */
  readonly copyOf?: readonly TextCopyRange[];
}

export interface TextIdRange {
  readonly start: Readonly<ElementId>;
  readonly count: number;
}

export interface TextDeleteOperation<Path extends string = string> {
  readonly type: "text/delete";
  readonly path: Path;
  readonly ranges: readonly TextIdRange[];
}

/** Sets mark `key` to `value`, or removes it with `null`, on the elements between two gaps. */
export interface TextMarkOperation<Path extends string = string, K extends string = string, V extends JsonValue = JsonValue> {
  readonly type: "text/mark";
  readonly path: Path;
  readonly start: Cursor;
  readonly end: Cursor;
  readonly key: K;
  readonly value: V | null;
}

/** Inserts one element holding an object of kind `key`, right after `before`. */
export interface TextEmbedOperation<Path extends string = string, K extends string = string, V extends EmbedJson = EmbedJson> {
  readonly type: "text/embed";
  readonly path: Path;
  readonly before: Readonly<ElementId> | null;
  readonly id: Readonly<ElementId>;
  readonly key: K;
  readonly value: V;
  /** The embed this one copies, as `{ offset: 0, start, count: 1 }`, when it moves it. */
  readonly copyOf?: readonly TextCopyRange[];
}

/** Replaces the value of the embed `id`, which must be of kind `key`. */
export interface TextSetOperation<Path extends string = string, K extends string = string, V extends EmbedJson = EmbedJson> {
  readonly type: "text/set";
  readonly path: Path;
  readonly id: Readonly<ElementId>;
  readonly key: K;
  readonly value: V;
}

/** One embed and one set operation type per key of `E`; none for a Text without embeds. */
type TextEmbedOperationFor<Path extends string, E extends EmbedShape> = {
  [K in keyof E & string]: TextEmbedOperation<Path, K, EmbedValue<E[K]>> | TextSetOperation<Path, K, EmbedValue<E[K]>>;
}[keyof E & string];

/** Sets paragraph attribute `key` to `value`, or removes it with `null`, on the paragraph `id` starts. */
export interface TextBlockOperation<Path extends string = string, K extends string = string, V extends JsonValue = JsonValue> {
  readonly type: "text/block";
  readonly path: Path;
  /** The "\n" that starts the paragraph, or `null` for the first paragraph. */
  readonly id: Readonly<ElementId> | null;
  readonly key: K;
  readonly value: V | null;
}

/** One block operation type per key of `B`; none for a Text without paragraph attributes. */
type TextBlockOperationFor<Path extends string, B extends BlockShape> = {
  [K in keyof B & string]: TextBlockOperation<Path, K, MarkValue<B[K]>>;
}[keyof B & string];

/** One mark operation type per key of `M`; none for a Text without marks. */
type TextMarkOperationFor<Path extends string, M extends MarkShape> = {
  [K in keyof M & string]: TextMarkOperation<Path, K, MarkValue<M[K]>>;
}[keyof M & string];

export type TextOperation<
  Path extends string = string, M extends MarkShape = MarkShape, B extends BlockShape = BlockShape, E extends EmbedShape = EmbedShape,
> =
  | TextInsertOperation<Path>
  | TextDeleteOperation<Path>
  | TextMarkOperationFor<Path, M>
  | TextBlockOperationFor<Path, B>
  | TextEmbedOperationFor<Path, E>;

export interface TextChange {
  readonly index: number;
  readonly deleteCount: number;
  readonly insert: readonly string[];
}

/** The complete attributes of `count` elements from `index`, after the event's changes. */
export interface TextFormatChange {
  readonly index: number;
  readonly count: number;
  readonly attributes: TextAttributes;
}

export interface TextChangeEvent {
  readonly beforeLength: number;
  readonly afterLength: number;
  readonly changes: readonly TextChange[];
  /** Runs whose attributes changed, and every inserted run, once the Text has marks; absent when empty. */
  readonly formats?: readonly TextFormatChange[];
  /** Paragraphs whose attributes changed, and every new paragraph, once any has attributes; absent when empty. */
  readonly blocks?: readonly TextBlockChange[];
  /** Embeds inserted or given a new value, with their value after the event; absent when empty. */
  readonly embeds?: readonly TextEmbedChange[];
}

/** An embed after the event: its element's index and its object, as `embedAt()` returns it. */
export interface TextEmbedChange {
  readonly index: number;
  readonly embed: Readonly<Record<string, EmbedJson>>;
}

/** A paragraph's complete attributes after the event; `index` is its first element, after the "\n" that starts it. */
export interface TextBlockChange {
  readonly index: number;
  readonly attributes: TextAttributes;
}

/** One paragraph: `length` elements from `index`, not counting the "\n" before or after it. */
export interface TextBlock<B extends BlockShape = BlockShape> {
  readonly index: number;
  readonly length: number;
  readonly attributes: TextAttributesOf<B>;
}

/** One mark's value per key; absent keys are unformatted. */
export type TextAttributesOf<M extends BlockShape> = { readonly [K in keyof M]?: MarkValue<M[K]> };

/** An embedded object as Quill writes it: its kind as the only key, with its value. */
export type TextEmbed<E extends EmbedShape = EmbedShape> = {
  [K in keyof E & string]: { readonly [P in K]: EmbedValue<E[K]> };
}[keyof E & string];

/** A run as the state reads it, before the schema's types are applied. */
type DeltaRun = { readonly insert: string | Readonly<Record<string, EmbedJson>>; readonly attributes?: TextAttributes };

/** The value of any embed kind of `E`. */
type EmbedValueOf<E extends EmbedShape> = { [K in keyof E & string]: EmbedValue<E[K]> }[keyof E & string];

/** The value an embed kind holds: its payload's type, or any JSON but `null`. */
type EmbedValue<C> = NonNullable<MarkValue<C>>;

/** A run of equally formatted text, or one embed, as in a Quill Delta. */
export interface TextDeltaOp<M extends MarkShape = MarkShape, E extends EmbedShape = {}> {
  readonly insert: string | TextEmbed<E>;
  readonly attributes?: TextAttributesOf<M>;
}

/**
 * An optimistic collaborative string indexed by Unicode code point, formatted with the marks `M`.
 * With embeds `E`, one element can hold an object instead; the string shows it as U+FFFC.
 */
export interface Text<M extends MarkShape = {}, B extends BlockShape = {}, E extends EmbedShape = {}> extends Iterable<string> {
  readonly length: number;
  insert(index: number, value: string): void;
  delete(index: number, count?: number): void;
  values(): IterableIterator<string>;
  toString(): string;
  /** Subscribes from the current view; changes use descending pre-event element offsets. */
  observe(listener: (event: TextChangeEvent) => void): () => void;
  /** A stable position for the gap before element `index`; "left" binds to the element before it. */
  cursorAt(index: number, bind?: "left" | "right"): Cursor;
  /** The cursor's current element index, or undefined while its anchor is not known here. */
  cursorIndex(cursor: Cursor): number | undefined;
  /**
   * A stable range for `count` elements from `index`, bound to its first and last elements: text
   * inserted at its edges stays outside, and text inserted inside joins it.
   */
  rangeAt(index: number, count: number): CursorRange;
  /**
   * The range's elements now, or undefined while either end's anchor is not known here. `count` is 0
   * once every element in it has been deleted.
   */
  rangeIndex(range: CursorRange): { readonly index: number; readonly count: number } | undefined;
  /**
   * Sets mark `key` to `value` on `count` elements from `index`, or removes it with `null`. Text typed
   * at the range's edges later takes the mark as the key's `expand` rule says.
   */
  format<K extends keyof M & string>(index: number, count: number, key: K, value: MarkValue<M[K]> | null): void;
  /** The marks of the element at `index`. */
  attributesAt(index: number): TextAttributesOf<M>;
  /**
   * The visible text as runs of equal attributes; with `index`, only the `count` elements from it
   * (to the end by default).
   */
  toDelta(index?: number, count?: number): readonly TextDeltaOp<M, E>[];
  /** Inserts one element at `index` that holds an object of kind `key`. */
  insertEmbed<K extends keyof E & string>(index: number, key: K, value: EmbedValue<E[K]>): void;
  /** Replaces the value of the embed at `index`, keeping its element, kind and marks. */
  setEmbed(index: number, value: EmbedValueOf<E>): void;
  /** The embed at `index`, or undefined for a character. */
  embedAt(index: number): TextEmbed<E> | undefined;
  /**
   * Sets paragraph attribute `key` to `value`, or removes it with `null`, on every paragraph that
   * `count` elements from `index` touch; with `count` 0, on the paragraph that holds gap `index`.
   */
  formatBlocks<K extends keyof B & string>(index: number, count: number, key: K, value: MarkValue<B[K]> | null): void;
  /** The attributes of the paragraph that holds gap `index`. */
  blockAt(index: number): TextAttributesOf<B>;
  /**
   * Every paragraph, in order; with `index`, only those that `count` elements from it touch (to the
   * end by default), or with `count` 0 the one that holds gap `index`. Each is returned whole.
   */
  blocks(index?: number, count?: number): readonly TextBlock<B>[];
  /**
   * Moves `count` paragraphs from paragraph `index`, as `blocks()` numbers them, to right before
   * paragraph `to`, or to the end with `to` = `blocks().length`, with their text, marks, embeds and
   * attributes. It deletes them and inserts a copy that names what it copies, so a server policy
   * can bring along text typed into them at the same time: see `concurrent.followMoves()`.
   */
  moveBlocks(index: number, count: number, to: number): void;
}

/**
 * For changes in ascending order, the index each element after them had before them, or undefined
 * for an inserted one. An event's reader knows elements only by position: equal text a diff leaves
 * out can have other IDs, so formatting is compared at the positions the reader sees.
 */
function alignment(changes: readonly TextChange[]): (index: number) => number | undefined {
  const spans: { readonly start: number; readonly end: number; readonly shift: number }[] = [];
  let shift = 0;
  for (const { index, deleteCount, insert } of changes) {
    const start = index + shift;
    shift += insert.length - deleteCount;
    spans.push({ start, end: start + insert.length, shift });
  }
  return (index) => {
    let low = 0, high = spans.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (spans[middle]!.start <= index) low = middle + 1;
      else high = middle;
    }
    const span = spans[low - 1];
    if (span === undefined) return index;
    return index < span.end ? undefined : index - span.shift;
  };
}

function idKey(id: Readonly<ElementId>): string {
  return JSON.stringify([id.bunchId, id.counter]);
}

function ownId(id: Readonly<ElementId>): Readonly<ElementId> {
  return Object.freeze({ bunchId: id.bunchId, counter: id.counter });
}

function requireObject(value: unknown, name: string): object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value;
}

const NO_MARKS: readonly TextMark[] = Object.freeze([]);
const NO_BLOCKS = HamtMap.empty<TextAttributes>();
/** One element's embedded object. */
interface StoredEmbed { readonly id: Readonly<ElementId>; readonly key: string; readonly value: EmbedJson }
const NO_EMBEDS = HamtMap.empty<StoredEmbed>();

/** An embed as Quill writes it, frozen. */
function embedObject({ key, value }: StoredEmbed): Readonly<Record<string, EmbedJson>> {
  return Object.freeze({ [key]: value });
}
/** The most paragraph changes a state remembers it came from. */
const MAX_BLOCK_RUN = 64;

/** A frozen copy of a mark's own fields; checks their shapes, not that the anchors exist. */
function ownMark(input: unknown): TextMark {
  const mark = requireObject(input, "Text mark") as Partial<TextMark>;
  const { start, end, key, value } = mark;
  requireCursor(start);
  requireCursor(end);
  if (typeof key !== "string" || key.length === 0) throw new Error("Text mark key must be a nonempty string");
  if (value === undefined) throw new Error("Text mark value must be JSON or null");
  const ownCursor = (cursor: Cursor): Cursor => Object.freeze({
    anchor: cursor.anchor === null ? null : ownId(cursor.anchor), bind: cursor.bind,
  });
  return Object.freeze({ start: ownCursor(start), end: ownCursor(end), key, value });
}

function* idsInRange(
  start: Readonly<ElementId>,
  count: number
): IterableIterator<ElementId> {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(
      `Text id range count must be a positive safe integer: ${count}`
    );
  }
  if (
    !Number.isSafeInteger(start.counter) ||
    start.counter < 0 ||
    start.counter > Number.MAX_SAFE_INTEGER - count + 1
  ) {
    throw new Error(`Invalid text id range start: ${idKey(start)}`);
  }

  for (let offset = 0; offset < count; offset++) {
    yield {
      bunchId: start.bunchId,
      counter: start.counter + offset,
    };
  }
}

/** Internal persistent state for one Text collection. */
export class TextState {
  private readonly idList: IdList;
  private readonly valueStore: TextValues;
  /** Formatting marks in application order. */
  readonly marks: readonly TextMark[];
  /** Paragraph attributes by `blockKey()` of the paragraph's start; only nonempty ones. */
  private readonly blockAttributes: HamtMap<TextAttributes>;
  /** Embedded objects by element ID; their values in `valueStore` are U+FFFC. */
  private readonly embedsById: HamtMap<StoredEmbed>;
  /**
   * When this state came from earlier ones by paragraph attribute changes alone, each earlier state's
   * `identity` and the paragraph it changed, oldest first: comparing with one of them needs only those
   * paragraphs. Identities, not states, so earlier states and their caches are not kept alive.
   */
  private readonly blockRun: readonly { readonly from: object; readonly id: Readonly<ElementId> | null }[] | undefined;
  private readonly identity = {};
  private knownAttributeCache: TextAttributes[] | undefined;

  private constructor(
    idList: IdList,
    valueStore: TextValues,
    marks: readonly TextMark[],
    blockAttributes: HamtMap<TextAttributes>,
    embedsById: HamtMap<StoredEmbed>,
    blockRun?: readonly { readonly from: object; readonly id: Readonly<ElementId> | null }[]
  ) {
    this.idList = idList;
    this.valueStore = valueStore;
    this.marks = marks;
    this.blockAttributes = blockAttributes;
    this.embedsById = embedsById;
    this.blockRun = blockRun;
  }

  static empty(): TextState {
    return new TextState(IdList.new(), TextValues.empty(), NO_MARKS, NO_BLOCKS, NO_EMBEDS);
  }

  static load(snapshot: TextSnapshotData, failBoundary: BoundaryFailure = (path, message) => {
    throw new Error(`Invalid Text snapshot surrogateBoundaries at ${jsonPointer(path)}: ${message}`);
  }): TextState {
    const data = requireObject(snapshot, "Text snapshot") as Partial<
      TextSnapshotData
    >;
    // Read once: a snapshot built by hand may hold getters.
    const ranges = data.idList;
    if (!Array.isArray(ranges)) {
      throw new Error("Text snapshot idList must be an array");
    }
    if (typeof data.value !== "string") {
      throw new Error("Text snapshot value must be a string");
    }

    const idList = loadIdList(ranges, "Text snapshot idList");
    const values = Object.hasOwn(data, "surrogateBoundaries")
      ? snapshotElements(data.value, data.surrogateBoundaries, failBoundary)
      // oxlint-disable-next-line typescript/no-misused-spread -- Unmarked Text uses Unicode code points, not grapheme clusters.
      : [...data.value];
    if (idList.length !== values.length) {
      throw new Error(
        `Text snapshot has ${idList.length} present ids but ${values.length} code points`
      );
    }

    // A decoded list is frozen and checked; any other was copied once into the IdList, so read that.
    const valueStore = TextValues.load(validatedIdLists.has(ranges) ? ranges : idList.save(), values);
    let marks: readonly TextMark[] = NO_MARKS;
    if (Object.hasOwn(data, "marks")) {
      if (!Array.isArray(data.marks)) throw new Error("Text snapshot marks must be an array");
      for (const mark of data.marks as readonly unknown[]) marks = addMark(idList, marks, ownMark(mark));
    }
    let embeds = NO_EMBEDS;
    if (Object.hasOwn(data, "embeds")) {
      if (!Array.isArray(data.embeds)) throw new Error("Text snapshot embeds must be an array");
      const inputs: readonly unknown[] = data.embeds;
      embeds = embeds.mutate((draft) => {
        for (const input of inputs) {
          const entry = requireObject(input, "Text snapshot embed") as Partial<TextEmbedEntry>;
          if (entry.id === undefined) throw new Error("Text snapshot embed id must be an element ID");
          const id = ownId(entry.id);
          if (!idList.has(id) || valueStore.get(id) !== EMBED_CHARACTER) {
            throw new Error(`Text snapshot embed must be a visible U+FFFC element: ${idKey(id)}`);
          }
          if (typeof entry.key !== "string" || entry.key.length === 0) throw new Error("Text snapshot embed key must be a nonempty string");
          if (entry.value === undefined) throw new Error("Text snapshot embed value must be JSON");
          if (draft.get(idKey(id)) !== undefined) throw new Error(`Duplicate Text snapshot embed: ${idKey(id)}`);
          draft.set(idKey(id), Object.freeze({ id, key: entry.key, value: entry.value }));
        }
      });
    }
    let state = new TextState(idList, valueStore, marks, NO_BLOCKS, embeds);
    if (Object.hasOwn(data, "blocks")) {
      if (!Array.isArray(data.blocks)) throw new Error("Text snapshot blocks must be an array");
      for (const input of data.blocks as readonly unknown[]) {
        const entry = requireObject(input, "Text snapshot block") as Partial<TextBlockEntry>;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Decoded snapshots hold JSON; values are not checked here, like List values.
        const attributes = requireObject(entry.attributes, "Text snapshot block attributes") as Readonly<Record<string, JsonValue>>;
        const id = entry.id === null || entry.id === undefined ? null : ownId(entry.id);
        if (id !== null && !(idList.has(id) && state.valueFor(id) === "\n")) {
          throw new Error(`Text snapshot block must start at a visible line break: ${idKey(id)}`);
        }
        const key = state.blockKey(id);
        if (state.blockAttributes.get(key) !== undefined) throw new Error(`Duplicate Text snapshot block: ${key}`);
        let merged = NO_ATTRIBUTES;
        for (const name of Object.keys(attributes)) merged = withAttribute(merged, name, attributes[name]!);
        if (merged !== NO_ATTRIBUTES) state = new TextState(idList, valueStore, marks, state.blockAttributes.set(key, merged), embeds);
      }
    }
    return state;
  }

  get length(): number {
    return this.idList.length;
  }

  idAt(index: number): ElementId {
    return this.idList.at(index);
  }

  /** Whether the element is visible, as opposed to unknown or deleted. */
  has(id: Readonly<ElementId>): boolean {
    return this.idList.has(id);
  }

  /** Whether the element is known, visible or as a tombstone. */
  knows(id: Readonly<ElementId>): boolean {
    return this.idList.isKnown(id);
  }

  /** The index of a visible element. */
  indexOf(id: Readonly<ElementId>): number {
    return this.idList.indexOf(id);
  }

  /** The index of a known element among all known elements, tombstones included. */
  knownIndexOf(id: Readonly<ElementId>): number {
    return this.idList.knownIds.indexOf(id);
  }

  /** The known element at `index` among all known elements, tombstones included. */
  knownIdAt(index: number): ElementId {
    return this.idList.knownIds.at(index);
  }

  /**
   * The line break a move to or from the top swapped with the text start: of `candidates`, the
   * elements the move's batch deleted without copying them, the line break `moveBlocks()` puts
   * next to the moved text. Moved to the top, the new line break ends the copy and the taker comes
   * right before the moved text; moved from the top, the new line break starts the copy and the
   * taker comes right after it. By known order, as tombstones may have lost their values.
   */
  swapTaker(candidates: readonly Readonly<ElementId>[], sources: readonly Readonly<ElementId>[], startFirst: boolean): Readonly<ElementId> | undefined {
    if (candidates.length === 1) return candidates[0];
    // The moved text's last element, or its first.
    let bound: number | undefined;
    for (const id of sources) {
      if (!this.knows(id)) continue;
      const index = this.knownIndexOf(id);
      if (bound === undefined || (startFirst ? index > bound : index < bound)) bound = index;
    }
    if (bound === undefined) return undefined;
    let taker: Readonly<ElementId> | undefined, best = startFirst ? Infinity : -Infinity;
    for (const id of candidates) {
      if (!this.knows(id)) continue;
      const value = this.valueStore.get(id);
      if (value !== undefined && value !== "\n") continue;
      const index = this.knownIndexOf(id);
      if (startFirst ? index > bound && index < best : index < bound && index > best) { taker = id; best = index; }
    }
    return taker;
  }

  /** How many elements are known, tombstones included. */
  get knownLength(): number {
    return this.idList.knownIds.length;
  }

  cursorAt(index: number, bind?: Cursor["bind"]): Cursor {
    return cursorAt(this.idList, index, bind);
  }

  cursorIndex(cursor: Cursor): number | undefined {
    return cursorIndex(this.idList, cursor);
  }

  ids(from: number, count: number): ElementId[] {
    return Array.from({ length: count }, (_, offset) =>
      this.idList.at(from + offset)
    );
  }

  insert(operation: TextInsertOperation): TextState {
    if (typeof operation.value !== "string" || operation.value.length === 0) {
      throw new Error("Text insert value must not be empty");
    }
    if (
      operation.before !== null &&
      !this.idList.isKnown(operation.before)
    ) {
      throw new CollectionConflictError(
        `Unknown text insertion anchor: ${idKey(operation.before)}`
      );
    }

    // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
    const values = [...operation.value];
    const ids = [...idsInRange(operation.id, values.length)];
    for (const id of ids) {
      if (this.idList.isKnown(id)) {
        throw new CollectionConflictError(`Duplicate text element id: ${idKey(id)}`);
      }
    }

    const nextIdList = this.idList.insertAfter(
      operation.before,
      operation.id,
      values.length
    );
    const nextValues = this.valueStore.setRun(operation.id.bunchId, operation.id.counter, values);
    return new TextState(nextIdList, nextValues, this.marks, this.blockAttributes, this.embedsById);
  }

  /** Inserts one element holding an object; an unknown anchor or a known ID is a conflict. */
  embed(operation: TextEmbedOperation): TextState {
    if (operation.before !== null && !this.idList.isKnown(operation.before)) {
      throw new CollectionConflictError(`Unknown text insertion anchor: ${idKey(operation.before)}`);
    }
    if (this.idList.isKnown(operation.id)) throw new CollectionConflictError(`Duplicate text element id: ${idKey(operation.id)}`);
    const key = idKey(operation.id);
    return new TextState(this.idList.insertAfter(operation.before, operation.id, 1),
      this.valueStore.setRun(operation.id.bunchId, operation.id.counter, [EMBED_CHARACTER]),
      this.marks, this.blockAttributes, this.embedsById.set(key, Object.freeze({ id: ownId(operation.id), key: operation.key, value: operation.value })));
  }

  /**
   * Replaces an embed's value. An unknown element is a conflict; a deleted one has no effect; a
   * character, or an embed of another kind, is invalid.
   */
  set(operation: TextSetOperation): TextState {
    const { id } = operation;
    if (!this.idList.isKnown(id)) throw new CollectionConflictError(`Unknown text embed: ${idKey(id)}`);
    if (!this.idList.has(id)) return this;
    const current = this.embedsById.get(idKey(id));
    if (current === undefined) throw new CollectionConflictError(`Text set must target an embed: ${idKey(id)}`);
    if (current.key !== operation.key) {
      throw new CollectionConflictError(`Text embed ${idKey(id)} is a ${current.key}, not a ${operation.key}`);
    }
    if (jsonEquals(current.value, operation.value)) return this;
    return new TextState(this.idList, this.valueStore, this.marks, this.blockAttributes,
      this.embedsById.set(idKey(id), Object.freeze({ ...current, value: operation.value })));
  }

  /** The object a visible element holds, or undefined for a character. */
  embedOf(id: Readonly<ElementId>): StoredEmbed | undefined {
    return this.embedsById.size === 0 ? undefined : this.embedsById.get(idKey(id));
  }

  /** The embed at `index`, as Quill writes it, or undefined for a character. */
  embedAt(index: number): Readonly<Record<string, EmbedJson>> | undefined {
    const embed = this.embedOf(this.idList.at(index));
    return embed === undefined ? undefined : embedObject(embed);
  }

  delete(operation: TextDeleteOperation): TextState {
    const ranges: readonly TextIdRange[] = operation.ranges;
    if (!Array.isArray(operation.ranges) || operation.ranges.length === 0) {
      throw new Error("Text delete ranges must not be empty");
    }

    for (const range of ranges) {
      for (const id of idsInRange(range.start, range.count)) {
        if (!this.idList.isKnown(id)) {
          throw new CollectionConflictError(`Unknown text element id: ${idKey(id)}`);
        }
      }
    }

    let nextIdList = this.idList;
    // A deleted line break takes its paragraph's attributes with it, and a deleted embed its object.
    let nextBlocks = this.blockAttributes, nextEmbeds = this.embedsById;
    let nextValues = this.valueStore;
    for (const range of ranges) {
      nextIdList = nextIdList.delete(range.start, range.count);
      nextValues = nextValues.deleteRun(range.start.bunchId, range.start.counter, range.count);
      if (nextBlocks.size === 0 && nextEmbeds.size === 0) continue;
      for (const id of idsInRange(range.start, range.count)) {
        if (nextBlocks.size !== 0 && nextBlocks.get(idKey(id)) !== undefined) nextBlocks = nextBlocks.delete(idKey(id));
        if (nextEmbeds.size !== 0 && nextEmbeds.get(idKey(id)) !== undefined) nextEmbeds = nextEmbeds.delete(idKey(id));
      }
    }
    // All targets were already tombstones; preserve identity for visible equality.
    if (nextIdList.length === this.idList.length) return this;
    return new TextState(nextIdList, nextValues, this.marks, nextBlocks, nextEmbeds);
  }

  /** The key of the paragraph a line break starts, or "" for the first paragraph. */
  private blockKey(id: Readonly<ElementId> | null): string {
    return id === null ? "" : idKey(id);
  }

  /**
   * Sets one paragraph attribute. An unknown line break is a conflict; a deleted one has no effect,
   * since its paragraph is gone; any other element is invalid.
   */
  block(operation: TextBlockOperation): TextState {
    const { id } = operation;
    if (id !== null) {
      if (!this.idList.isKnown(id)) throw new CollectionConflictError(`Unknown text line break: ${idKey(id)}`);
      if (!this.idList.has(id)) return this;
      if (this.valueFor(id) !== "\n") throw new Error(`Text block must start at a line break: ${idKey(id)}`);
    }
    const key = this.blockKey(id);
    const before = this.blockAttributes.get(key) ?? NO_ATTRIBUTES;
    const after = withAttribute(before, operation.key, operation.value);
    if (jsonEquals(before, after)) return this;
    const run = [...(this.blockRun ?? []), { from: this.identity, id }];
    return new TextState(this.idList, this.valueStore, this.marks,
      after === NO_ATTRIBUTES ? this.blockAttributes.delete(key) : this.blockAttributes.set(key, after), this.embedsById,
      run.length > MAX_BLOCK_RUN ? undefined : run);
  }

  /** The paragraphs whose attributes can differ in `other`, when it came from this state by paragraph changes alone. */
  private blocksChangedBy(other: TextState): (Readonly<ElementId> | null)[] | undefined {
    const run = other.blockRun;
    const start = run?.findIndex(({ from }) => from === this.identity) ?? -1;
    return start === -1 ? undefined : run!.slice(start).map(({ id }) => id);
  }

  /** The attributes of the paragraph a line break starts, or of the first paragraph for `null`. */
  blockAttributesOf(id: Readonly<ElementId> | null): TextAttributes {
    return this.blockAttributes.get(this.blockKey(id)) ?? NO_ATTRIBUTES;
  }

  /** The line break that starts the paragraph holding gap `index`, or `null` for the first paragraph. */
  blockStartAt(index: number): ElementId | null {
    for (let position = index - 1; position >= 0; position--) {
      const id = this.idList.at(position);
      if (this.valueFor(id) === "\n") return id;
    }
    return null;
  }

  /** Every paragraph in order, with the line break that starts it. */
  blockList(): { id: ElementId | null; index: number; length: number; attributes: TextAttributes }[] {
    const blocks: { id: ElementId | null; index: number; length: number; attributes: TextAttributes }[] = [];
    let start: ElementId | null = null, startIndex = 0, index = 0;
    const close = () => { blocks.push({ id: start, index: startIndex, length: index - startIndex, attributes: this.blockAttributesOf(start) }); };
    for (const id of this.idList) {
      if (this.valueFor(id) === "\n") {
        close();
        start = id;
        startIndex = index + 1;
      }
      index++;
    }
    close();
    return blocks;
  }

  /** Paragraphs in `other` whose attributes differ from here, and every paragraph new since. */
  private blocksTo(
    other: TextState, targets?: readonly Readonly<ElementId>[], align?: (index: number) => number | undefined,
  ): TextBlockChange[] {
    if (this.blockAttributes.size === 0 && other.blockAttributes.size === 0) return [];
    const changes: TextBlockChange[] = [];
    const changed = this.blocksChangedBy(other);
    if (changed !== undefined) {
      // Only these paragraphs can differ; each appears once, at its index in `other`.
      const seen = new Set<string>();
      for (const id of changed) {
        const key = this.blockKey(id);
        if (seen.has(key)) continue;
        seen.add(key);
        const attributes = other.blockAttributesOf(id);
        if (!jsonEquals(this.blockAttributesOf(id), attributes)) {
          changes.push(Object.freeze({ index: id === null ? 0 : other.idList.indexOf(id) + 1, attributes }));
        }
      }
      return changes.sort((a, b) => a.index - b.index);
    }
    if (this.blockAttributes === other.blockAttributes) {
      if (this.sameContent(other)) return [];
      if (targets !== undefined) {
        // With the same attributes, only line breaks inserted since start new paragraphs, all without attributes.
        const starts: number[] = [];
        for (const id of targets) {
          if (other.idList.has(id) && !this.idList.has(id) && other.valueFor(id) === "\n") starts.push(other.idList.indexOf(id) + 1);
        }
        return starts.sort((a, b) => a - b).map((index) => Object.freeze({ index, attributes: NO_ATTRIBUTES }));
      }
    }
    for (const { id, index, attributes } of other.blockList()) {
      let before: TextAttributes | undefined;
      if (id === null) before = this.blockAttributesOf(null);
      else if (align === undefined) before = this.idList.has(id) ? this.blockAttributesOf(id) : undefined;
      else {
        // The line break the reader sees here, which can be another one with the same text.
        const at = align(index - 1);
        before = at === undefined ? undefined : this.blockAttributesOf(this.idList.at(at));
      }
      if (before === undefined || !jsonEquals(before, attributes)) changes.push(Object.freeze({ index, attributes }));
    }
    return changes;
  }

  /** Whether every paragraph seen on both sides has the same attributes; requires the same content. */
  private sameBlocks(other: TextState): boolean {
    if (this.blockAttributes === other.blockAttributes) return true;
    return this.blocksTo(other).length === 0;
  }

  /** Applies a mark; unknown anchors are a conflict, and the start must come before the end. */
  mark(operation: TextMarkOperation): TextState {
    return new TextState(this.idList, this.valueStore, addMark(this.idList, this.marks, operation), this.blockAttributes, this.embedsById);
  }

  private attributesByKnownIndex(): TextAttributes[] {
    return this.knownAttributeCache ??= knownAttributes(this.idList, this.marks);
  }

  /** The attributes of a visible element. */
  attributesAt(index: number): TextAttributes {
    if (this.marks.length === 0) return NO_ATTRIBUTES;
    const known = this.idList.knownIds.indexOf(this.idList.at(index));
    return this.knownAttributeCache?.[known] ?? attributesAtKnown(this.idList, this.marks, known);
  }

  /** Every visible element's ID, in order. */
  visibleIds(): ElementId[] {
    return [...this.idList];
  }

  /** Every visible element's attributes, in order. */
  visibleAttributes(): TextAttributes[] {
    return Array.from(this.formatted(), ({ attributes }) => attributes);
  }

  /** The attributes of a known element, visible or deleted. */
  attributesOf(id: Readonly<ElementId>): TextAttributes {
    if (this.marks.length === 0) return NO_ATTRIBUTES;
    return this.attributesByKnownIndex()[this.idList.knownIds.indexOf(id)]!;
  }

  /** Visits every visible element in order with its attributes. */
  private *formatted(): IterableIterator<{ id: ElementId; attributes: TextAttributes }> {
    const attributes = this.marks.length === 0 ? undefined : this.attributesByKnownIndex();
    let known = 0;
    for (const { bunchId, startCounter, count, isDeleted } of this.idList.save()) {
      if (!isDeleted) {
        for (let offset = 0; offset < count; offset++) {
          yield { id: { bunchId, counter: startCounter + offset }, attributes: attributes?.[known + offset] ?? NO_ATTRIBUTES };
        }
      }
      known += count;
    }
  }

  /** The runs of equal attributes of `count` visible elements from `index`. */
  toDeltaRange(index: number, count: number): readonly DeltaRun[] {
    const elements = function* (state: TextState): IterableIterator<{ id: ElementId; attributes: TextAttributes }> {
      for (let position = index; position < index + count; position++) {
        yield { id: state.idList.at(position), attributes: state.attributesAt(position) };
      }
    };
    return this.deltaRuns(elements(this));
  }

  /** Runs of equal attributes; each embed is a run of its own, with its object as `insert`. */
  private deltaRuns(elements: Iterable<{ id: ElementId; attributes: TextAttributes }>): readonly DeltaRun[] {
    const runs: { insert: string | Readonly<Record<string, EmbedJson>>; attributes: TextAttributes }[] = [];
    for (const { id, attributes } of elements) {
      const embed = this.embedOf(id);
      if (embed !== undefined) { runs.push({ insert: embedObject(embed), attributes }); continue; }
      const last = runs.at(-1);
      if (last !== undefined && typeof last.insert === "string" && (last.attributes === attributes || jsonEquals(last.attributes, attributes))) {
        last.insert += this.valueFor(id);
      } else runs.push({ insert: this.valueFor(id), attributes });
    }
    return Object.freeze(runs.map(({ insert, attributes }) =>
      Object.freeze(attributes === NO_ATTRIBUTES ? { insert } : { insert, attributes })));
  }

  /**
   * The paragraphs that `count` visible elements from `index` touch, whole: the one holding
   * `index`, and each one a line break among the first `count - 1` elements starts.
   */
  blockListRange(index: number, count: number): { id: ElementId | null; index: number; length: number; attributes: TextAttributes }[] {
    let startIndex = index;
    while (startIndex > 0 && this.valueFor(this.idList.at(startIndex - 1)) !== "\n") startIndex--;
    let start: ElementId | null = startIndex === 0 ? null : this.idList.at(startIndex - 1);
    const blocks: { id: ElementId | null; index: number; length: number; attributes: TextAttributes }[] = [];
    const last = Math.max(index, index + count - 1);
    for (let position = startIndex; ; position++) {
      if (position === this.length || this.valueFor(this.idList.at(position)) === "\n") {
        blocks.push({ id: start, index: startIndex, length: position - startIndex, attributes: this.blockAttributesOf(start) });
        // A line break at or after the range's last element ends the last paragraph it touches.
        if (position >= last || position === this.length) return blocks;
        start = this.idList.at(position);
        startIndex = position + 1;
      }
    }
  }

  /** The visible text as runs of equal attributes. */
  toDelta(): readonly DeltaRun[] {
    return this.deltaRuns(this.formatted());
  }

  /** The visible elements between two gaps, in order. */
  visibleIdsBetween(start: Cursor, end: Cursor): ElementId[] {
    const from = gapRank(this.idList, start), to = gapRank(this.idList, end), ids: ElementId[] = [];
    let known = 0;
    for (const { bunchId, startCounter, count, isDeleted } of this.idList.save()) {
      for (let offset = 0; offset < count; offset++, known++) {
        if (!isDeleted && from < 4 * known && 4 * known < to) ids.push({ bunchId, counter: startCounter + offset });
      }
    }
    return ids;
  }

  /** Whether a mark can go from `start` to `end`: both are known here, in this order. */
  canMark(start: Cursor, end: Cursor): boolean {
    const known = ({ anchor }: Cursor) => anchor === null || this.knows(anchor);
    return known(start) && known(end) && gapRank(this.idList, start) < gapRank(this.idList, end);
  }

  /** Whether `other` has the same elements, values and embeds, so only marks can differ. */
  private sameContent(other: TextState): boolean {
    return this.idList === other.idList && this.valueStore === other.valueStore && this.embedsById === other.embedsById;
  }

  /** Embeds in `other` that are new or hold another value than here, by their index in `other`. */
  private embedsTo(other: TextState, align?: (index: number) => number | undefined): TextEmbedChange[] {
    if (this.embedsById === other.embedsById) return [];
    const changes: TextEmbedChange[] = [];
    for (const [key, embed] of other.embedsById.entries()) {
      const index = other.idList.indexOf(embed.id);
      let was: StoredEmbed | undefined;
      if (align === undefined) was = this.embedsById.get(key);
      else {
        // The embed the reader sees here, which can be another one of the same kind.
        const at = align(index);
        was = at === undefined ? undefined : this.embedOf(this.idList.at(at));
      }
      if (was !== undefined && was.key === embed.key && jsonEquals(was.value, embed.value)) continue;
      changes.push(Object.freeze({ index, embed: embedObject(embed) }));
    }
    return changes.sort((a, b) => a.index - b.index);
  }

  /**
   * For the same content, the visible elements whose attributes differ, with `other`'s attributes.
   * Only elements inside the ranges of marks one side lacks are compared.
   */
  private *markChanges(other: TextState): IterableIterator<{ index: number; attributes: TextAttributes }> {
    if (sameMarks(this.marks, other.marks)) return;
    const intervals = changedIntervals(this.idList, this.marks, other.marks);
    const before = this.attributesByKnownIndex(), after = other.attributesByKnownIndex();
    let known = 0, visible = 0, next = 0;
    for (const { count, isDeleted } of this.idList.save()) {
      for (let offset = 0; offset < count; offset++, known++) {
        const position = 4 * known;
        while (next < intervals.length && intervals[next]![1] < position) next++;
        const interval = intervals[next];
        if (!isDeleted && interval !== undefined && interval[0] < position) {
          const was = before[known]!, is = after[known]!;
          if (was !== is && !jsonEquals(was, is)) yield { index: visible, attributes: is };
        }
        if (!isDeleted) visible++;
      }
    }
  }

  /** Runs in `other` whose attributes differ from here, and every run inserted since. */
  private formatsTo(
    other: TextState, targets?: Iterable<Readonly<ElementId>>, align?: (index: number) => number | undefined,
  ): TextFormatChange[] {
    if (this.marks.length === 0 && other.marks.length === 0) return [];
    const formats: TextFormatChange[] = [];
    const add = (index: number, attributes: TextAttributes) => {
      const last = formats.at(-1);
      if (last !== undefined && last.index + last.count === index && jsonEquals(last.attributes, attributes)) {
        formats[formats.length - 1] = { ...last, count: last.count + 1 };
      } else {
        formats.push({ index, count: 1, attributes });
      }
    };
    if (this.sameContent(other)) {
      for (const { index, attributes } of this.markChanges(other)) add(index, attributes);
    } else if (targets !== undefined && sameMarks(this.marks, other.marks)) {
      // Equal marks give every element seen on both sides the same attributes: report insertions only.
      const inserted: number[] = [];
      for (const id of targets) if (other.idList.has(id) && !this.idList.has(id)) inserted.push(other.idList.indexOf(id));
      for (const index of inserted.sort((a, b) => a - b)) add(index, other.attributesAt(index));
    } else if (align !== undefined) {
      // What the reader sees at each position, which can be another element with the same text.
      const before = this.visibleAttributes();
      let index = 0;
      for (const { attributes } of other.formatted()) {
        const at = align(index);
        if (at === undefined || !jsonEquals(before[at], attributes)) add(index, attributes);
        index++;
      }
    } else {
      const before = new Map<string, TextAttributes>();
      for (const { id, attributes } of this.formatted()) before.set(idKey(id), attributes);
      let index = 0;
      for (const { id, attributes } of other.formatted()) {
        const previous = before.get(idKey(id));
        if (previous === undefined || !jsonEquals(previous, attributes)) add(index, attributes);
        index++;
      }
    }
    return formats.map((format) => Object.freeze(format));
  }

  *values(): IterableIterator<string> {
    const valueFor = this.valueReader();
    for (const id of this.idList) yield valueFor(id);
  }

  toString(): string {
    const valueFor = this.valueReader();
    let result = "";
    for (const id of this.idList) result += valueFor(id);
    return result;
  }

  /**
   * What `changesTo` compares: the value, or for an embed its kind after U+FFFC, which no one-code-point
   * value equals. A new value for the same kind is an `embeds` entry, not a change.
   */
  private tokenFor(id: Readonly<ElementId>): string {
    const embed = this.embedOf(id);
    return embed === undefined ? this.valueFor(id) : EMBED_CHARACTER + embed.key;
  }

  /** Removing all targets must leave the same ordered elements on both sides. */
  changesTo(other: TextState, targetIds?: Iterable<Readonly<ElementId>>): TextChangeEvent {
    const changes: TextChange[] = [];
    // Read twice: once for content, once for formats.
    const targets = targetIds === undefined ? undefined : [...targetIds];
    const result = (): TextChangeEvent => {
      const align = changes.length === 0 ? (index: number) => index : alignment(changes);
      const formats = this === other ? [] : this.formatsTo(other, targets, align);
      const blocks = this === other ? [] : this.blocksTo(other, targets, align);
      const embeds = this === other ? [] : this.embedsTo(other, align);
      return Object.freeze({ beforeLength: this.length, afterLength: other.length,
        changes: Object.freeze(changes.reverse()), ...(formats.length === 0 ? {} : { formats: Object.freeze(formats) }),
        ...(blocks.length === 0 ? {} : { blocks: Object.freeze(blocks) }),
        ...(embeds.length === 0 ? {} : { embeds: Object.freeze(embeds) }) });
    };
    if (this === other || this.sameContent(other)) return result();

    if (targets === undefined) {
      const before = [...this.idList].map((id) => this.tokenFor(id)), after = [...other.idList].map((id) => other.tokenFor(id));
      let start = 0, endBefore = before.length, endAfter = after.length;
      while (start < endBefore && start < endAfter && before[start] === after[start]) start++;
      while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
        endBefore--; endAfter--;
      }
      if (endBefore !== start || endAfter !== start) changes.push(Object.freeze({
        index: start, deleteCount: endBefore - start, insert: Object.freeze(after.slice(start, endAfter).map(valueOfToken)),
      }));
      return result();
    }

    const before: Array<{ index: number; value: string }> = [];
    const after: Array<{ index: number; value: string }> = [];
    for (const id of targets) {
      if (this.idList.has(id)) before.push({ index: this.idList.indexOf(id), value: this.tokenFor(id) });
      if (other.idList.has(id)) after.push({ index: other.idList.indexOf(id), value: other.tokenFor(id) });
    }
    before.sort((a, b) => a.index - b.index);
    after.sort((a, b) => a.index - b.index);
    // Skip untouched gaps, then replace adjacent target runs in original coordinates.
    let left = 0, right = 0, beforeIndex = 0, afterIndex = 0;
    while (left < before.length || right < after.length) {
      const gap = Math.min((before[left]?.index ?? this.length) - beforeIndex,
        (after[right]?.index ?? other.length) - afterIndex);
      if (gap < 0) return this.changesTo(other);
      beforeIndex += gap; afterIndex += gap;
      const index = beforeIndex, removed: string[] = [], insert: string[] = [];
      while (before[left]?.index === beforeIndex) {
        removed.push(before[left++]!.value); beforeIndex++;
      }
      while (after[right]?.index === afterIndex) {
        insert.push(after[right++]!.value); afterIndex++;
      }
      if (removed.length === 0 && insert.length === 0) return this.changesTo(other);
      if (removed.length !== insert.length || removed.some((value, offset) => value !== insert[offset])) {
        changes.push(Object.freeze({ index, deleteCount: removed.length, insert: Object.freeze(insert.map(valueOfToken)) }));
      }
    }
    if (this.length - beforeIndex !== other.length - afterIndex) return this.changesTo(other);
    // Equal-length edits at different offsets can merely redistribute identical characters.
    if (this.length === other.length && changes.some((change) => change.deleteCount !== change.insert.length)) {
      return this.changesTo(other);
    }
    return result();
  }

  /** Requires complete replay on both sides, with differences confined to these targets. */
  visibleEqualsAt(other: TextState, operations: readonly TextOperation[]): boolean {
    if (this === other) return true;
    if (this.length !== other.length) return false;
    // Equal marks give elements seen on both sides equal attributes; a mark can change any of them.
    // Paragraph attributes too.
    if (!sameMarks(this.marks, other.marks) || this.blockAttributes !== other.blockAttributes ||
      operations.some((operation) => operation.type === "text/mark" || operation.type === "text/block" ||
        operation.type === "text/embed" || operation.type === "text/set")) {
      return this.visibleEquals(other);
    }

    const sameValue = (id: Readonly<ElementId>): boolean => {
      const present = this.idList.has(id);
      if (present !== other.idList.has(id)) return false;
      return !present || this.valueFor(id) === other.valueFor(id);
    };
    for (const operation of operations) {
      if (operation.type === "text/insert") {
        let counter = operation.id.counter;
        for (const _ of operation.value) {
          if (!sameValue({ bunchId: operation.id.bunchId, counter: counter++ })) return false;
        }
      } else if (operation.type === "text/delete") {
        for (const range of operation.ranges) {
          for (const id of idsInRange(range.start, range.count)) {
            if (!sameValue(id)) return false;
          }
        }
      }
    }
    return true;
  }

  visibleEquals(other: TextState): boolean {
    if (this === other) return true;
    if (this.length !== other.length) return false;
    if (this.sameContent(other)) return this.sameBlocks(other) && this.markChanges(other).next().done === true;

    const left = this.idList.values();
    const right = other.idList.values();
    while (true) {
      const leftNext = left.next();
      const rightNext = right.next();
      if (leftNext.done || rightNext.done) {
        if (leftNext.done !== rightNext.done) return false;
        break;
      }
      if (!equalsId(leftNext.value, rightNext.value)) return false;
      const value = this.valueFor(leftNext.value);
      if (value !== other.valueFor(rightNext.value)) {
        return false;
      }
      if (value === EMBED_CHARACTER) {
        const mine = this.embedOf(leftNext.value), theirs = other.embedOf(rightNext.value);
        if (mine?.key !== theirs?.key || !jsonEquals(mine?.value ?? null, theirs?.value ?? null)) return false;
      }
    }
    if (!this.sameBlocks(other)) return false;
    if (sameMarks(this.marks, other.marks)) return true;
    const otherFormatted = other.formatted();
    for (const { attributes } of this.formatted()) {
      const next = otherFormatted.next();
      if (next.done === true || !jsonEquals(attributes, next.value.attributes)) return false;
    }
    return true;
  }

  save(): TextSnapshotData {
    const idList = Object.freeze(
      this.idList.save().map((range) => Object.freeze({ ...range }))
    );
    const values: string[] = [], boundaries: number[] = [], valueFor = this.valueReader();
    let offset = 0, previous = NaN;
    // The saved ranges already give the visible IDs in order.
    for (const { bunchId, startCounter, count, isDeleted } of idList) {
      if (isDeleted) continue;
      for (let index = 0; index < count; index++) {
        const element = valueFor({ bunchId, counter: startCounter + index });
        if (isHighSurrogate(previous) && isLowSurrogate(element.charCodeAt(0))) boundaries.push(offset);
        values.push(element);
        offset += element.length;
        previous = element.charCodeAt(element.length - 1);
      }
    }
    const embeds: TextEmbedEntry[] = [];
    if (this.embedsById.size > 0) {
      for (const id of this.idList) {
        const embed = this.embedOf(id);
        if (embed !== undefined) embeds.push(Object.freeze({ id: ownId(id), key: embed.key, value: embed.value }));
      }
    }
    return Object.freeze({ idList, value: values.join(""),
      ...(boundaries.length === 0 ? {} : { surrogateBoundaries: Object.freeze(boundaries) }),
      ...(embeds.length === 0 ? {} : { embeds: Object.freeze(embeds) }),
      ...(this.marks.length === 0 ? {} : { marks: Object.freeze(this.marks.map(ownMark)) }),
      ...(this.blockAttributes.size === 0 ? {} : { blocks: Object.freeze(this.blockList()
        .filter(({ attributes }) => attributes !== NO_ATTRIBUTES)
        .map(({ id, attributes }) => Object.freeze({ id: id === null ? null : ownId(id), attributes }))) }),
    });
  }

  /** The value of a visible element. */
  valueFor(id: Readonly<ElementId>): string {
    const value = this.valueStore.get(id);
    if (value === undefined) {
      throw new Error(`Missing value for text element id: ${idKey(id)}`);
    }
    return value;
  }

  /** `valueFor`, faster for elements read in list order. Valid for this state only. */
  private valueReader(): (id: Readonly<ElementId>) => string {
    const read = this.valueStore.reader();
    return (id) => {
      const value = read(id);
      if (value === undefined) throw new Error(`Missing value for text element id: ${idKey(id)}`);
      return value;
    };
  }
}

/**
 * A frozen copy of `copyOf` for an insertion of `length` elements, as a field to spread, or none when
 * absent: ranges in order of `offset`, apart, within the insertion.
 */
function ownCopyOf(copyOf: readonly TextCopyRange[] | undefined, length: number): { readonly copyOf?: readonly TextCopyRange[] } {
  if (copyOf === undefined) return {};
  if (!Array.isArray(copyOf)) throw new TypeError("Text copyOf must be an array");
  let end = 0;
  const ranges = copyOf.map((range: TextCopyRange) => {
    const { offset, start, count } = range;
    if (!Number.isSafeInteger(offset) || offset < end) throw new RangeError("Text copyOf offsets must increase without overlapping");
    if (!Number.isSafeInteger(count) || count < 1 || count > length - offset) throw new RangeError("Text copyOf ranges must lie within the insertion");
    if (start === null) {
      if (count !== 1) throw new RangeError("A Text copyOf range of the text start must have a count of 1");
    } else if (!Number.isSafeInteger(start.counter) || start.counter < 0 || start.counter > Number.MAX_SAFE_INTEGER - count + 1) {
      throw new RangeError("Text copyOf range end must be a safe integer");
    }
    end = offset + count;
    return Object.freeze({ offset, start: start === null ? null : ownId(start), count });
  });
  return { copyOf: Object.freeze(ranges) };
}

export function freezeTextOperation<Path extends string>(
  operation: TextInsertOperation<Path>
): TextInsertOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextDeleteOperation<Path>
): TextDeleteOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextMarkOperation<Path>
): TextMarkOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextBlockOperation<Path>
): TextBlockOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextEmbedOperation<Path>
): TextEmbedOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextSetOperation<Path>
): TextSetOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextOperation<Path>
): TextOperation<Path>;
export function freezeTextOperation<Path extends string>(
  operation: TextOperation<Path>
): TextOperation<Path> {
  if (operation.type === "text/insert") {
    return Object.freeze({
      type: operation.type,
      path: operation.path,
      before: operation.before === null ? null : ownId(operation.before),
      id: ownId(operation.id),
      value: operation.value,
      // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
      ...ownCopyOf(operation.copyOf, [...operation.value].length),
    });
  }
  if (operation.type === "text/mark") {
    const { start, end, key, value } = ownMark(operation);
    return Object.freeze({ type: operation.type, path: operation.path, start, end, key, value });
  }
  if (operation.type === "text/block") {
    const { id, key, value } = operation;
    if (typeof key !== "string" || key.length === 0) throw new Error("Text block key must be a nonempty string");
    if (value === undefined) throw new Error("Text block value must be JSON or null");
    return Object.freeze({ type: operation.type, path: operation.path, id: id === null ? null : ownId(id), key, value });
  }
  if (operation.type === "text/embed" || operation.type === "text/set") {
    const { key, value } = operation;
    if (typeof key !== "string" || key.length === 0) throw new Error("Text embed key must be a nonempty string");
    if (value === undefined || value === null) throw new Error("Text embed value must be JSON other than null");
    if (operation.type === "text/set") return Object.freeze({ type: operation.type, path: operation.path, id: ownId(operation.id), key, value });
    return Object.freeze({ type: operation.type, path: operation.path,
      before: operation.before === null ? null : ownId(operation.before), id: ownId(operation.id), key, value,
      ...ownCopyOf(operation.copyOf, 1) });
  }

  const ranges = Object.freeze(
    operation.ranges.map((range) =>
      Object.freeze({ start: ownId(range.start), count: range.count })
    )
  );
  return Object.freeze({
    type: operation.type,
    path: operation.path,
    ranges,
  });
}

/** The value a `TextState.tokenFor` token stands for. */
function valueOfToken(token: string): string {
  return token.startsWith(EMBED_CHARACTER) ? EMBED_CHARACTER : token;
}

export function compressIds(ids: readonly ElementId[]): TextIdRange[] {
  const ranges: Array<{ start: Readonly<ElementId>; count: number }> = [];
  for (const id of ids) {
    const previous = ranges.at(-1);
    if (
      previous !== undefined &&
      previous.start.bunchId === id.bunchId &&
      previous.start.counter + previous.count === id.counter
    ) {
      previous.count++;
    } else {
      ranges.push({ start: id, count: 1 });
    }
  }
  return ranges;
}

/** IDs whose visibility a Text operation can change. */
function* textOperationIds(operation: TextOperation): IterableIterator<Readonly<ElementId>> {
  if (operation.type === "text/insert") {
    let counter = operation.id.counter;
    for (const _ of operation.value) yield { bunchId: operation.id.bunchId, counter: counter++ };
  } else if (operation.type === "text/delete") {
    for (const range of operation.ranges) yield* idsInRange(range.start, range.count);
  } else if (operation.type === "text/embed" || operation.type === "text/set") yield operation.id;
}

/** For local undo, the break that replaced the text start when this insertion copied it. */
export const startSwaps = new WeakMap<TextInsertOperation, Readonly<ElementId>>();

/** Internal mutable API wrapper around a persistent TextState. */
export class RuntimeText implements Text<MarkShape, BlockShape, EmbedShape> {
  private current: TextState;
  private readonly markConfigs: MarkShape;
  private readonly blockConfigs: BlockShape;
  private readonly embedConfigs: EmbedShape;
  private readonly transact: (callback: () => void) => void;
  private readonly path: string;
  private readonly mutate: (operation: TextOperation) => void;
  private readonly idGenerator: ElementIdGenerator;
  private readonly beforeMutation: () => void;
  private bunchSeq: number;
  private readonly observers: CollectionObservers<TextState, TextChangeEvent, Readonly<ElementId>>;

  constructor(
    mutate: (operation: TextOperation) => void,
    clientId: string,
    path: string,
    initialState: TextState,
    beforeMutation: () => void,
    lastBunchSeq: number,
    beforeObserve: () => () => void,
    marks: MarkShape = {},
    blocks: BlockShape = {},
    embeds: EmbedShape = {},
    transact: (callback: () => void) => void = (callback) => { callback(); }
  ) {
    this.mutate = mutate;
    this.path = path;
    this.current = initialState;
    this.markConfigs = marks;
    this.blockConfigs = blocks;
    this.embedConfigs = embeds;
    this.transact = transact;

    this.beforeMutation = beforeMutation;
    this.observers = new CollectionObservers(() => this.current, beforeObserve, elementTargets);
    this.bunchSeq = lastBunchSeq;
    this.idGenerator = new ElementIdGenerator(() => {
      if (this.bunchSeq === Number.MAX_SAFE_INTEGER) {
        throw new Error("ID bunch sequence exhausted");
      }
      return JSON.stringify([clientId, path, ++this.bunchSeq]);
    });
  }

  get lastBunchSeq(): number {
    return this.bunchSeq;
  }

  get state(): TextState {
    return this.current;
  }

  /** Internal: makes the edits of `callback` one batch, or part of the open one. */
  together(callback: () => void): void {
    this.transact(callback);
  }

  get length(): number {
    return this.current.length;
  }

  insert(index: number, value: string): void {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (value.length === 0) return;

    this.beforeMutation();
    const before = index === 0 ? null : this.current.idAt(index - 1);
    const operation = freezeTextOperation({
      type: "text/insert",
      path: this.path,
      before,
      // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
      id: this.idGenerator.generateAfter(before, [...value].length),
      value,
    });
    this.current = this.current.insert(operation);
    this.mutate(operation);
  }

  delete(index: number, count = 1): void {
    requireNumber(index, "Index");
    requireNumber(count, "Delete count");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError(`Invalid delete count: ${count}`);
    }
    if (count > this.length - index) {
      throw new RangeError(
        `Delete range out of bounds: ${index} + ${count} (length: ${this.length})`
      );
    }
    if (count === 0) return;

    this.beforeMutation();
    const operation = freezeTextOperation({
      type: "text/delete",
      path: this.path,
      ranges: compressIds(this.current.ids(index, count)),
    });
    this.current = this.current.delete(operation);
    this.mutate(operation);
  }

  format(index: number, count: number, key: string, value: JsonValue | null): void {
    requireNumber(index, "Index");
    requireNumber(count, "Count");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`Invalid format count: ${count}`);
    if (count > this.length - index) {
      throw new RangeError(`Format range out of bounds: ${index} + ${count} (length: ${this.length})`);
    }
    if (typeof key !== "string") throw new TypeError("Mark key must be a string");
    const config = Object.hasOwn(this.markConfigs, key) ? this.markConfigs[key] : undefined;
    if (config === undefined) throw new Error(`Unknown mark for ${this.path}: ${key}`);
    if (value !== null) {
      validateJsonValue(value, [this.path, key]);
      checkPayload(config.payload, value, [this.path, key]);
    }
    if (count === 0) return;

    this.beforeMutation();
    const { expand } = config;
    const operation = freezeTextOperation({
      type: "text/mark",
      path: this.path,
      start: this.current.cursorAt(index, expand === "before" || expand === "both" ? "left" : "right"),
      end: this.current.cursorAt(index + count, expand === "after" || expand === "both" ? "right" : "left"),
      key,
      value,
    });
    this.current = this.current.mark(operation);
    this.mutate(operation);
  }

  insertEmbed(index: number, key: string, value: EmbedJson): void {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    this.checkEmbed(key, value);
    this.beforeMutation();
    const before = index === 0 ? null : this.current.idAt(index - 1);
    this.writeEmbed(before, this.idGenerator.generateAfter(before, 1), key, value);
  }

  setEmbed(index: number, value: EmbedJson): void {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    const id = this.current.idAt(index);
    const embed = this.current.embedOf(id);
    if (embed === undefined) throw new TypeError(`Not an embed at ${this.path}[${index}]`);
    this.checkEmbed(embed.key, value);
    if (jsonEquals(embed.value, value)) return;
    this.beforeMutation();
    this.writeSet(id, embed.key, value);
  }

  embedAt(index: number): Readonly<Record<string, EmbedJson>> | undefined {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    return this.current.embedAt(index);
  }

  /** Checks an embed's kind against the schema and its value against the kind's payload. */
  private checkEmbed(key: string, value: JsonValue): void {
    if (typeof key !== "string") throw new TypeError("Embed key must be a string");
    const config = Object.hasOwn(this.embedConfigs, key) ? this.embedConfigs[key] : undefined;
    if (config === undefined) throw new Error(`Unknown embed for ${this.path}: ${key}`);
    if (value === null) throw new TypeError("Embed value must be JSON other than null");
    validateJsonValue(value, [this.path, key]);
    checkPayload(config.payload, value, [this.path, key]);
  }

  private writeEmbed(
    before: Readonly<ElementId> | null, id: Readonly<ElementId>, key: string, value: EmbedJson, copyOf?: readonly TextCopyRange[]
  ): void {
    const operation = freezeTextOperation({ type: "text/embed", path: this.path, before, id, key, value, ...(copyOf === undefined ? {} : { copyOf }) });
    this.current = this.current.embed(operation);
    this.mutate(operation);
  }

  private writeSet(id: Readonly<ElementId>, key: string, value: EmbedJson): void {
    const operation = freezeTextOperation({ type: "text/set", path: this.path, id, key, value });
    this.current = this.current.set(operation);
    this.mutate(operation);
  }

  attributesAt(index: number): TextAttributes {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    return this.current.attributesAt(index);
  }

  toDelta(index?: number, count?: number): readonly TextDeltaOp<MarkShape, EmbedShape>[] {
    if (index === undefined && count === undefined) return this.current.toDelta();
    const [from, length] = this.range(index ?? 0, count);
    return this.current.toDeltaRange(from, length);
  }

  /** Checks an optional read range: `index` in `0..length`, `count` to the end by default. */
  private range(index: number, count: number | undefined): [number, number] {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (count === undefined) return [index, this.length - index];
    requireNumber(count, "Count");
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`Invalid count: ${count}`);
    if (count > this.length - index) throw new RangeError(`Range out of bounds: ${index} + ${count} (length: ${this.length})`);
    return [index, count];
  }

  formatBlocks(index: number, count: number, key: string, value: JsonValue | null): void {
    requireNumber(index, "Index");
    requireNumber(count, "Count");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`Invalid format count: ${count}`);
    if (count > this.length - index) {
      throw new RangeError(`Format range out of bounds: ${index} + ${count} (length: ${this.length})`);
    }
    if (typeof key !== "string") throw new TypeError("Block attribute key must be a string");
    const config = Object.hasOwn(this.blockConfigs, key) ? this.blockConfigs[key] : undefined;
    if (config === undefined) throw new Error(`Unknown block attribute for ${this.path}: ${key}`);
    if (value !== null) {
      validateJsonValue(value, [this.path, key]);
      checkPayload(config.payload, value, [this.path, key]);
    }
    // The paragraph holding the range's start, then each one a line break inside the range starts.
    const starts: (ElementId | null)[] = [this.current.blockStartAt(index)];
    for (let position = index; position < index + count - 1; position++) {
      const id = this.current.idAt(position);
      if (this.current.valueFor(id) === "\n") starts.push(id);
    }
    const changed = starts.filter((id) => !jsonEquals(attributeValue(this.current.blockAttributesOf(id), key) ?? null, value));
    if (changed.length === 0) return;
    // One batch for the whole range.
    this.transact(() => {
      for (const id of changed) {
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/block", path: this.path, id, key, value });
        this.current = this.current.block(operation);
        this.mutate(operation);
      }
    });
  }

  blockAt(index: number): TextAttributes {
    requireNumber(index, "Index");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    return this.current.blockAttributesOf(this.current.blockStartAt(index));
  }

  blocks(index?: number, count?: number): readonly TextBlock[] {
    const list = index === undefined && count === undefined
      ? this.current.blockList()
      : this.current.blockListRange(...this.range(index ?? 0, count));
    return Object.freeze(list.map(({ index: start, length, attributes }) => Object.freeze({ index: start, length, attributes })));
  }

  moveBlocks(index: number, count: number, to: number): void {
    requireNumber(index, "Index");
    requireNumber(count, "Count");
    requireNumber(to, "Target");
    const state = this.current;
    const blocks = state.blockList();
    if (!Number.isSafeInteger(index) || index < 0 || index > blocks.length) {
      throw new RangeError(`Paragraph index out of bounds: ${index} (paragraphs: ${blocks.length})`);
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > blocks.length - index) {
      throw new RangeError(`Invalid paragraph count: ${count} from ${index} (paragraphs: ${blocks.length})`);
    }
    if (!Number.isSafeInteger(to) || to < 0 || to > blocks.length) {
      throw new RangeError(`Target paragraph out of bounds: ${to} (paragraphs: ${blocks.length})`);
    }
    // Moving next to themselves changes nothing.
    if (count === 0 || (to >= index && to <= index + count)) return;

    /** One element of the copy: a copy of `source`, or a new line break. */
    type Piece = { readonly source: ElementId } | { readonly lineBreak: TextAttributes };
    const content = (block: number) => state.ids(blocks[block]!.index, blocks[block]!.length);
    const deleted: ElementId[] = [];
    const pieces: Piece[] = [];
    // The first paragraph has no line break before it: its attributes are kept under `null`.
    let firstAttributes: TextAttributes | undefined;
    for (let block = index; block < index + count; block++) {
      const start = blocks[block]!.id;
      if (start !== null) {
        deleted.push(start);
        // Moved to the top, the first moved paragraph becomes the first one.
        if (!(to === 0 && block === index)) pieces.push({ source: start });
      } else {
        pieces.push({ lineBreak: blocks[0]!.attributes });
      }
      for (const id of content(block)) {
        deleted.push(id);
        pieces.push({ source: id });
      }
    }
    if (index === 0) {
      // The paragraph after the moved ones becomes the first: its line break goes, its attributes stay.
      const next = blocks[count]!.id!;
      deleted.push(next);
      firstAttributes = blocks[count]!.attributes;
    } else if (to === 0) {
      // The old first paragraph now follows the moved ones, after a new line break.
      pieces.push({ lineBreak: blocks[0]!.attributes });
      firstAttributes = blocks[index]!.attributes;
    }
    // The copy goes right after the last element before paragraph `to`, which may be a deleted one.
    const anchorIndex = to === blocks.length ? state.length - 1 : to === 0 ? -1 : blocks[to]!.index - 2;
    let before: Readonly<ElementId> | null = anchorIndex < 0 ? null : state.idAt(anchorIndex);
    const sourceAttributes = pieces.map((piece) => "source" in piece ? state.attributesAt(state.indexOf(piece.source)) : NO_ATTRIBUTES);

    this.transact(() => {
      this.beforeMutation();
      const removal = freezeTextOperation({ type: "text/delete", path: this.path, ranges: compressIds(deleted) });
      this.current = this.current.delete(removal);
      this.mutate(removal);

      // Insert runs of characters, and each embed on its own, each copy naming its source.
      const inserted: ElementId[] = [];
      let run: Piece[] = [];
      const valueOf = (piece: Piece) => "source" in piece ? state.valueFor(piece.source) : "\n";
      const flush = () => {
        if (run.length === 0) return;
        const value = run.map(valueOf).join("");
        const copyOf: TextCopyRange[] = [];
        run.forEach((piece, offset) => {
          // A new line break takes the place of the text start.
          if (!("source" in piece)) { copyOf.push({ offset, start: null, count: 1 }); return; }
          const last = copyOf.at(-1);
          if (last !== undefined && last.start !== null && last.start.bunchId === piece.source.bunchId &&
            last.start.counter + last.count === piece.source.counter && last.offset + last.count === offset) {
            copyOf[copyOf.length - 1] = { ...last, count: last.count + 1 };
          } else {
            copyOf.push({ offset, start: piece.source, count: 1 });
          }
        });
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/insert", path: this.path, before,
          id: this.idGenerator.generateAfter(before, run.length), value, ...(copyOf.length === 0 ? {} : { copyOf }) });
        if (copyOf.some(({ start }) => start === null)) startSwaps.set(operation, index === 0 ? deleted.at(-1)! : deleted[0]!);
        this.current = this.current.insert(operation);
        this.mutate(operation);
        for (let offset = 0; offset < run.length; offset++) inserted.push({ bunchId: operation.id.bunchId, counter: operation.id.counter + offset });
        before = inserted.at(-1)!;
        run = [];
      };
      for (const piece of pieces) {
        const embed = "source" in piece ? state.embedOf(piece.source) : undefined;
        if (embed === undefined || !("source" in piece)) {
          // Separate surrogate halves would join into one code point in one insertion, so they go in two.
          const last = run.at(-1);
          const left = last === undefined ? "" : valueOf(last);
          if (isHighSurrogate(left.charCodeAt(left.length - 1)) && isLowSurrogate(valueOf(piece).charCodeAt(0))) flush();
          run.push(piece);
          continue;
        }
        flush();
        this.beforeMutation();
        const id = this.idGenerator.generateAfter(before, 1);
        const operation = freezeTextOperation({ type: "text/embed", path: this.path, before, id, key: embed.key, value: embed.value,
          copyOf: [{ offset: 0, start: piece.source, count: 1 }] });
        this.current = this.current.embed(operation);
        this.mutate(operation);
        inserted.push({ bunchId: id.bunchId, counter: id.counter });
        before = id;
      }
      flush();

      // Paragraph attributes: each copied line break keeps its paragraph's, each new one takes the
      // first paragraph's, and the first paragraph takes those of the one that now comes first.
      const setBlock = (id: Readonly<ElementId> | null, wanted: TextAttributes) => {
        const current = this.current.blockAttributesOf(id);
        for (const key of new Set([...Object.keys(current), ...Object.keys(wanted)])) {
          const value = attributeValue(wanted, key) ?? null;
          if (jsonEquals(attributeValue(current, key) ?? null, value)) continue;
          this.beforeMutation();
          const operation = freezeTextOperation({ type: "text/block", path: this.path, id, key, value });
          this.current = this.current.block(operation);
          this.mutate(operation);
        }
      };
      pieces.forEach((piece, offset) => {
        if ("lineBreak" in piece) setBlock(inserted[offset]!, piece.lineBreak);
        else if (state.valueFor(piece.source) === "\n") setBlock(inserted[offset]!, state.blockAttributesOf(piece.source));
      });
      if (firstAttributes !== undefined) setBlock(null, firstAttributes);

      // Marks: the copy reads as its source did, whatever it took from its new neighbors.
      const first = this.current.indexOf(inserted[0]!);
      for (const key of Object.keys(this.markConfigs)) {
        let from = 0;
        while (from < pieces.length) {
          const wanted = attributeValue(sourceAttributes[from]!, key) ?? null;
          let end = from + 1;
          while (end < pieces.length && jsonEquals(attributeValue(sourceAttributes[end]!, key) ?? null, wanted)) end++;
          // Only where the copy differs from what it should read.
          let at = from;
          while (at < end) {
            if (jsonEquals(attributeValue(this.current.attributesAt(first + at), key) ?? null, wanted)) { at++; continue; }
            let stop = at + 1;
            while (stop < end && !jsonEquals(attributeValue(this.current.attributesAt(first + stop), key) ?? null, wanted)) stop++;
            this.format(first + at, stop - at, key, wanted);
            at = stop;
          }
          from = end;
        }
      }
    });
  }

  /** ID-targeted writes for the undo manager; each records one operation like the index-based API. */
  [historyWriter]() {
    return {
      /**
       * Inserts `value` right after the `before` element, which may be a tombstone, marking what it
       * copies when it moves text; returns the first new ID.
       */
      insertAfter: (before: Readonly<ElementId> | null, value: string, copyOf?: readonly TextCopyRange[]): Readonly<ElementId> => {
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/insert", path: this.path, before,
          // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
          id: this.idGenerator.generateAfter(before, [...value].length), value, ...(copyOf === undefined ? {} : { copyOf }) });
        this.current = this.current.insert(operation);
        this.mutate(operation);
        return operation.id;
      },
      /** Inserts an embed right after the `before` element, which may be a tombstone; returns its ID. */
      insertEmbedAfter: (
        before: Readonly<ElementId> | null, key: string, value: EmbedJson, copyOf?: readonly TextCopyRange[]
      ): Readonly<ElementId> => {
        this.beforeMutation();
        const id = this.idGenerator.generateAfter(before, 1);
        this.writeEmbed(before, id, key, value, copyOf);
        return id;
      },
      /** Sets the value of the embed `id`. */
      set: (id: Readonly<ElementId>, key: string, value: EmbedJson): void => {
        this.beforeMutation();
        this.writeSet(id, key, value);
      },
      delete: (ids: readonly Readonly<ElementId>[]): void => {
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/delete", path: this.path, ranges: compressIds(ids) });
        this.current = this.current.delete(operation);
        this.mutate(operation);
      },
      /** Sets a paragraph attribute on the paragraph a line break starts, or the first for `null`. */
      block: (id: Readonly<ElementId> | null, key: string, value: JsonValue | null): void => {
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/block", path: this.path, id, key, value });
        this.current = this.current.block(operation);
        this.mutate(operation);
      },
      /** Sets `key` between two gaps, which must be known here. */
      mark: (start: Cursor, end: Cursor, key: string, value: JsonValue | null): void => {
        this.beforeMutation();
        const operation = freezeTextOperation({ type: "text/mark", path: this.path, start, end, key, value });
        this.current = this.current.mark(operation);
        this.mutate(operation);
      },
    };
  }

  values(): IterableIterator<string> {
    return this.current.values();
  }

  toString(): string {
    return this.current.toString();
  }

  cursorAt(index: number, bind?: Cursor["bind"]): Cursor {
    return this.current.cursorAt(index, bind);
  }

  cursorIndex(cursor: Cursor): number | undefined {
    return this.current.cursorIndex(cursor);
  }

  rangeAt(index: number, count: number): CursorRange {
    requireNumber(index, "Index");
    requireNumber(count, "Count");
    if (!Number.isSafeInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`Index out of bounds: ${index} (length: ${this.length})`);
    }
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`Invalid count: ${count}`);
    if (count > this.length - index) throw new RangeError(`Range out of bounds: ${index} + ${count} (length: ${this.length})`);
    return Object.freeze({ from: this.current.cursorAt(index, "right"), to: this.current.cursorAt(index + count, "left") });
  }

  rangeIndex(range: CursorRange): { readonly index: number; readonly count: number } | undefined {
    if (typeof range !== "object" || range === null) throw new TypeError("Range must be an object");
    const from = this.current.cursorIndex(range.from), to = this.current.cursorIndex(range.to);
    if (from === undefined || to === undefined) return undefined;
    // Once its elements are deleted, the ends can cross: the range is empty where they meet.
    return Object.freeze({ index: Math.min(from, to), count: Math.max(0, to - from) });
  }

  observe(listener: (event: TextChangeEvent) => void): () => void {
    return this.observers.observe(listener);
  }

  track(operation: TextOperation): void {
    this.observers.track(textOperationIds(operation));
  }

  requireFullComparison(): void {
    this.observers.requireFullComparison();
  }

  get hasPendingObservers(): boolean {
    return this.observers.hasPending;
  }

  flushObservers(): void {
    this.observers.flush();
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.values();
  }

  restore(state: TextState): void {
    this.current = state;
  }

  visibleEquals(state: TextState): boolean {
    return this.current.visibleEquals(state);
  }
}
