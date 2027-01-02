import type { ElementId } from "articulated";
import type { Cursor } from "./cursor.ts";
import { CELL, type JsonValue, type MapSchema, type SchemaShape, type TextSchema } from "./schema.ts";
import type { CollectionState } from "./state.ts";
import type { DocumentOperation, ServerCommit, ServerHistoryEntry } from "./runtime.ts";
import { applyOperations } from "./state.ts";
import { localBunchSeq } from "./namespace.ts";
import { isJsonObject, jsonEquals } from "./json.ts";
import { applyMapUpdate, isMapOperation, MapState, type MapOperation, type MapSetOperation } from "./map.ts";
import { attributeValue } from "./marks.ts";
import { TextState, type TextCopy, type TextCopyRange, type TextIdRange } from "./text.ts";

export type TextPath<S extends SchemaShape> = { [K in keyof S]: S[K] extends TextSchema ? K : never }[keyof S] & string;
type MapPath<S extends SchemaShape> = { [K in keyof S]: S[K] extends MapSchema ? K : never }[keyof S] & string;

/** Text a batch typed in place of text that a concurrent commit had already deleted. */
export interface LostReplacement {
  /** Where it was typed: right after the element before it. */
  readonly at: Cursor;
  /** The typed text. */
  readonly text: string;
  /** Its elements, ready for a `text/delete`. */
  readonly ranges: readonly TextIdRange[];
}

/**
 * What other writers changed after the last commit a batch's writer had seen: edits made at the
 * same time as the batch, which its writer could not take into account.
 */
export interface ConcurrentChanges<S extends SchemaShape> {
  /** The other writers' commits after the batch's `baseSeq`, oldest first. */
  readonly commits: readonly ServerCommit<DocumentOperation<S>>[];
  /** Map or CounterMap keys those commits set, updated, deleted or added to. */
  keys(path: Extract<keyof S, string>): ReadonlySet<string>;
  /** Whether those commits inserted this List or Text element. */
  inserted(path: Extract<keyof S, string>, id: Readonly<ElementId>): boolean;
  /** Whether those commits deleted this List or Text element. */
  deleted(path: Extract<keyof S, string>, id: Readonly<ElementId>): boolean;
  /**
   * Text elements that, once `operations` apply, sit inside a deletion they were concurrent with:
   * their nearest neighbors, as the writer who deleted them saw the text, were both deleted by
   * edits concurrent with them. That is text this batch typed into what other writers deleted
   * meanwhile, and text other writers typed into what this batch deletes. Text typed right before
   * or after the deleted text is not inside it.
   */
  textInsideDeletions(path: TextPath<S>, operations: readonly DocumentOperation<S>[]): readonly ElementId[];
  /**
   * Runs of text that `operations` type right before or after text they delete, where a concurrent
   * commit had already deleted that text: a replacement of text that another writer replaced or
   * deleted first.
   */
  lostReplacements(path: TextPath<S>, operations: readonly DocumentOperation<S>[]): readonly LostReplacement[];
  /**
   * `operations`, following the paragraphs that `text.moveBlocks()` moved at the same time, so that
   * text typed in a moved paragraph lands in its copy, whichever arrived first:
   *
   * - What `operations` type, delete, format or set in text a concurrent commit moved goes to its
   *   copy instead, moved twice to its last copy.
   * - Text concurrent commits typed in text `operations` move is deleted and typed again in the
   *   copy, as are their changes to paragraph attributes, marks and embeds there. What
   *   `operations` copy of text a concurrent commit deleted, or moved first, is deleted.
   *
   * A copy counts as a move only when the commit that made it deleted what it copies. Operations
   * at other paths are returned as they are. Call it once per batch.
   */
  followMoves(path: TextPath<S>, operations: readonly DocumentOperation<S>[]): readonly DocumentOperation<S>[];
  /**
   * `operations`, with each `set()` of a Map value merged with what other writers changed in it
   * since its writer saw it: the value its writer saw is the one at the batch's `baseSeq`, with the
   * writer's own earlier batches applied as it sent them.
   *
   * - Where the value the writer saw, the value it sets and the server's value are all objects, the
   *   set is of the server's value with the fields the writer changed, added or removed changed the
   *   same way, by top-level field. Where both changed one field, the set wins.
   * - A set of the value the writer saw is dropped, so the server's value stays.
   * - Other sets are kept: of a value that is not an object, of a key the writer saw absent or that
   *   another writer deleted, and where the merged value fails the payload schema.
   *
   * Updates, deletes and operations at other paths are returned as they are.
   */
  mergeMapSets(path: MapPath<S>, operations: readonly DocumentOperation<S>[]): readonly DocumentOperation<S>[];
}

/**
 * The value a Map key had before a commit changed it, without `value` when the key was absent.
 * `sent` holds the batch's own operations on the key when the commit differs from them: its writer
 * went on from what it sent.
 */
export interface MapValueBefore {
  readonly path: string;
  readonly key: string;
  readonly value?: JsonValue;
  readonly sent?: readonly MapOperation[];
}

/** What the server tells `concurrentChanges` about a batch and its history. */
export interface ConcurrentSource<S extends SchemaShape> {
  /** Other writers' commits after the batch's `baseSeq`. */
  readonly commits: readonly ServerCommit<DocumentOperation<S>>[];
  readonly clientId: string;
  readonly baseSeq: number;
  /** The document before the batch. */
  readonly states: ReadonlyMap<string, CollectionState>;
  /** Retained commits after `from`, or after the oldest retained one if `from` is older. */
  readonly retained: (from: number) => { readonly from: number; readonly commits: readonly ServerHistoryEntry[] };
  /** The server sequence the batch's commit will have. */
  readonly serverSeq: number;
  /** Whether the Text at a path holds the cells of tables, where joins move parts of a paragraph. */
  readonly holdsCells: (path: string) => boolean;
  /** Whether the payload schema at a Map path accepts a value. */
  readonly validMapValue: (path: string, key: string, value: JsonValue) => boolean;
}

/** Keys and element IDs that commits changed at one path. */
interface PathChanges {
  readonly keys: Set<string>;
  readonly inserted: Set<string>;
  readonly deleted: Set<string>;
}

function elementKey(id: Readonly<ElementId>): string {
  return `${id.counter} ${id.bunchId}`;
}

/** Calls `insert` for each element `operation` inserts and `remove` for each it deletes, at `path`. */
function eachElement(
  operation: DocumentOperation<SchemaShape>,
  insert: (id: ElementId) => void,
  remove: (id: ElementId) => void
): void {
  switch (operation.type) {
    case "list/insert": case "text/embed":
      insert({ bunchId: operation.id.bunchId, counter: operation.id.counter });
      break;
    case "list/delete":
      remove({ bunchId: operation.id.bunchId, counter: operation.id.counter });
      break;
    case "text/insert": {
      // Each Unicode code point is an element, numbered on from the first.
      let counter = operation.id.counter;
      for (const _ of operation.value) insert({ bunchId: operation.id.bunchId, counter: counter++ });
      break;
    }
    case "text/delete":
      for (const range of operation.ranges) {
        for (let offset = 0; offset < range.count; offset++) remove({ bunchId: range.start.bunchId, counter: range.start.counter + offset });
      }
      break;
    default:
      break;
  }
}

function changesAt(commits: readonly ServerCommit[], path: string): PathChanges {
  const changes: PathChanges = { keys: new Set(), inserted: new Set(), deleted: new Set() };
  for (const commit of commits) {
    for (const operation of commit.operations) {
      if (operation.path !== path) continue;
      if (operation.type === "map/set" || operation.type === "map/delete" || operation.type === "map/update" ||
        operation.type === "counterMap/add" || operation.type === "counterMap/delete") {
        changes.keys.add(operation.key);
      } else {
        eachElement(operation, (id) => changes.inserted.add(elementKey(id)), (id) => changes.deleted.add(elementKey(id)));
      }
    }
  }
  return changes;
}

/** One writer's edit: a retained commit, or the batch being resolved (sequence Infinity). */
interface Edit {
  readonly seq: number;
  readonly by: string;
  readonly baseSeq: number;
  readonly deletes: boolean;
  /** What the edit copied, by element key: deleted as well, it moved. */
  readonly copied?: ReadonlySet<string>;
  /** The copies the edit made, by element key: moved text, not typed. */
  readonly copies?: ReadonlySet<string>;
}

/** What copies at `path` copy, and the copies, by element key. */
function copyKeys(copies: readonly TextCopy[], path: string): { copied: Set<string>; copies: Set<string> } | undefined {
  const copied = new Set<string>(), made = new Set<string>();
  for (const copy of copies) {
    if (copy.path !== path) continue;
    for (const range of copy.copyOf) {
      for (let offset = 0; offset < range.count; offset++) {
        made.add(elementKey(copyId(copy.id, range.offset + offset)));
        if (range.start !== null) copied.add(elementKey(copyId(range.start, offset)));
      }
    }
  }
  return made.size === 0 ? undefined : { copied, copies: made };
}

/** Whether the edit deleted the element as part of a move. */
function movedBy(edit: Edit, key: string): boolean {
  return edit.copied?.has(key) ?? false;
}

/** Neither writer had seen the other's edit. */
function concurrentEdits(left: Edit, right: Edit): boolean {
  return left.by !== right.by && left.seq > right.baseSeq && right.seq > left.baseSeq;
}

/**
 * Who inserted and deleted each Text element at `path` in the retained commits that matter for
 * the batch, and in the batch itself, and how the text looked to each writer.
 */
class TextEdits {
  readonly after: TextState;
  readonly current: Edit;
  readonly edits: Edit[] = [];
  /** The batch's own inserted elements, in order. */
  readonly ownInserted: ElementId[] = [];
  /** Elements inserted by concurrent commits, in order. */
  readonly otherInserted: ElementId[] = [];
  private readonly insertedBy = new Map<string, Edit>();
  private readonly deletedBy = new Map<string, Edit[]>();

  private readonly before: TextState;
  private readonly path: string;

  constructor(
    before: TextState,
    path: string,
    own: readonly DocumentOperation<SchemaShape>[],
    source: ConcurrentSource<SchemaShape>
  ) {
    this.before = before;
    this.path = path;
    const next = new Map<string, CollectionState>([[path, before]]);
    applyOperations(next, own);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text operations keep a Text a Text.
    this.after = next.get(path) as TextState;
    // Every commit after the oldest base among the batch and its concurrent commits: what any of
    // them saw differs only there. A base older than the retained history counts as its start.
    const floor = Math.min(source.baseSeq, ...source.retained(source.baseSeq).commits.map((entry) => entry.baseSeq));
    const { from, commits } = source.retained(floor);
    const record = (edit: Edit, operations: readonly DocumentOperation<SchemaShape>[], other: boolean) => {
      for (const operation of operations) {
        if (operation.path !== path) continue;
        eachElement(operation, (id) => {
          this.insertedBy.set(elementKey(id), edit);
          // Moved text is not typed text.
          if (edit.copies?.has(elementKey(id))) return;
          if (other) this.otherInserted.push(id);
          else if (edit.seq === Infinity) this.ownInserted.push(id);
        }, (id) => {
          const key = elementKey(id);
          const list = this.deletedBy.get(key);
          if (list === undefined) this.deletedBy.set(key, [edit]); else list.push(edit);
        });
      }
    };
    for (const { commit, baseSeq, copies } of commits) {
      const edit: Edit = { seq: commit.serverSeq, by: commit.source.clientId, baseSeq: Math.max(baseSeq, from),
        deletes: commit.operations.some((operation) => operation.path === path && operation.type === "text/delete"),
        ...copyKeys(copies ?? [], path) };
      this.edits.push(edit);
      record(edit, commit.operations, commit.serverSeq > source.baseSeq && edit.by !== source.clientId);
    }
    this.current = { seq: Infinity, by: source.clientId, baseSeq: Math.max(source.baseSeq, from),
      deletes: own.some((operation) => operation.type === "text/delete"), ...copyKeys(ownCopies(own, path), path) };
    this.edits.push(this.current);
    record(this.current, own, false);
  }

  /** Whether `viewer` saw the element when it made its edit. */
  seen(viewer: Edit, id: Readonly<ElementId>): boolean {
    const key = elementKey(id);
    const insert = this.insertedBy.get(key);
    const deletes = this.deletedBy.get(key) ?? [];
    if (insert !== undefined) {
      // A writer sees what it typed itself, not what the server typed again in its commits.
      if (insert.seq > viewer.baseSeq && !(insert.by === viewer.by && insert.seq <= viewer.seq &&
        (insert.seq === Infinity || localBunchSeq(id.bunchId, viewer.by, this.path) !== undefined))) return false;
    } else if (!this.before.has(id) && deletes.length === 0) {
      // Deleted before any edit here was made.
      return false;
    }
    return !deletes.some((edit) => edit.seq <= viewer.baseSeq || (edit.by === viewer.by && edit.seq < viewer.seq));
  }

  /** Whether an edit concurrent with `edit` deleted the element, other than to move it. */
  deletedConcurrently(edit: Edit, id: Readonly<ElementId>): boolean {
    const key = elementKey(id);
    return (this.deletedBy.get(key) ?? []).some((deleter) => concurrentEdits(deleter, edit) && !movedBy(deleter, key));
  }

  /** Whether `edit` itself deleted the element, other than to move it. */
  deletedIn(edit: Edit, id: Readonly<ElementId>): boolean {
    const key = elementKey(id);
    return !movedBy(edit, key) && (this.deletedBy.get(key) ?? []).includes(edit);
  }

  insertEdit(id: Readonly<ElementId>): Edit | undefined {
    return this.insertedBy.get(elementKey(id));
  }

  private readonly walks = new Map<Edit, [Map<number, ElementId | null>, Map<number, ElementId | null>]>();

  /** The nearest element `viewer` saw on one side of the known element at `index`. */
  neighbor(viewer: Edit, index: number, step: -1 | 1): ElementId | null {
    let memos = this.walks.get(viewer);
    if (memos === undefined) this.walks.set(viewer, memos = [new Map<number, ElementId | null>(), new Map<number, ElementId | null>()]);
    const memo = memos[step < 0 ? 0 : 1];
    const walked: number[] = [];
    let found: ElementId | null = null;
    for (let at = index + step; at >= 0 && at < this.after.knownLength; at += step) {
      const known = memo.get(at);
      if (known !== undefined) { found = known; break; }
      const id = this.after.knownIdAt(at);
      if (this.seen(viewer, id)) { found = id; break; }
      walked.push(at);
    }
    for (const at of walked) memo.set(at, found);
    return found;
  }

  /** Whether the element, inserted by `edit`, sits inside a deletion it was concurrent with. */
  inside(id: Readonly<ElementId>, edit: Edit): boolean {
    const index = this.after.knownIndexOf(id);
    return this.edits.some((deleter) => {
      if (!deleter.deletes || !concurrentEdits(deleter, edit)) return false;
      const left = this.neighbor(deleter, index, -1), right = this.neighbor(deleter, index, 1);
      return left !== null && right !== null && this.deletedConcurrently(edit, left) && this.deletedConcurrently(edit, right);
    });
  }
}

function textEdits<S extends SchemaShape>(
  source: ConcurrentSource<S>, path: string, operations: readonly DocumentOperation<S>[]
): TextEdits {
  const before = source.states.get(path);
  if (!(before instanceof TextState)) throw new TypeError(`Not a Text: ${JSON.stringify(path)}`);
  const own = operations.filter((operation) => operation.path === path);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the shape's paths and operations are read.
  return new TextEdits(before, path, own, source as unknown as ConcurrentSource<SchemaShape>);
}

function insideDeletions(edits: TextEdits): ElementId[] {
  const found: ElementId[] = [];
  for (const id of edits.ownInserted) if (edits.after.has(id) && edits.inside(id, edits.current)) found.push(id);
  // Text others typed can only become inside a deletion when this batch deletes something.
  if (edits.current.deletes) {
    for (const id of edits.otherInserted) {
      const edit = edits.insertEdit(id);
      if (edit !== undefined && edits.after.has(id) && edits.inside(id, edit)) found.push(id);
    }
  }
  return found;
}

function lostReplacements(edits: TextEdits, operations: readonly DocumentOperation<SchemaShape>[]): LostReplacement[] {
  // Runs of typed text: each text/insert, joined to the one before when typed right after it.
  const runs: { at: Cursor; text: string; ranges: TextIdRange[]; first: ElementId; last: ElementId }[] = [];
  for (const operation of operations) {
    // A copy moves text: it replaces nothing.
    if (operation.type !== "text/insert" || operation.copyOf !== undefined) continue;
    const length = Array.from(operation.value).length;
    const last = { bunchId: operation.id.bunchId, counter: operation.id.counter + length - 1 };
    const previous = runs.at(-1);
    if (previous !== undefined && operation.before !== null && elementKey(operation.before) === elementKey(previous.last)) {
      previous.text += operation.value;
      previous.ranges.push({ start: operation.id, count: length });
      previous.last = last;
    } else {
      runs.push({ at: { anchor: operation.before, bind: "left" }, text: operation.value, ranges: [{ start: operation.id, count: length }],
        first: { bunchId: operation.id.bunchId, counter: operation.id.counter }, last });
    }
  }
  const { current } = edits;
  // Replaced: deleted here, and already deleted by a concurrent commit.
  const replaced = (id: ElementId | null) =>
    id !== null && edits.deletedIn(current, id) && edits.deletedConcurrently(current, id);
  return runs.filter((run) => edits.after.has(run.first) &&
    (replaced(edits.neighbor(current, edits.after.knownIndexOf(run.first), -1)) ||
      replaced(edits.neighbor(current, edits.after.knownIndexOf(run.last), 1))))
    .map(({ at, text, ranges }) => Object.freeze({ at: Object.freeze(at), text, ranges: Object.freeze(ranges) }));
}

type Anchor = ElementId | null;
type TextOperations = readonly DocumentOperation<SchemaShape>[];

function copyId(id: Readonly<ElementId>, offset: number): ElementId {
  return { bunchId: id.bunchId, counter: id.counter + offset };
}

function sameAnchor(left: Anchor, right: Anchor): boolean {
  return left === null || right === null ? left === right : elementKey(left) === elementKey(right);
}

/** A copy and the element it copies. */
interface CopyPair { readonly source: ElementId; readonly copy: ElementId }

/** What one commit's copies at a path did. */
interface CommitMoves {
  /** Each element the commit both deleted and copied: moved. */
  readonly moved: readonly CopyPair[];
  /** Each copy the commit made and deleted while keeping what it copies: a move taken back. */
  readonly undone: readonly CopyPair[];
  /** Each element the commit deleted along with its copy: gone with the move, as an undo takes back typing. */
  readonly dropped: readonly ElementId[];
  /** The moved line breaks, as far as the commit's insertions tell. */
  readonly lineBreaks: readonly ElementId[];
  /**
   * The new line break that took the place of the text start, and the element whose place the
   * text start took: the one the commit deleted without copying it. `fromTop` tells paragraphs
   * moved from the top, which the new line break starts, from ones moved there, which it ends.
   */
  readonly swap: { readonly start: ElementId; readonly taker: ElementId; readonly fromTop: boolean } | undefined;
}

/** Follows copies of copies, as one batch that moves the same text again makes them. */
function copyChain(copies: readonly TextCopy[], path: string) {
  const sources = new Map<string, ElementId>(), next = new Map<string, ElementId>();
  for (const { path: at, id, copyOf } of copies) {
    if (at !== path) continue;
    for (const { offset, start, count } of copyOf) {
      if (start === null) continue;
      for (let index = 0; index < count; index++) {
        const source = copyId(start, index), copy = copyId(id, offset + index);
        sources.set(elementKey(copy), source);
        next.set(elementKey(source), copy);
      }
    }
  }
  const follow = (links: ReadonlyMap<string, ElementId>) => (id: ElementId): ElementId => {
    let current = id;
    for (let steps = links.size; steps > 0; steps--) {
      const linked = links.get(elementKey(current));
      if (linked === undefined) break;
      current = linked;
    }
    return current;
  };
  return { copied: (id: ElementId) => next.has(elementKey(id)), first: follow(sources), last: follow(next) };
}

/**
 * What `operations`, one commit's, did with `copies` at `path`, or undefined when they moved
 * nothing. `state` knows every element the commit names.
 */
function commitMoves(operations: TextOperations, copies: readonly TextCopy[], path: string, state: TextState): CommitMoves | undefined {
  if (copies.length === 0) return undefined;
  const deleted = new Map<string, ElementId>();
  // Which deletion deleted each element: a move deletes what it moves and its line break at once.
  const deletion = new Map<string, number>();
  const inserted = new Set<string>();
  // What each inserted element holds, to tell line breaks.
  const values = new Map<string, string>();
  for (const [index, operation] of operations.entries()) {
    if (operation.path !== path) continue;
    eachElement(operation, (id) => inserted.add(elementKey(id)), (id) => { deleted.set(elementKey(id), id); deletion.set(elementKey(id), index); });
    if (operation.type === "text/insert") Array.from(operation.value).forEach((value, offset) => values.set(elementKey(copyId(operation.id, offset)), value));
  }
  // What the commit moved more than once, it copied from its own copy: that leads from and to.
  const chain = copyChain(copies, path);
  const moved: CopyPair[] = [], undone: CopyPair[] = [], dropped: ElementId[] = [], lineBreaks: ElementId[] = [], starts: ElementId[] = [];
  const movedKeys = new Set<string>();
  // Whether the new line break starts the copies, as it does moved from the top.
  let startFirst = false, copied = false;
  for (const copy of copies) {
    if (copy.path !== path) continue;
    for (const range of copy.copyOf) {
      if (range.start === null) {
        // A new line break the commit deletes too belongs to a move taken back: it swaps nothing.
        const start = copyId(copy.id, range.offset);
        if (!deleted.has(elementKey(start))) {
          starts.push(start);
          startFirst = !copied;
        }
        copied = true;
        continue;
      }
      copied = true;
      for (let offset = 0; offset < range.count; offset++) {
        const source = chain.first(copyId(range.start, offset)), target = chain.last(copyId(copy.id, range.offset + offset));
        if (deleted.has(elementKey(target))) {
          // A copy of what was deleted meanwhile leads nowhere; one of a move that lost, back to
          // what it copies.
          if (deleted.has(elementKey(source))) {
            movedKeys.add(elementKey(source));
            dropped.push(source);
          } else undone.push({ source, copy: copyId(copy.id, range.offset + offset) });
        } else if (deleted.has(elementKey(source)) && !movedKeys.has(elementKey(source))) {
          moved.push({ source, copy: target });
          movedKeys.add(elementKey(source));
          if (values.get(elementKey(target)) === "\n") lineBreaks.push(source);
        }
      }
    }
  }
  // With other deletions in the commit, the line break the text start swapped with is the one the
  // move deleted with what it moved, next to the moved text.
  const uncopied = [...deleted].filter(([key]) => !movedKeys.has(key) && !inserted.has(key)).map(([, id]) => id);
  const moving = new Set(moved.map(({ source }) => deletion.get(elementKey(source))));
  const withMoved = uncopied.filter((id) => moving.has(deletion.get(elementKey(id))));
  const taker = starts.length === 1
    ? state.swapTaker(withMoved.length > 0 ? withMoved : uncopied, moved.map(({ source }) => source), startFirst) : undefined;
  const swap = taker === undefined ? undefined
    : { start: starts[0]!, taker: { bunchId: taker.bunchId, counter: taker.counter }, fromTop: startsCopies(operations, path, starts[0]!, state) };
  return moved.length === 0 && undone.length === 0 && swap === undefined ? undefined : { moved, undone, dropped, lineBreaks, swap };
}

/**
 * Whether the new line break a move made starts its copies, as it does moved from the top, rather
 * than ends them. `state` is the Text before the move.
 */
function startsCopies(operations: TextOperations, path: string, start: ElementId, state: TextState): boolean {
  let copied = false;
  for (const operation of operations) {
    if (!insertsAt(operation, path) || operation.copyOf === undefined) continue;
    if (operation.id.bunchId === start.bunchId && start.counter >= operation.id.counter) {
      const length = operation.type === "text/insert" ? Array.from(operation.value).length : 1;
      if (length > 1 && start.counter < operation.id.counter + length) return start.counter === operation.id.counter;
      // On its own, as next to an embed or where undo puts it back.
      if (length === 1 && start.counter === operation.id.counter) return !copied && !atTop(state, operation.before);
    }
    copied = true;
  }
  return false;
}

/** Whether no text is visible at or before `anchor`: text inserted after it goes first. */
function atTop(state: TextState, anchor: Anchor): boolean {
  if (anchor === null) return true;
  if (!state.knows(anchor)) return false;
  for (let index = state.knownIndexOf(anchor); index >= 0; index--) if (state.has(state.knownIdAt(index))) return false;
  return true;
}

/**
 * Where moves sent Text elements: each element moved leads to its copy, and each copy taken back
 * to what it copies. Moves to or from the top swap the text start with a line break, in order.
 */
interface Follow {
  readonly edges: Map<string, ElementId>;
  /** The writer's own copies the server took back. */
  readonly undone?: Set<string>;
  readonly swaps: { readonly start: ElementId; readonly taker: ElementId }[];
  /**
   * Moves the writer saw, followed only from a copy of its own the server took back: the writer
   * kept that copy until then, and what it copies may have moved since.
   */
  readonly earlier?: Map<string, ElementId>;
  /**
   * In cells: for the line break that starts text a join moved, which stays, the element that the
   * text went after. What is typed right after the line break goes there too.
   */
  readonly heads?: Map<string, ElementId>;
}

/** Adds a commit's moves; of a writer's own commit, only the moves the server took back. */
function addMoves(follow: Follow, moves: CommitMoves, own: boolean): void {
  if (!own) {
    for (const { source, copy } of moves.moved) follow.edges.set(elementKey(source), copy);
    if (moves.swap !== undefined) follow.swaps.push(moves.swap);
  }
  for (const { source, copy } of moves.undone) {
    follow.edges.set(elementKey(copy), source);
    follow.undone?.add(elementKey(copy));
  }
}

/** Where an element ended up: its last copy, or what a copy taken back copies; itself when it stayed. */
function followElement(follow: Follow, id: ElementId): ElementId {
  let current = id, back = false;
  for (let steps = follow.edges.size + (follow.earlier?.size ?? 0); steps > 0; steps--) {
    const key = elementKey(current);
    const next = follow.edges.get(key) ?? (back ? follow.earlier?.get(key) : undefined);
    if (next === undefined) break;
    if (follow.undone?.has(key)) back = true;
    current = next;
  }
  return current;
}

/** Where a paragraph start, a line break or `null`, ended up. */
function followStart(follow: Follow, id: Anchor): Anchor {
  let current = id === null ? null : followElement(follow, id);
  for (const swap of follow.swaps) {
    if (current === null) current = followElement(follow, swap.start);
    else if (elementKey(current) === elementKey(swap.taker)) current = null;
  }
  return current;
}

function hasMoved(follow: Follow, id: ElementId): boolean {
  const key = elementKey(id);
  return follow.edges.has(key) || follow.swaps.some((swap) => elementKey(swap.taker) === key);
}

/**
 * Where text typed right after `anchor` goes, or undefined when it stays: after where the nearest
 * element before it that is visible in `state` or moved ended up, or after what `typed` places it.
 * Text belongs to the paragraph of what it was typed after. What `gone` holds counts as deleted.
 */
function movedAnchor(
  follow: Follow, state: TextState, anchor: Anchor, typed?: ReadonlyMap<string, Anchor>, unseen?: ReadonlySet<string>,
  walked: ReadonlySet<string> = new Set(), gone?: ReadonlySet<string>
): Anchor | undefined {
  const fromStart = () => {
    const start = followStart(follow, null);
    return start === null ? undefined : start;
  };
  if (anchor === null) return fromStart();
  if (!state.knows(anchor)) return undefined;
  const at = (id: ElementId, passed: boolean): Anchor | undefined | false => {
    const key = elementKey(id);
    if (typed?.has(key)) return typed.get(key)!;
    // The server placed a copy it took back where the writer may not have seen it: only what was
    // typed right after it follows it.
    if (passed && follow.undone?.has(key)) return false;
    // What the writer did not see does not tell where it saw the text.
    if (passed && unseen?.has(key)) return false;
    if (hasMoved(follow, id)) {
      const target = followStart(follow, id);
      // Moved back to where the walk came from: it tells no more than a deleted element.
      if (target !== null && walked.has(elementKey(target))) return false;
      // Where it ended up was deleted since: follow what is before that.
      if (target === null || state.has(target) || walked.size >= 8) return target;
      return movedAnchor(follow, state, target, typed, unseen, new Set([...walked, elementKey(target)]), gone) ?? target;
    }
    const head = follow.heads?.get(key);
    if (head !== undefined) return followElement(follow, head);
    // A visible element that did not move: the text stays.
    return state.has(id) && gone?.has(key) !== true ? undefined : false;
  };
  const from = state.knownIndexOf(anchor);
  for (let index = from; index >= 0; index--) {
    const found = at(state.knownIdAt(index), index !== from);
    if (found !== false) return found;
  }
  // Only deleted elements before it: it was typed at the text start.
  return fromStart();
}

/**
 * The writer's own typing that the server placed in a concurrent move's copy, which the writer
 * still sees where it typed it: right after its home, the element it typed it after, or at the
 * text start for a null one. By the key of each home, the first and the last element placed from
 * there, in the Text's order.
 */
interface Placed {
  readonly home: Map<string, Anchor>;
  readonly first: Map<string, ElementId>;
  readonly last: Map<string, ElementId>;
}

const anchorKey = (anchor: Anchor) => (anchor === null ? "" : elementKey(anchor));

function copyPlaced(placed: Placed): Placed {
  return { home: new Map(placed.home), first: new Map(placed.first), last: new Map(placed.last) };
}

/**
 * Adds an insertion's elements, typed after `sent` as its writer saw it and placed after `before`.
 * Typed right after the copy, an element goes before what the server placed there earlier.
 */
function addPlaced(placed: Placed, operation: DocumentOperation<SchemaShape>, sent: Anchor, before: Anchor): void {
  const home = sent !== null && placed.home.has(elementKey(sent)) ? placed.home.get(elementKey(sent))! : sent;
  const key = anchorKey(home);
  let previous = before;
  eachElement(operation, (id) => {
    const after = previous !== null && placed.home.has(elementKey(previous));
    if (!after || !placed.first.has(key)) placed.first.set(key, id);
    const last = placed.last.get(key);
    if (last === undefined || (after && elementKey(last) === elementKey(previous!))) placed.last.set(key, id);
    placed.home.set(elementKey(id), home);
    previous = id;
  }, () => {});
}

/**
 * Where a cursor goes, or undefined when it stays: to where its anchor ended up, or the element on
 * the other side of its gap when that one moved, with its bind turned to it. A cursor at the text
 * start or end goes with the element next to it there. The writer's typing that the server placed
 * in a copy already stands there; the writer saw it after its home.
 */
function movedCursor(follow: Follow, state: TextState, cursor: Cursor, placed?: Placed): Cursor | undefined {
  const { anchor, bind } = cursor;
  if (anchor !== null) {
    const moved = followElement(follow, anchor);
    if (moved !== anchor) return { anchor: moved, bind };
    if (placed?.home.has(elementKey(anchor))) return cursor;
    if (!state.knows(anchor)) return undefined;
  }
  // The gap is before a right-bound anchor and after a left-bound one: a null one is the text end
  // or start.
  const step = bind === "right" ? -1 : 1;
  const from = anchor !== null ? state.knownIndexOf(anchor) : step < 0 ? state.knownLength : -1;
  let passed: Anchor = anchor;
  for (let index = from + step; index >= 0 && index < state.knownLength; index += step) {
    const id = state.knownIdAt(index);
    // The writer saw the typing placed from what the walk passed right after it.
    const placedFirst = step > 0 ? placed?.first.get(anchorKey(passed)) : undefined;
    if (placedFirst !== undefined) return { anchor: placedFirst, bind: "right" };
    passed = id;
    // Placed typing is not where its writer saw it.
    if (placed?.home.has(elementKey(id))) continue;
    const placedLast = step < 0 ? placed?.last.get(elementKey(id)) : undefined;
    if (placedLast !== undefined) return { anchor: placedLast, bind: "left" };
    const next = followElement(follow, id);
    if (next !== id) return { anchor: next, bind: bind === "right" ? "left" : "right" };
    if (state.has(id)) return undefined;
  }
  return undefined;
}

/**
 * Where a cursor at the text start or end stays when other writers' moves put copies there: next to
 * the text the writer saw there, past the copies. Undefined when no copy stands there, or when that
 * text moved, which `movedCursor` follows. What a move the server took back left in place is no copy.
 */
function pastCopies(follow: Follow, state: TextState, cursor: Cursor, copies: ReadonlySet<string>): Cursor | undefined {
  if (cursor.anchor !== null) return undefined;
  const isCopy = (id: ElementId) => copies.has(elementKey(id));
  const step = cursor.bind === "right" ? -1 : 1;
  let skipped = false;
  for (let index = step < 0 ? state.knownLength - 1 : 0; index >= 0 && index < state.knownLength; index += step) {
    const id = state.knownIdAt(index);
    if (isCopy(id)) { skipped ||= state.has(id); continue; }
    if (hasMoved(follow, id)) return undefined;
    if (state.has(id)) return skipped ? Object.freeze({ anchor: id, bind: step < 0 ? "left" : "right" }) : undefined;
  }
  return undefined;
}

/** Runs of consecutive elements as delete ranges. */
function rangesOf(ids: readonly ElementId[]): TextIdRange[] {
  const ranges: { start: ElementId; count: number }[] = [];
  for (const id of ids) {
    const previous = ranges.at(-1);
    if (previous !== undefined && previous.start.bunchId === id.bunchId && previous.start.counter + previous.count === id.counter) previous.count++;
    else ranges.push({ start: id, count: 1 });
  }
  return ranges;
}

/** The Text once `operations` applied; those of other paths do not concern it. */
function textAfter(state: TextState, path: string, operations: TextOperations): TextState {
  const next = new Map<string, CollectionState>([[path, state]]);
  applyOperations(next, operations.filter((operation) => operation.path === path));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text operations keep a Text a Text.
  return next.get(path) as TextState;
}

/**
 * Whether the line break a move swapped with the text start starts that move's copy, as `isCopy`
 * tells, past the typing `typed` tells: the move took the first paragraph away, rather than placing
 * paragraphs before it.
 */
function startsCopy(state: TextState, start: ElementId, isCopy: (id: ElementId) => boolean, typed: (id: ElementId) => boolean): boolean {
  if (!state.knows(start)) return false;
  for (let index = state.knownIndexOf(start) + 1; index < state.knownLength; index++) {
    const id = state.knownIdAt(index);
    if (!typed(id)) return isCopy(id);
  }
  return false;
}

/**
 * This batch's operations at `path`, on where concurrent moves sent what they name. A mark that
 * has no place left, its ends out of order wherever it goes, goes in `unplaced` for the caller to drop.
 * `stayed` holds the copies of text the server typed again where its writer saw it, by what they copy.
 */
function followConcurrentMoves(
  operations: TextOperations, path: string, follow: Follow, state: TextState, ownMoved: ReadonlySet<string>, unseen: ReadonlySet<string>,
  placedBefore: Placed, unplaced: Set<DocumentOperation<SchemaShape>>, stayed: ReadonlyMap<string, ElementId>
): TextOperations {
  if (follow.edges.size === 0 && follow.swaps.length === 0 && placedBefore.home.size === 0) return operations;
  const placed = copyPlaced(placedBefore);
  let copies: Set<string> | undefined;
  const isCopy = (id: ElementId) => (copies ??= new Set([...follow.edges.values()].map(elementKey))).has(elementKey(id));
  // Copies of moves that stand: an edge from a copy the server took back leads to what it copies.
  let standing: Set<string> | undefined;
  const standingCopies = () => standing ??= new Set([...follow.edges].flatMap(([key, copy]) => follow.undone?.has(key) === true ? [] : [elementKey(copy)]));
  // The Text as the operations so far leave it, once the batch has a mark to place in it; null
  // when one of them does not apply, which the server refuses anyway.
  const results: DocumentOperation<SchemaShape>[] = [];
  let running: TextState | null | undefined;
  return operations.map((operation): DocumentOperation<SchemaShape> => {
    const result = followOne(operation);
    // Kept in place, so the operations still line up with the ones sent, until followMoves drops it.
    // The same object, so followMoves finds it after any later step, and after a second call for
    // a batch whose move loses: that call places the same marks the same way.
    if (result === undefined) { unplaced.add(operation); return operation; }
    results.push(result);
    if (running && result.path === path) running = textApplying(running, path, [result]);
    return result;
  });

  function followOne(operation: DocumentOperation<SchemaShape>): DocumentOperation<SchemaShape> | undefined {
    if (operation.path !== path) return operation;
    switch (operation.type) {
      case "text/insert": case "text/embed": {
        const before = movedAnchor(follow, state, operation.before, undefined, unseen);
        // Typed where moved text was, or after typing the server placed in a copy: it stands in the copy.
        // Typed at the text start, it does only when the first paragraph moved, not one moved to the top.
        const typed = (id: ElementId) => placed.home.has(elementKey(id)) || unseen.has(elementKey(id));
        const inCopy = operation.before === null ? before !== undefined && before !== null && startsCopy(state, before, isCopy, typed)
          : before !== undefined || placed.home.has(elementKey(operation.before));
        if (operation.copyOf === undefined && inCopy) {
          addPlaced(placed, operation, operation.before, before ?? operation.before);
        }
        return before === undefined ? operation : Object.freeze({ ...operation, before });
      }
      case "text/delete": {
        const ids: ElementId[] = [];
        let moved = false;
        eachElement(operation, () => {}, (id) => {
          // What this batch moves itself, a concurrent move of it went first.
          const target = ownMoved.has(elementKey(id)) ? id : followElement(follow, id);
          if (target !== id) moved = true;
          ids.push(target);
        });
        return moved ? Object.freeze({ ...operation, ranges: Object.freeze(rangesOf(ids)) }) : operation;
      }
      case "text/block": {
        const id = followStart(follow, operation.id);
        return sameAnchor(id, operation.id) ? operation : Object.freeze({ ...operation, id });
      }
      case "text/set": {
        const id = followElement(follow, operation.id);
        return id === operation.id ? operation : Object.freeze({ ...operation, id });
      }
      case "text/mark": {
        running ??= textApplying(state, path, results.filter((each) => each.path === path));
        // Text typed again where its writer saw it did not move: an end there goes to the copy. Nor
        // did the text start or end where other writers' moves put copies: an end there goes past them.
        const stays = (cursor: Cursor): Cursor | undefined => {
          const copy = cursor.anchor === null ? undefined : stayed.get(elementKey(cursor.anchor));
          return copy === undefined || elementKey(followElement(follow, cursor.anchor!)) !== elementKey(copy) ? undefined
            : Object.freeze({ anchor: copy, bind: cursor.bind });
        };
        const startStays = stays(operation.start) ?? pastCopies(follow, state, operation.start, standingCopies());
        const endStays = stays(operation.end) ?? pastCopies(follow, state, operation.end, standingCopies());
        // Only a mark wholly in moved text follows it; one reaching outside keeps to what did not move.
        const start = startStays === undefined ? movedCursor(follow, state, operation.start, placed) : undefined;
        const end = endStays === undefined ? movedCursor(follow, state, operation.end, placed) : undefined;
        // Moves that took its ends apart in the other order leave it nothing to follow.
        if (start !== undefined && end !== undefined && inOrder(running, start, end)) {
          return Object.freeze({ ...operation, start: Object.freeze(start), end: Object.freeze(end) });
        }
        // Typing the server placed in a copy is not at the old place: the gap there is right after its home.
        const back = (cursor: Cursor): Cursor => (cursor.anchor === null || !placed.home.has(elementKey(cursor.anchor)) ? cursor
          : Object.freeze({ anchor: placed.home.get(elementKey(cursor.anchor))!, bind: "left" }));
        const kept = { start: startStays ?? back(operation.start), end: endStays ?? back(operation.end) };
        // Placed apart, typing that the mark covers can stand out of order: the server would refuse it.
        if (!inOrder(running, kept.start, kept.end)) return undefined;
        return kept.start === operation.start && kept.end === operation.end ? operation : Object.freeze({ ...operation, ...kept });
      }
      default:
        return operation;
    }
  }
}

/**
 * The operations without the marks whose ends the rewritten operations before them leave out of
 * order, which the server would refuse: where the server placed text elsewhere than its writer
 * saw it, the ends of a mark over it can come apart. Operations that nothing changed, from a writer
 * with no batch the server committed since its base, are returned as they are: only the batches a
 * writer still waits for can stand elsewhere than it sees them.
 */
function inOrderMarks(state: TextState, path: string, sent: TextOperations, operations: TextOperations, pending: boolean): TextOperations {
  const changed = pending || operations.length !== sent.length || operations.some((operation, index) => operation !== sent[index]);
  if (!changed || !operations.some((operation) => operation.path === path && operation.type === "text/mark")) return operations;
  let running: TextState | null = state;
  return operations.filter((operation) => {
    if (operation.path !== path || running === null) return true;
    if (operation.type === "text/mark" && !inOrder(running, operation.start, operation.end)) return false;
    running = textApplying(running, path, [operation]);
    return true;
  });
}

/** The Text after `operations`, or null when one of them does not apply. */
function textApplying(state: TextState, path: string, operations: TextOperations): TextState | null {
  try {
    return textAfter(state, path, operations);
  } catch {
    return null;
  }
}

/**
 * Whether the gap at `start` comes before the one at `end`, as marks order them; true when the
 * Text does not know an anchor, or is null: the server refuses the batch for that already.
 */
function inOrder(state: TextState | null, start: Cursor, end: Cursor): boolean {
  if (state === null) return true;
  const rank = ({ anchor, bind }: Cursor) => {
    if (anchor === null) return bind === "left" ? -Infinity : Infinity;
    if (!state.knows(anchor)) return undefined;
    return 4 * state.knownIndexOf(anchor) + (bind === "left" ? 1 : -1);
  };
  const from = rank(start), to = rank(end);
  return from === undefined || to === undefined || from < to;
}

/** The copies `operations` mark, as the server keeps them. */
function ownCopies(operations: TextOperations, path: string): TextCopy[] {
  return operations.flatMap((operation) =>
    (operation.type === "text/insert" || operation.type === "text/embed") && operation.path === path && operation.copyOf !== undefined
      ? [{ path, id: operation.id, copyOf: operation.copyOf }] : []);
}

/**
 * The operations with their moves taken back: what they moved stays, and their copies go. The
 * copies keep `copyOf`, so the writer's later edits in them follow them back.
 */
function withoutMoves(operations: TextOperations, path: string, moved: ReadonlySet<string>, swapped: boolean): TextOperations {
  const copies: ElementId[] = [];
  const kept = operations.flatMap((operation): DocumentOperation<SchemaShape>[] => {
    if (operation.path !== path) return [operation];
    if (operation.type === "text/delete") {
      const ids: ElementId[] = [];
      eachElement(operation, () => {}, (id) => { if (!moved.has(elementKey(id))) ids.push(id); });
      return ids.length === 0 ? [] : [Object.freeze({ ...operation, ranges: Object.freeze(rangesOf(ids)) })];
    }
    // The first paragraph's attributes changed with a move to or from the top; without one, they
    // are the writer's own.
    if (swapped && operation.type === "text/block" && operation.id === null) return [];
    if ((operation.type === "text/insert" || operation.type === "text/embed") && operation.copyOf !== undefined) {
      eachElement(operation, (id) => copies.push(id), () => {});
    }
    return [operation];
  });
  return copies.length === 0 ? kept : [...kept, Object.freeze({ type: "text/delete", path, ranges: Object.freeze(rangesOf(copies)) })];
}

/** An element of the Text as a batch's writer sees it. */
interface SeenElement {
  readonly id: ElementId;
  /** What it is once the writer's moves are taken back: what a copy copies, null for their new line breaks. */
  readonly home: Anchor;
  /** Undefined when the Text dropped it. */
  readonly value: string | undefined;
  /** Whether the writer typed it since the batch's base, rather than copied it. */
  readonly typed: boolean;
}

/** The Text in the order a batch's writer sees it, as its operations change it. */
class SeenText {
  readonly order: SeenElement[];
  private readonly known = new Map<string, SeenElement>();
  private readonly deleted = new Set<string>();

  constructor(order: SeenElement[]) {
    this.order = order;
    for (const element of order) this.known.set(elementKey(element.id), element);
  }

  has(id: Readonly<ElementId>): boolean {
    const key = elementKey(id);
    return this.known.has(key) && !this.deleted.has(key);
  }

  indexOf(id: Readonly<ElementId>): number {
    return this.order.findIndex((element) => element.id.counter === id.counter && element.id.bunchId === id.bunchId);
  }

  /** The element, also when it is deleted. */
  get(id: Readonly<ElementId>): SeenElement | undefined {
    return this.known.get(elementKey(id));
  }

  delete(ids: readonly ElementId[]): void {
    const gone = new Set(ids.map(elementKey));
    let kept = 0;
    for (const element of this.order) if (!gone.has(elementKey(element.id))) this.order[kept++] = element;
    this.order.length = kept;
    for (const key of gone) this.deleted.add(key);
  }

  /**
   * Inserts an operation's elements at `index`, or only tells of them without one; `sources` holds
   * what each copies, for a copy, and `stands` whether that copy stays.
   */
  insert(index: number | undefined, operation: InsertOperation, sources?: CopySources, stands = false): void {
    const values = operation.type === "text/insert" ? Array.from(operation.value) : [undefined];
    const elements = values.map((value, offset): SeenElement => {
      const id = copyId(operation.id, offset), from = sources?.[offset];
      if (from === undefined || stands) return { id, home: id, value, typed: from === undefined };
      // A copy of a copy is what the first one copies.
      const copied = from === null ? undefined : this.get(from);
      return { id, home: copied === undefined ? from : copied.home, value, typed: false };
    });
    for (const element of elements) this.known.set(elementKey(element.id), element);
    if (index === undefined) for (const element of elements) this.deleted.add(elementKey(element.id));
    else {
      // Not as arguments of splice(), which a long paragraph would have too many of.
      const after = this.order.splice(index);
      for (const element of elements) this.order.push(element);
      for (const element of after) this.order.push(element);
    }
  }
}

type InsertOperation = Extract<DocumentOperation<SchemaShape>, { type: "text/insert" | "text/embed" }>;

function insertsAt(operation: DocumentOperation<SchemaShape>, path: string): operation is InsertOperation {
  return operation.path === path && (operation.type === "text/insert" || operation.type === "text/embed");
}

/** What each element of an operation with copies copies: null for a new line break, undefined for text it types along. */
type CopySources = readonly (Anchor | undefined)[];

function copySources(copyOf: readonly TextCopyRange[], operation: InsertOperation): CopySources {
  const sources = new Array<Anchor | undefined>(operation.type === "text/insert" ? Array.from(operation.value).length : 1).fill(undefined);
  for (const { offset, start, count } of copyOf) {
    for (let index = 0; index < count; index++) sources[offset + index] = start === null ? null : copyId(start, index);
  }
  return sources;
}

/**
 * The Text as the batch's writer sees it. A writer does not know yet that the server took back the
 * moves of its pending batches: the commits tell its copies, and what those moves deleted follows
 * from them. Undefined when that does not tell.
 */
function writerText(source: ConcurrentSource<SchemaShape>, path: string, state: TextState, edits: TextEdits, undone: boolean): SeenText | undefined {
  const isOwn = (id: ElementId) => localBunchSeq(id.bunchId, source.clientId, path) !== undefined;
  // As the writer saw the text before its pending batches, when they are to be followed.
  const viewer: Edit = undone ? { ...edits.current, seq: source.baseSeq } : edits.current;
  const order: SeenElement[] = [];
  for (let index = 0; index < state.knownLength; index++) {
    const id = state.knownIdAt(index);
    if (edits.seen(viewer, id)) order.push({ id, home: id, value: state.has(id) ? state.valueFor(id) : undefined, typed: false });
  }
  const text = new SeenText(order);
  if (!undone) return text;
  // The server can place the writer's text after another writer's copy: the writer saw what that copies.
  const others = new Map<string, ElementId>();
  const place = (before: Anchor): number | undefined => {
    let current = before;
    for (let steps = others.size; current !== null && !text.has(current) && steps > 0; steps--) current = others.get(elementKey(current)) ?? current;
    return current === null ? 0 : text.has(current) ? text.indexOf(current) + 1 : undefined;
  };
  for (const { commit, copies } of source.retained(source.baseSeq).commits) {
    if (commit.serverSeq <= source.baseSeq) continue;
    const mine = commit.source.clientId === source.clientId;
    const copyOf = new Map((copies ?? []).filter((copy) => copy.path === path && isOwn(copy.id) === mine).map((copy) => [elementKey(copy.id), copy.copyOf] as const));
    const inserts = commit.operations.filter((operation) => insertsAt(operation, path));
    const made = new Map(inserts.flatMap((operation) => {
      const ranges = copyOf.get(elementKey(operation.id));
      return ranges === undefined ? [] : [[elementKey(operation.id), copySources(ranges, operation)] as const];
    }));
    if (!mine) {
      for (const { id } of inserts) made.get(elementKey(id))?.forEach((from, offset) => { if (from !== null && from !== undefined) others.set(elementKey(copyId(id, offset)), from); });
      continue;
    }
    const deleted = new Set<string>();
    for (const operation of commit.operations) if (operation.path === path) eachElement(operation, () => {}, (id) => deleted.add(elementKey(id)));
    // Each move's operations: an embed in the paragraphs splits a copy into several.
    let move: { readonly operations: InsertOperation[]; readonly sources: (Anchor | undefined)[]; readonly stands: boolean } | undefined;
    const apply = (): boolean => {
      if (move === undefined) return true;
      const { operations, sources, stands } = move, moved = sources.filter((id) => id !== null && id !== undefined);
      move = undefined;
      if (moved.some((id) => !text.has(id))) return false;
      const fromTop = sources[0] === null, toTop = !fromTop && sources.includes(null);
      const gone = [...moved];
      if (fromTop || toTop) {
        // The new line break takes the place of the one next to the moved paragraphs.
        const next = moved.length === 0 ? 0 : text.indexOf(fromTop ? moved.at(-1)! : moved[0]!) + (fromTop ? 1 : -1);
        const taker = moved.length === 0 && toTop ? undefined : text.order[next];
        if (taker === undefined) return false;
        gone.push(taker.id);
      }
      text.delete(gone);
      let index = toTop ? 0 : place(operations[0]!.before);
      if (index === undefined) return false;
      for (const operation of operations) {
        const length = text.order.length;
        text.insert(index, operation, made.get(elementKey(operation.id)), stands);
        index += text.order.length - length;
      }
      return true;
    };
    for (const operation of inserts) {
      if (!isOwn(operation.id)) continue;
      const sources = made.get(elementKey(operation.id));
      if (sources === undefined) {
        if (!apply()) return undefined;
        text.insert(place(operation.before), operation);
        continue;
      }
      const stands = sources.some((_, offset) => !deleted.has(elementKey(copyId(operation.id, offset))));
      const last = move?.sources.at(-1), first = sources[0];
      const previous = move?.operations.at(-1);
      const follows = previous !== undefined && operation.before !== null &&
        elementKey(operation.before) === elementKey(copyId(previous.id, (made.get(elementKey(previous.id))?.length ?? 1) - 1)) &&
        // A new line break stands alone before or after an embed.
        (last === undefined || first === undefined ? true : last === null ? move?.sources.length === 1 : first === null ? sources.length === 1 : text.indexOf(first) === text.indexOf(last) + 1);
      if (move !== undefined && move.stands === stands && follows) { move.operations.push(operation); move.sources.push(...sources); continue; }
      if (!apply()) return undefined;
      move = { operations: [operation], sources: [...sources], stands };
    }
    if (!apply()) return undefined;
  }
  // What the writer deleted from a copy since, the server deleted from what it copies.
  text.delete(text.order.filter(({ home }) => home !== null && !edits.seen(edits.current, home)).map(({ id }) => id));
  return text;
}

/** Whether `operations` type at the text start or right after a line break, which `commits` may have deleted. */
function startsParagraph(commits: readonly TextOperations[], path: string, state: TextState, operations: TextOperations): boolean {
  const anchors = new Set<string>();
  for (const operation of operations) {
    if (!insertsAt(operation, path)) continue;
    const { before } = operation;
    if (before === null || (state.has(before) && state.valueFor(before) === "\n")) return true;
    anchors.add(elementKey(before));
  }
  return commits.some((commit) => commit.some((operation) => operation.path === path && operation.type === "text/insert" && operation.value.includes("\n") &&
    Array.from(operation.value).some((value, offset) => value === "\n" && anchors.has(elementKey(copyId(operation.id, offset))))));
}

/**
 * Where text that `operations` typed at the start of a paragraph goes once the moves in `text`, and
 * their own, are taken back: before the text that followed it, which tells the paragraph. The line
 * break before it does not, since moves to or from the top leave it to another paragraph. By
 * operation; without one for text typed elsewhere, or in an empty paragraph.
 */
function startsAtHome(
  state: TextState, path: string, operations: TextOperations, edits: TextEdits, text: SeenText | undefined
): Map<DocumentOperation<SchemaShape>, Anchor> {
  const found = new Map<DocumentOperation<SchemaShape>, Anchor>();
  if (text === undefined) return found;
  /** What the writer saw right before `id`, past what it typed there since. */
  const ending = (id: ElementId): Anchor => {
    let anchor: Anchor = id;
    do anchor = edits.neighbor(edits.current, state.knownIndexOf(anchor), -1);
    while (anchor !== null && text.get(anchor)?.typed === true && text.get(anchor)?.value !== "\n");
    return anchor;
  };
  for (const operation of operations) {
    if (operation.path !== path) continue;
    if (insertsAt(operation, path)) {
      const { before } = operation, index = before === null ? 0 : text.indexOf(before) + 1;
      const anchor = before === null ? undefined : text.order[index - 1];
      // After a line break the writer typed, it stays there.
      if (operation.copyOf === undefined && (before === null || (anchor?.value === "\n" && !anchor.typed))) {
        const next = text.order.find(({ typed }, at) => at >= index && !typed);
        if (next !== undefined && next.value !== "\n" && next.home !== null && state.knows(next.home)) found.set(operation, ending(next.home));
      }
      if (before === null || anchor !== undefined) text.insert(index, operation, operation.copyOf && copySources(operation.copyOf, operation));
    }
    const deleted: ElementId[] = [];
    eachElement(operation, () => {}, (id) => deleted.push(id));
    if (deleted.length > 0) text.delete(deleted);
  }
  return found;
}

/**
 * The operations with what the batch typed in its own copies typed in what they copy instead, for
 * a batch whose moves are taken back: nothing else of the batch may stand in the copies, which go.
 * Marks on copied text alone go with the copies; one over typing there too follows it. `taker` is
 * the line break whose place the text start took, if a move is to or from the top; `starts` is what
 * `startsAtHome()` tells of the operations as sent.
 */
function typedAtHome(
  state: TextState, path: string, operations: TextOperations, taker: ElementId | undefined, starts: ReadonlyMap<DocumentOperation<SchemaShape>, Anchor>
): TextOperations {
  // What each copy copies. The new line break of a move from the top starts what was the first
  // paragraph: its copy leads to the text start.
  const homes = new Map<string, Anchor>();
  const inserted = new Set<string>();
  for (const operation of operations) {
    if (operation.path !== path || (operation.type !== "text/insert" && operation.type !== "text/embed") || operation.copyOf === undefined) continue;
    let previous = operation.before;
    const sources = new Map(operation.copyOf.flatMap(({ offset, start, count }) => (start === null ? []
      : Array.from({ length: count }, (_, at) => [offset + at, copyId(start, at)] as const))));
    let offset = 0;
    eachElement(operation, (id) => {
      const source = sources.get(offset++);
      if (source !== undefined) homes.set(elementKey(id), source);
      else if (previous === null || !inserted.has(elementKey(previous))) homes.set(elementKey(id), null);
      inserted.add(elementKey(id));
      previous = id;
    }, () => {});
  }
  if (homes.size === 0) return operations;
  const home = (anchor: Anchor): Anchor => {
    let current = anchor;
    for (let steps = homes.size; current !== null && steps > 0; steps--) {
      const next = homes.get(elementKey(current));
      if (next === undefined) break;
      current = next;
    }
    return current;
  };
  const typed: ElementId[] = [];
  // Whether the text start already took that line break's place.
  let swapped = false;
  return operations.map((operation, index) => {
    if (operation.path !== path) return operation;
    if (operation.type === "text/insert" || operation.type === "text/embed") {
      if (operation.copyOf !== undefined) {
        swapped ||= operation.copyOf.some(({ start }) => start === null);
        return operation;
      }
      const start = starts.get(operation);
      const before = start !== undefined ? start : operation.before === null && swapped && taker !== undefined ? taker : home(operation.before);
      if (sameAnchor(before, operation.before)) return operation;
      eachElement(operation, (id) => typed.push(id), () => {});
      return Object.freeze({ ...operation, before });
    }
    if (operation.type === "text/mark" && typed.length > 0) {
      const start = home(operation.start.anchor), end = home(operation.end.anchor);
      if (sameAnchor(start, operation.start.anchor) && sameAnchor(end, operation.end.anchor)) return operation;
      const seen = textApplying(state, path, operations.slice(0, index).filter((each) => each.path === path));
      const covers = typed.some((id) => inOrder(seen, operation.start, { anchor: id, bind: "right" }) && inOrder(seen, { anchor: id, bind: "left" }, operation.end));
      return covers ? Object.freeze({ ...operation, start: Object.freeze({ ...operation.start, anchor: start }), end: Object.freeze({ ...operation.end, anchor: end }) }) : operation;
    }
    return operation;
  });
}

/**
 * Whether a batch moves again what it moved, deleting its own copy or its new line break in a
 * move, or moves paragraphs to or from the top more than once: moves away from it alone still
 * follow what others type, but not their moves.
 */
function movesAgain(operations: TextOperations, path: string, othersMoved: boolean): boolean {
  const copies = ownCopies(operations, path);
  // Away from the top, a new line break starts the copy; to the top, it ends it.
  const starts = copies.flatMap(({ copyOf }) => copyOf.filter(({ start }) => start === null));
  if (starts.length > 1 && (othersMoved || starts.some(({ offset }) => offset !== 0))) return true;
  const { copied } = copyChain(copies, path);
  const made = new Set<string>();
  return operations.some((operation) => {
    if (operation.path !== path) return false;
    if ((operation.type === "text/insert" || operation.type === "text/embed") && operation.copyOf !== undefined) {
      eachElement(operation, (id) => made.add(elementKey(id)), () => {});
    }
    let own = false, move = false;
    eachElement(operation, () => {}, (id) => { own ||= made.has(elementKey(id)); move ||= copied(id); });
    return own && move;
  });
}

/**
 * As `withoutMoves()`, for a batch that `movesAgain()` tells: the text its moves delete stays,
 * except what the batch deleted from its last copy.
 */
function withoutRepeatedMoves(operations: TextOperations, path: string): TextOperations {
  const chain = copyChain(ownCopies(operations, path), path);
  const deletedBy = (operation: DocumentOperation<SchemaShape>): ElementId[] => {
    const ids: ElementId[] = [];
    if (operation.path === path) eachElement(operation, () => {}, (id) => ids.push(id));
    return ids;
  };
  // A move deletes what it copies, and with it a line break that it may not copy.
  const isMove = (ids: readonly ElementId[]) => ids.some(chain.copied);
  const deleted = new Set(operations.map(deletedBy).filter((ids) => !isMove(ids)).flat().map(elementKey));
  const kept = operations.flatMap((operation): DocumentOperation<SchemaShape>[] => {
    const ids = deletedBy(operation);
    if (!isMove(ids)) return [operation];
    const gone = ids.filter((id) => deleted.has(elementKey(chain.last(id))));
    return gone.length === 0 ? [] : [Object.freeze({ type: "text/delete", path, ranges: Object.freeze(rangesOf(gone)) })];
  });
  return withoutMoves(kept, path, new Set(), true);
}

/** Operations that keep in this batch's copies what concurrent commits did to the text it moves. */
function followIntoCopies(
  own: TextOperations, path: string, moves: CommitMoves, before: TextState, commits: readonly TextOperations[],
  unseen: ReadonlySet<string>, copied: ReadonlySet<string>, newBunch: () => string, heads: Map<string, ElementId>
): DocumentOperation<SchemaShape>[] {
  const follow: Follow = { edges: new Map(), swaps: [], heads };
  addMoves(follow, moves, false);
  const ownInserted = new Set<string>(), ownDeleted = new Set<string>();
  for (const operation of own) eachElement(operation, (id) => ownInserted.add(elementKey(id)), (id) => ownDeleted.add(elementKey(id)));
  const deletes: ElementId[] = [];
  const added: DocumentOperation<SchemaShape>[] = [];

  // A copy of what was deleted meanwhile goes; what this batch itself typed was never there.
  for (const { source, copy } of moves.moved) {
    if (!before.has(source) && !ownInserted.has(elementKey(source)) && !ownDeleted.has(elementKey(copy))) deletes.push(copy);
  }

  // Text typed meanwhile in what this batch moves, typed again in the copy, in the order it was typed.
  const typed = new Map<string, Anchor>();
  /**
   * Whether a typed line break starts text that stays, so it stays too: without it, that text would
   * join the paragraph before. Typing in between tells nothing, as it may go or stay with it.
   */
  const startsStaying = (id: ElementId): boolean => {
    for (let index = before.knownIndexOf(id) + 1; index < before.knownLength; index++) {
      const next = before.knownIdAt(index), key = elementKey(next);
      if (!before.has(next)) continue;
      if (before.valueFor(next) === "\n" || hasMoved(follow, next) || ownDeleted.has(key)) return false;
      if (!unseen.has(key)) return true;
    }
    return false;
  };
  const retyped: CopyPair[] = [];
  const concurrentKeys = new Set<string>();
  const blockChanges: { readonly id: Anchor; readonly key: string }[] = [];
  const embedChanges: ElementId[] = [];
  for (const operations of commits) {
    for (const operation of operations) {
      if (operation.path !== path) continue;
      if (operation.type === "text/mark") { concurrentKeys.add(operation.key); continue; }
      if (operation.type === "text/block") { blockChanges.push(operation); continue; }
      if (operation.type === "text/set") { embedChanges.push(operation.id); continue; }
      if (operation.type !== "text/insert" && operation.type !== "text/embed") continue;
      // A copy that another move made stays where that move put it.
      if (copied.has(elementKey(operation.id))) continue;
      // What this batch deletes, its writer saw: text typed after it goes with the text before it.
      const target = movedAnchor(follow, before, operation.before, typed, unseen, undefined, ownDeleted);
      if (target === undefined) continue;
      let at = target;
      const values = operation.type === "text/insert" ? Array.from(operation.value) : [""];
      let run: { id: ElementId; value: string }[] = [];
      const flush = () => {
        if (run.length === 0) return;
        const id = { bunchId: newBunch(), counter: 0 };
        const copyOf: readonly TextCopyRange[] = Object.freeze([Object.freeze({ offset: 0, start: run[0]!.id, count: run.length })]);
        const embed = operation.type === "text/embed" ? before.embedOf(run[0]!.id) : undefined;
        added.push(embed === undefined
          ? Object.freeze({ type: "text/insert", path, before: at, id, value: run.map((element) => element.value).join(""), copyOf })
          : Object.freeze({ type: "text/embed", path, before: at, id, key: embed.key, value: embed.value, copyOf }));
        run.forEach((element, offset) => {
          const copy = copyId(id, offset);
          typed.set(elementKey(element.id), copy);
          retyped.push({ source: element.id, copy });
          deletes.push(element.id);
        });
        at = copyId(id, run.length - 1);
        run = [];
      };
      for (const [offset, value] of values.entries()) {
        const id = copyId(operation.id, offset);
        // Typed and deleted meanwhile, or typed again already: what was typed after it follows the text before it.
        if (!before.has(id) || ownDeleted.has(elementKey(id))) { flush(); typed.set(elementKey(id), at); continue; }
        if (value === "\n" && startsStaying(id)) break;
        run.push({ id, value });
      }
      flush();
    }
  }
  if (deletes.length > 0) added.unshift(Object.freeze({ type: "text/delete", path, ranges: Object.freeze(rangesOf(deletes)) }));
  for (const { source, copy } of retyped) {
    for (const [key, value] of Object.entries(before.blockAttributesOf(source))) added.push(Object.freeze({ type: "text/block", path, id: copy, key, value }));
  }

  // Paragraph attributes, embeds and marks changed meanwhile in the moved text: the copy reads as
  // the text did once they applied.
  const after = textAfter(before, path, [...own, ...added]);
  const resynced: DocumentOperation<SchemaShape>[] = [];
  const seenBlocks = new Set<string>();
  for (const { id, key } of blockChanges) {
    if (id !== null && typed.has(elementKey(id))) continue;
    const target = followStart(follow, id);
    const seen = JSON.stringify([id === null ? null : elementKey(id), key]);
    if (sameAnchor(target, id) || seenBlocks.has(seen) || (target !== null && !after.has(target))) continue;
    seenBlocks.add(seen);
    const value = attributeValue(before.blockAttributesOf(id), key) ?? null;
    if (!jsonEquals(attributeValue(after.blockAttributesOf(target), key) ?? null, value)) {
      resynced.push(Object.freeze({ type: "text/block", path, id: target, key, value }));
    }
  }
  for (const id of embedChanges) {
    const target = followElement(follow, id);
    const embed = before.embedOf(id);
    if (target === id || embed === undefined || !after.has(target)) continue;
    if (!jsonEquals(after.embedOf(target)?.value, embed.value)) resynced.push(Object.freeze({ type: "text/set", path, id: target, key: embed.key, value: embed.value }));
  }
  const pairs: [pair: CopyPair, keys: Iterable<string>][] = [];
  if (concurrentKeys.size > 0) for (const pair of moves.moved) pairs.push([pair, concurrentKeys]);
  for (const pair of retyped) pairs.push([pair, new Set([...Object.keys(before.attributesOf(pair.source)), ...Object.keys(after.attributesOf(pair.copy))])]);
  const marks = new Map<string, { id: ElementId; index: number; value: JsonValue | null }[]>();
  for (const [{ source, copy }, keys] of pairs) {
    if (!before.has(source) || !after.has(copy)) continue;
    const had = before.attributesOf(source), has = after.attributesOf(copy);
    for (const key of keys) {
      const value = attributeValue(had, key) ?? null;
      if (jsonEquals(attributeValue(has, key) ?? null, value)) continue;
      let list = marks.get(key);
      if (list === undefined) marks.set(key, list = []);
      list.push({ id: copy, index: after.indexOf(copy), value });
    }
  }
  for (const [key, list] of marks) {
    list.sort((left, right) => left.index - right.index);
    let first = 0;
    for (let at = 1; at <= list.length; at++) {
      const current = list[at], start = list[first]!;
      if (current !== undefined && current.index === list[at - 1]!.index + 1 && jsonEquals(current.value, start.value)) continue;
      resynced.push(Object.freeze({ type: "text/mark", path, key, value: start.value,
        start: Object.freeze({ anchor: start.id, bind: "right" }), end: Object.freeze({ anchor: list[at - 1]!.id, bind: "left" }) }));
      first = at;
    }
  }
  return [...added, ...resynced];
}

/**
 * Whether a copy went to the text start, where its new line break ends it: a "\n" it starts with
 * is then the end of an empty paragraph, not of the paragraph before.
 */
function isMovedToTop({ before, value, copyOf }: Extract<DocumentOperation<SchemaShape>, { type: "text/insert" }>): boolean {
  const last = copyOf?.at(-1);
  return before === null && last?.start === null && last.offset + last.count === Array.from(value).length;
}

/**
 * Whether a paragraph ends right after an element of the Text, or at the text start, by a line
 * break that the batch typed there before its operation `at`, and did not delete.
 */
function paragraphEndsTyped(path: string, operations: TextOperations): (anchor: Anchor, at: number) => boolean {
  const deleted = new Set<string>();
  // The element of the Text that each element the batch inserted comes after.
  const bases = new Map<string, Anchor>();
  const ends = new Map<string, number>();
  const baseKey = (anchor: Anchor) => (anchor === null ? "" : elementKey(anchor));
  for (const operation of operations) if (operation.path === path) eachElement(operation, () => {}, (id) => deleted.add(elementKey(id)));
  for (const [index, operation] of operations.entries()) {
    if (operation.path !== path || (operation.type !== "text/insert" && operation.type !== "text/embed")) continue;
    const own = operation.before === null ? undefined : bases.get(elementKey(operation.before));
    const base = own === undefined ? operation.before : own;
    eachElement(operation, (id) => bases.set(elementKey(id), base), () => {});
    if (operation.type === "text/embed" || operation.copyOf !== undefined || ends.has(baseKey(base))) continue;
    if (Array.from(operation.value).some((value, offset) => value === "\n" && !deleted.has(elementKey(copyId(operation.id, offset))))) ends.set(baseKey(base), index);
  }
  return (anchor, at) => (ends.get(baseKey(anchor)) ?? at) < at;
}

/**
 * The operations with each copy of paragraphs at the end of the paragraph it follows, after what
 * was typed there meanwhile: right before the next line break, or at the end of the text. Copies
 * go between paragraphs, wherever moves took what they follow. A copy placed after what its writer
 * saw deleted, as undo places text back, keeps its place among the deleted text.
 */
function atParagraphEnd(
  path: string, before: TextState, operations: TextOperations, sent: TextOperations, edits: TextEdits, undone: ReadonlySet<string>
): TextOperations {
  const inserted = new Set<string>(), typed = new Set<string>();
  for (const operation of operations) if (operation.path === path) {
    const typing = (operation.type === "text/insert" || operation.type === "text/embed") && operation.copyOf === undefined;
    eachElement(operation, (id) => { inserted.add(elementKey(id)); if (typing) typed.add(elementKey(id)); }, () => {});
  }
  const isEnd = paragraphEndsTyped(path, operations);
  return operations.map((operation, at) => {
    // Where the writer placed it, before following moves: only text it saw ends a paragraph there.
    const placed = sent[at]!;
    if (operation.path !== path || operation.type !== "text/insert" || placed.type !== "text/insert" || operation.copyOf === undefined ||
      !operation.value.startsWith("\n") || isMovedToTop(placed)) return operation;
    if (operation.before !== null && typed.has(elementKey(operation.before))) {
      // After its own typing, the text up to here tells where the paragraph ends. Marks and
      // attributes tell nothing of it, and some of the marks are still to be dropped.
      const state = textAfter(before, path, operations.slice(0, at).filter(({ type }) => type === "text/insert" || type === "text/embed" || type === "text/delete"));
      if (!state.has(operation.before)) return operation;
      let last = state.knownIndexOf(operation.before);
      while (last + 1 < state.knownLength && !(state.has(state.knownIdAt(last + 1)) && state.valueFor(state.knownIdAt(last + 1)) === "\n")) last++;
      const end = state.knownIdAt(last);
      return sameAnchor(end, operation.before) ? operation : Object.freeze({ ...operation, before: end });
    }
    if ((operation.before !== null && (inserted.has(elementKey(operation.before)) || !before.knows(operation.before))) ||
      // Its own copies the server took back, the writer still sees.
      (placed.before !== null && !edits.seen(edits.current, placed.before) && !undone.has(elementKey(placed.before)))) return operation;
    let index = operation.before === null ? 0 : before.knownIndexOf(operation.before) + 1;
    while (index < before.knownLength && !(before.has(before.knownIdAt(index)) && before.valueFor(before.knownIdAt(index)) === "\n") &&
      !isEnd(index === 0 ? null : before.knownIdAt(index - 1), at)) index++;
    const anchor = index === 0 ? null : before.knownIdAt(index - 1);
    return sameAnchor(anchor, operation.before) ? operation : Object.freeze({ ...operation, before: anchor });
  });
}

/**
 * What the paragraphs a move takes hold as the server has them, or undefined when they hold
 * something else their writer saw: a writer that still shows moves the server took back can see
 * paragraphs the server does not have. Its own typing since its base may stand elsewhere than it saw.
 */
function movedParagraphs(
  source: ConcurrentSource<SchemaShape>, path: string, before: TextState, operations: TextOperations, own: CommitMoves,
  ownMoved: ReadonlySet<string>, dropped: ReadonlySet<string>, edits: TextEdits, typing: ReadonlySet<string>, placed: Placed
): ReadonlySet<string> | undefined {
  const stray = (id: ElementId) => {
    if (!edits.seen(edits.current, id)) return false;
    const insert = edits.insertEdit(id);
    return insert === undefined || insert.by !== source.clientId || insert.seq <= source.baseSeq;
  };
  const inside = new Set<string>();
  // What the batch deletes besides: its writer saw it gone from the paragraphs it moves.
  const deletes = new Set<string>();
  for (const operation of operations) {
    if (operation.path === path && operation.type === "text/delete") eachElement(operation, () => {}, (id) => deletes.add(elementKey(id)));
  }
  const moves = (id: ElementId) => ownMoved.has(elementKey(id)) || dropped.has(elementKey(id));
  /** Whether the first visible element from a known index that the batch neither drops nor deletes besides moves. */
  const movesNext = (from: number): boolean => {
    for (let index = from; index < before.knownLength; index++) {
      const id = before.knownIdAt(index), key = elementKey(id);
      if (!before.has(id) || dropped.has(key)) continue;
      if (ownMoved.has(key)) return true;
      if (!deletes.has(key)) return false;
    }
    return false;
  };
  /** Whether the writer saw the element where it stands: its own typing that went into another move's copy, it saw elsewhere. */
  const sawThere = (id: ElementId) => edits.seen(edits.current, id) && !placed.home.has(elementKey(id));
  /**
   * Whether the line break at a known index splits a paragraph the batch moves, which its writer
   * saw whole: the text its writer saw next is text it moves.
   */
  const splits = (at: number): boolean => {
    if (sawThere(before.knownIdAt(at))) return false;
    // All line breaks up to that text have one answer: a long paste has many.
    if (at < known.from || at >= known.to) known = { from: at, ...nextSeen(at + 1) };
    return known.moved;
  };
  let known = { from: 0, to: 0, moved: false };
  /** Where the next text is that the writer saw and did not delete, and whether the batch moves it as part of a paragraph. */
  const nextSeen = (from: number): { readonly to: number; readonly moved: boolean } => {
    for (let index = from; index < before.knownLength; index++) {
      const id = before.knownIdAt(index);
      if (!before.has(id)) continue;
      if (moves(id)) return { to: index, moved: before.valueFor(id) !== "\n" };
      if (!deletes.has(elementKey(id)) && sawThere(id)) return { to: index, moved: false };
    }
    return { to: before.knownLength, moved: false };
  };
  // The line break that swaps with the text start bounds the paragraphs moved to or from the top.
  const bound = own.swap === undefined ? undefined : elementKey(own.swap.taker);
  // From a known index to the end of the paragraphs moved there.
  const take = (from: number): boolean => {
    for (let index = from; index < before.knownLength; index++) {
      const id = before.knownIdAt(index);
      if (elementKey(id) === bound) return true;
      if (!before.has(id)) continue;
      if (dropped.has(elementKey(id))) {
        // A line break the batch drops with its copy ends the paragraphs, unless what follows moves too.
        if (before.valueFor(id) === "\n" && !movesNext(index + 1)) return true;
      } else if (!ownMoved.has(elementKey(id))) {
        // A line break the batch deletes joins paragraphs: it ends them, unless what follows moves too.
        if (before.valueFor(id) === "\n" && !(deletes.has(elementKey(id)) && movesNext(index + 1))) {
          if (!splits(index)) return true;
          // A paragraph moved in between the parts is not one the batch moves.
          if (!typing.has(elementKey(id))) continue;
        }
        if (!deletes.has(elementKey(id)) && stray(id)) return false;
      }
      inside.add(elementKey(id));
    }
    return true;
  };
  // The first paragraph has no line break to copy: a move that keeps it at the top takes it too.
  if (own.swap === undefined) {
    let index = 0;
    while (index < before.knownLength && !before.has(before.knownIdAt(index))) index++;
    if (index < before.knownLength && moves(before.knownIdAt(index)) && !take(index)) return undefined;
  }
  for (const lineBreak of own.lineBreaks) {
    inside.add(elementKey(lineBreak));
    if (!take(before.knownIndexOf(lineBreak) + 1)) return undefined;
  }
  if (own.swap !== undefined) {
    const { taker } = own.swap;
    // To the top, the paragraph the line break that takes the top starts; from the top, the first
    // paragraphs, up to that line break.
    // The new line break ends the copy of paragraphs moved to the top, and starts one of paragraphs
    // moved from there.
    if (!take(own.swap.fromTop ? 0 : before.knownIndexOf(taker) + 1)) return undefined;
  }
  return inside;
}

/**
 * The operations with what a move copies from elsewhere than the paragraphs it takes, as the
 * server has them, left there: its writer saw it in them, but the server placed it elsewhere.
 */
function withoutStrays(operations: TextOperations, path: string, strays: readonly CopyPair[]): TextOperations {
  if (strays.length === 0) return operations;
  const sources = new Set(strays.map(({ source }) => elementKey(source)));
  const kept = operations.flatMap((operation): DocumentOperation<SchemaShape>[] => {
    if (operation.path !== path || operation.type !== "text/delete") return [operation];
    const ids: ElementId[] = [];
    eachElement(operation, () => {}, (id) => { if (!sources.has(elementKey(id))) ids.push(id); });
    return ids.length === 0 ? [] : [Object.freeze({ ...operation, ranges: Object.freeze(rangesOf(ids)) })];
  });
  return [...kept, Object.freeze({ type: "text/delete", path, ranges: Object.freeze(rangesOf(strays.map(({ copy }) => copy))) })];
}

/**
 * What the writer typed in its batches since its base that the server placed in another writer's
 * copy: typed where a move the writer had not seen yet took the text away. Until the writer
 * receives those batches' commits, it sees that typing where it typed it.
 */
function writerPlaced(source: ConcurrentSource<SchemaShape>, path: string, state: TextState): Placed {
  const placed: Placed = { home: new Map(), first: new Map(), last: new Map() };
  const own = source.retained(source.baseSeq).commits.filter(({ commit }) => commit.serverSeq > source.baseSeq && commit.source.clientId === source.clientId);
  if (own.length === 0) return placed;
  const floor = Math.min(...own.map((entry) => entry.baseSeq));
  // Each copy the writer had not seen until the commit that made it: other writers' moves, and what
  // the server typed again in the writer's own. With what it copies and when.
  const sources = new Map<string, { readonly source: ElementId; readonly seq: number }>();
  // The line breaks other writers' moves swapped with the text start, and when.
  const starts = new Map<string, number>();
  for (const { commit, copies, baseSeq } of source.retained(floor).commits) {
    if (commit.serverSeq <= floor) continue;
    const mine = commit.source.clientId === source.clientId;
    const record = () => {
      const moves = commitMoves(commit.operations, copies ?? [], path, state);
      for (const { source: moved, copy } of moves?.moved ?? []) {
        if (!mine || localBunchSeq(copy.bunchId, source.clientId, path) === undefined) sources.set(elementKey(copy), { source: moved, seq: commit.serverSeq });
      }
      if (!mine && moves?.swap !== undefined) starts.set(elementKey(moves.swap.start), commit.serverSeq);
    };
    if (!mine || commit.serverSeq <= source.baseSeq) { record(); continue; }
    const copied = new Set((copies ?? []).filter((copy) => copy.path === path).map((copy) => elementKey(copy.id)));
    for (const operation of commit.operations) {
      if (operation.path !== path || (operation.type !== "text/insert" && operation.type !== "text/embed") || copied.has(elementKey(operation.id)) ||
        localBunchSeq(operation.id.bunchId, source.clientId, path) === undefined || operation.before === null) continue;
      if (placed.home.has(elementKey(operation.before))) { addPlaced(placed, operation, operation.before, operation.before); continue; }
      // Typed at the text start, which a move the writer had not seen took away with the first paragraph.
      const swapped = starts.get(elementKey(operation.before));
      // Right after that line break, what is not a copy is typing, the writer's own or another's.
      if (swapped !== undefined && swapped > baseSeq && startsCopy(state, operation.before, (id) => sources.get(elementKey(id))?.seq === swapped,
        (id) => !sources.has(elementKey(id)))) {
        addPlaced(placed, operation, null, operation.before);
        continue;
      }
      // After a copy its writer had not seen: it saw the text after what the copy copies.
      let home: ElementId | undefined;
      for (let copy = sources.get(elementKey(operation.before)), steps = sources.size; copy !== undefined && copy.seq > baseSeq && steps > 0; steps--) {
        home = copy.source;
        copy = sources.get(elementKey(home));
      }
      if (home !== undefined) addPlaced(placed, operation, home, operation.before);
    }
    record();
  }
  return placed;
}

/**
 * In cells: each line break that starts text which `operations` moved by joining two runs of
 * paragraphs, by key, with the element the text went after. `gone` tells what does not stand
 * between the two besides the deleted elements of `state`.
 */
function joinHeads(
  operations: TextOperations, copies: readonly TextCopy[], path: string, state: TextState, gone: (id: ElementId) => boolean
): Map<string, ElementId> {
  const heads = new Map<string, ElementId>();
  const anchors = new Map(operations.flatMap((operation) =>
    (insertsAt(operation, path) && operation.before !== null ? [[elementKey(operation.id), operation.before] as const] : [])));
  for (const { path: at, id, copyOf } of copies) {
    const from = copyOf[0], anchor = anchors.get(elementKey(id));
    if (at !== path || anchor === undefined || from === undefined || from.start === null || from.offset !== 0 || !state.knows(from.start)) continue;
    let index = state.knownIndexOf(from.start) - 1;
    while (index >= 0 && (!state.has(state.knownIdAt(index)) || gone(state.knownIdAt(index)))) index--;
    if (index < 0) continue;
    const start = state.knownIdAt(index), key = elementKey(start);
    // The pieces of one join follow each other: the first one tells where the text went.
    if (state.valueFor(start) === "\n" && !heads.has(key)) heads.set(key, anchor);
  }
  return heads;
}

/** The cell whose text stands at a known index of `state`: the one the last line break before it names. */
function cellAt(state: TextState, index: number): JsonValue | undefined {
  for (let at = index; at >= 0; at--) {
    const id = state.knownIdAt(at);
    if (state.has(id) && state.valueFor(id) === "\n") return state.blockAttributesOf(id)[CELL];
  }
  return undefined;
}

/** The operations with the text that a join moves after what was typed in the same cell meanwhile, right where it goes. */
function afterTyping(operations: TextOperations, path: string, state: TextState, typing: ReadonlySet<string>): TextOperations {
  return operations.map((operation) => {
    if (!insertsAt(operation, path) || operation.copyOf === undefined || operation.before === null || !state.knows(operation.before)) return operation;
    const from = state.knownIndexOf(operation.before), cell = cellAt(state, from);
    let to = from;
    for (; to + 1 < state.knownLength; to++) {
      const next = state.knownIdAt(to + 1);
      if (!typing.has(elementKey(next)) || (state.has(next) && state.valueFor(next) === "\n" && state.blockAttributesOf(next)[CELL] !== cell)) break;
    }
    return to === from ? operation : Object.freeze({ ...operation, before: state.knownIdAt(to) });
  });
}

function followMoves(
  source: ConcurrentSource<SchemaShape>, path: string, sent: TextOperations, newBunch: () => string
): TextOperations {
  let operations = sent;
  const before = source.states.get(path);
  if (!(before instanceof TextState)) throw new TypeError(`Not a Text: ${JSON.stringify(path)}`);
  const commits = source.retained(source.baseSeq).commits.filter(({ commit }) => commit.serverSeq > source.baseSeq);
  // Other writers' moves, and the server's taking back of this writer's own.
  const follow: Follow = { edges: new Map(), swaps: [], undone: new Set(), earlier: new Map(), heads: new Map() };
  const inCells = source.holdsCells(path);
  let undone = false;
  const placed = writerPlaced(source, path, before);
  const pending = commits.some(({ commit }) => commit.source.clientId === source.clientId);
  // Typing at the text start that the server typed again after paragraphs another writer moved to
  // the top, to keep it with the first paragraph, which did not move: where its writer saw it.
  const stayed = new Map<string, ElementId>();
  for (const { commit, copies } of commits) {
    const moves = commitMoves(commit.operations, copies ?? [], path, before);
    if (moves === undefined) continue;
    const mine = commit.source.clientId === source.clientId;
    addMoves(follow, moves, mine);
    if (inCells && !mine) {
      for (const [key, head] of joinHeads(commit.operations, copies ?? [], path, before, () => false)) follow.heads!.set(key, head);
    }
    if (!mine && moves.swap !== undefined && before.knows(moves.swap.start)) {
      // The server's copies, as opposed to the writer's: typed again right after the line break
      // that took the text start's place, before the first paragraph, which is no copy.
      const retyped = new Map(moves.moved.filter(({ copy }) => localBunchSeq(copy.bunchId, commit.source.clientId, path) === undefined)
        .map((pair) => [elementKey(pair.copy), pair] as const));
      const isRetyped = (id: ElementId) => retyped.has(elementKey(id));
      const made = new Set(moves.moved.map(({ copy }) => elementKey(copy)));
      const isCopy = (id: ElementId) => !isRetyped(id) && made.has(elementKey(id));
      if (retyped.size > 0 && !startsCopy(before, moves.swap.start, isCopy, isRetyped)) {
        for (let index = before.knownIndexOf(moves.swap.start) + 1; index < before.knownLength; index++) {
          const id = before.knownIdAt(index), pair = retyped.get(elementKey(id));
          if (pair !== undefined) stayed.set(elementKey(pair.source), pair.copy);
          else if (before.has(id)) break;
        }
      }
    }
    // What the server typed again in this writer's own copies, the writer did not see.
    if (mine) for (const { source: moved, copy } of moves.moved) {
      if (localBunchSeq(copy.bunchId, source.clientId, path) === undefined) follow.edges.set(elementKey(moved), copy);
    }
    if (moves.undone.length > 0) undone = true;
  }
  // A copy taken back may copy what a move the writer saw moved since: the writer kept its own
  // copy too, until the server took it back.
  if (undone) {
    for (const { commit, copies } of source.retained(0).commits) {
      if (commit.serverSeq > source.baseSeq) break;
      const moves = commitMoves(commit.operations, copies ?? [], path, before);
      for (const { source: moved, copy } of moves?.moved ?? []) follow.earlier!.set(elementKey(moved), copy);
    }
  }
  // The writer saw its own earlier batches, but not what the server added to them.
  const unseen = commits.map(({ commit }) => commit.source.clientId !== source.clientId ? commit.operations
    : commit.operations.filter((operation) => (operation.type !== "text/insert" && operation.type !== "text/embed") ||
      localBunchSeq(operation.id.bunchId, source.clientId, operation.path) === undefined));
  // Other moves' copies, which writers make, as opposed to the server's retyping.
  const copied = new Set(commits.flatMap(({ commit, copies }) => (copies ?? [])
    .filter((copy) => copy.path === path && localBunchSeq(copy.id.bunchId, commit.source.clientId, path) !== undefined)
    .map((copy) => elementKey(copy.id))));
  // Text typed that the writer did not see tells nothing of where it placed its own: other moves'
  // copies stand where the text was moved, and do tell.
  const typing = new Set<string>();
  for (const commitOperations of unseen) for (const operation of commitOperations) {
    if (operation.path === path && (operation.type === "text/insert" || operation.type === "text/embed") && !copied.has(elementKey(operation.id))) {
      eachElement(operation, (id) => typing.add(elementKey(id)), () => {});
    }
  }
  const starts = (): ReadonlyMap<DocumentOperation<SchemaShape>, Anchor> => {
    // In cells, nothing moves to or from the top: a line break, or what it was copied to, tells the
    // paragraph. The text that followed can stand in another run since, and tell another cell.
    if (inCells) return new Map();
    const edits = new TextEdits(before, path, [], source);
    return startsAtHome(before, path, operations, edits, writerText(source, path, before, edits, undone));
  };
  // The writer typed after moves that it does not know the server took back.
  if (undone && ownCopies(operations, path).length === 0 && startsParagraph(commits.map(({ commit }) => commit.operations), path, before, operations)) {
    const found = starts();
    operations = operations.map((operation) => {
      const start = found.get(operation);
      return start === undefined || !insertsAt(operation, path) || sameAnchor(start, operation.before) ? operation : Object.freeze({ ...operation, before: start });
    });
  }
  // Such moves build on each other, and the Text does not have the batch's own copies yet: they
  // are not followed, but lose together.
  const again = movesAgain(operations, path, follow.edges.size > 0 || follow.swaps.length > 0);
  const own = commitMoves(operations, ownCopies(operations, path), path, before);
  // What this batch moves: what it copies, and the line break that swaps with the text start.
  const ownMoved = new Set((own?.moved ?? []).map(({ source: moved }) => elementKey(moved)));
  if (own?.swap !== undefined) ownMoved.add(elementKey(own.swap.taker));
  const unplaced = new Set<DocumentOperation<SchemaShape>>();
  const placedOnly = (all: TextOperations) => (unplaced.size === 0 ? all : all.filter((operation) => !unplaced.has(operation)));
  if (again) {
    // Nobody else changed the Text, nor did the server: it is as the writer saw it.
    const asSeen = !undone && commits.every(({ commit }) => commit.operations.every((operation) => operation.path !== path ||
      (commit.source.clientId === source.clientId && ((operation.type !== "text/insert" && operation.type !== "text/embed") ||
        localBunchSeq(operation.id.bunchId, source.clientId, path) !== undefined))));
    if (asSeen) return operations;
    const stayedHome = typedAtHome(before, path, withoutRepeatedMoves(operations, path), undefined, starts());
    return inOrderMarks(before, path, operations, placedOnly(followConcurrentMoves(stayedHome, path, follow, before, new Set(), typing, placed, unplaced, stayed)), pending);
  }
  const moved = followConcurrentMoves(operations, path, follow, before, ownMoved, typing, placed, unplaced, stayed);
  // What the writer saw: nothing of this batch's own is needed for it.
  const edits = own === undefined ? undefined : new TextEdits(before, path, [], source);
  const followed = inOrderMarks(before, path, operations, placedOnly(edits === undefined ? moved : atParagraphEnd(path, before, moved, operations, edits, follow.undone!)), pending);
  if (own === undefined || own.moved.length === 0 && own.swap === undefined) return followed;
  // The Text is as the batch's writer saw it: no move can lose, and nothing was typed meanwhile.
  if (commits.every(({ commit }) => commit.operations.every((operation) => operation.path !== path))) return followed;
  // A move of a paragraph that a concurrent commit moved or merged first, or to or from the top
  // while a concurrent commit changed the first paragraph, loses as a whole.
  const lost = () => inOrderMarks(before, path, operations, placedOnly(followConcurrentMoves(typedAtHome(before, path, withoutMoves(operations, path, ownMoved, own.swap !== undefined), own.swap?.taker, starts()), path, follow, before, ownMoved, typing, placed, unplaced, stayed)), pending);
  if ([...inCells ? [] : own.lineBreaks, ...own.swap === undefined ? [] : [own.swap.taker]].some((id) => !before.has(id)) || (own.swap !== undefined && follow.swaps.length > 0)) {
    return lost();
  }
  // What the batch deletes with its copy goes with the move: it stays behind nowhere.
  // In a cell, text that another writer's join moved first stays where that put it.
  if (inCells && own.moved.some(({ source: id }) => follow.edges.has(elementKey(id)))) return lost();
  // A join there moves what its writer saw in a run of paragraphs, without the line break before it.
  const inside = inCells ? ownMoved : movedParagraphs(source, path, before, operations, own, ownMoved, new Set(own.dropped.map(elementKey)), edits!, typing, placed);
  if (inside === undefined) return lost();
  // A move to or from the top relies on which paragraph comes next to what it moves: it loses to
  // a concurrent move that placed paragraphs there.
  if (own.swap !== undefined) {
    const ownFollow: Follow = { edges: new Map(), swaps: [] };
    addMoves(ownFollow, own, false);
    const crowded = unseen.some((commit) => commit.some((operation) => operation.path === path &&
      (operation.type === "text/insert" || operation.type === "text/embed") && copied.has(elementKey(operation.id)) &&
      movedAnchor(ownFollow, before, operation.before) !== undefined));
    if (crowded) return lost();
    // Away from the top, the line break it takes starts the paragraph right after what it moves,
    // as its writer saw the text. One placed there since, even after typing the writer did not
    // see, would lose its line break instead and join the paragraph before it.
    if (own.swap.fromTop) {
      let next: ElementId | undefined;
      for (let index = 0; index < before.knownLength && next === undefined; index++) {
        const id = before.knownIdAt(index);
        if (before.has(id) && !inside.has(elementKey(id)) && !typing.has(elementKey(id))) next = id;
      }
      if (next === undefined || elementKey(next) !== elementKey(own.swap.taker)) return lost();
    }
  }
  const strays = own.moved.filter((pair) => before.has(pair.source) && !inside.has(elementKey(pair.source)));
  const stayedOut = withoutStrays(followed, path, strays), kept = inCells ? afterTyping(stayedOut, path, before, typing) : stayedOut;
  const taken: CommitMoves = strays.length === 0 ? own : { ...own, moved: own.moved.filter((pair) => !strays.includes(pair)) };
  // The writer's own typing does not count: what it saw in the text it moves, this batch copies.
  const gone = new Set<string>(typing);
  for (const operation of operations) if (operation.path === path) eachElement(operation, () => {}, (id) => gone.add(elementKey(id)));
  const heads = inCells ? joinHeads(kept, ownCopies(kept, path), path, before, (id) => gone.has(elementKey(id))) : new Map<string, ElementId>();
  return [...kept, ...followIntoCopies(kept, path, taken, before, unseen, typing, copied, newBunch, heads)];
}

/** The changes concurrent with a batch, each path's indexed when it is first asked about. */
/**
 * The value of each Map key at `path` that the batch's writer saw, where it may differ from the
 * server's: the value at `baseSeq`, then the writer's own later batches as it sent them.
 */
function writerMapValues(source: ConcurrentSource<SchemaShape>, path: string): Map<string, JsonValue | undefined> {
  const seen = new Map<string, JsonValue | undefined>();
  const own = new Map<string, MapOperation[]>();
  for (const { commit, mapBefore } of source.retained(source.baseSeq).commits) {
    if (commit.serverSeq <= source.baseSeq) continue;
    for (const entry of mapBefore ?? []) {
      if (entry.path !== path) continue;
      if (!seen.has(entry.key)) seen.set(entry.key, entry.value);
      if (commit.source.clientId !== source.clientId) continue;
      const sent = entry.sent ?? commit.operations.filter((operation): operation is MapOperation => isMapOperation(operation) &&
        operation.path === path && operation.key === entry.key);
      own.set(entry.key, [...own.get(entry.key) ?? [], ...sent]);
    }
  }
  for (const [key, operations] of own) {
    let value = seen.get(key);
    for (const operation of operations) value = applyMapOperation(value, operation);
    seen.set(key, value);
  }
  return seen;
}

/** The value `operation` leaves; an update that does not apply leaves the value as it was. */
function applyMapOperation(value: JsonValue | undefined, operation: MapOperation): JsonValue | undefined {
  if (operation.type === "map/set") return operation.value;
  if (operation.type === "map/delete") return undefined;
  return applyMapUpdate(value, operation) ?? value;
}

function mergeMapSets(
  source: ConcurrentSource<SchemaShape>, path: string, operations: readonly DocumentOperation<SchemaShape>[]
): readonly DocumentOperation<SchemaShape>[] {
  const state = source.states.get(path);
  if (!(state instanceof MapState)) throw new TypeError(`Not a Map: ${JSON.stringify(path)}`);
  const views = writerMapValues(source, path);
  // What the writer and the server have for each key, as the batch's operations apply.
  const seen = new Map<string, JsonValue | undefined>(), server = new Map<string, JsonValue | undefined>();
  const merged: DocumentOperation<SchemaShape>[] = [];
  for (const operation of operations) {
    if (operation.path !== path || !isMapOperation(operation)) {
      merged.push(operation);
      continue;
    }
    const { key } = operation;
    if (!server.has(key)) {
      const current = state.get(key);
      server.set(key, current);
      seen.set(key, views.has(key) ? views.get(key) : current);
    }
    const saw = seen.get(key), has = server.get(key);
    seen.set(key, applyMapOperation(saw, operation));
    if (operation.type !== "map/set" || jsonEquals(saw, has)) {
      server.set(key, applyMapOperation(has, operation));
      merged.push(operation);
      continue;
    }
    // The writer left the value as it saw it: the server's stays.
    if (jsonEquals(operation.value, saw)) continue;
    const set = mergedSet(operation, saw, has, source.validMapValue) ?? operation;
    server.set(key, set.value);
    merged.push(set);
  }
  return merged;
}

/** The server's value with the fields the writer changed from what it saw, if all three are objects. */
function mergedSet(
  operation: MapSetOperation, saw: JsonValue | undefined, has: JsonValue | undefined,
  valid: (path: string, key: string, value: JsonValue) => boolean
): MapSetOperation | undefined {
  const { value } = operation;
  if (!isJsonObject(saw) || !isJsonObject(value) || !isJsonObject(has)) return undefined;
  const fields: Record<string, JsonValue> = {};
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(saw, field) || !jsonEquals(saw[field], value[field])) {
      Object.defineProperty(fields, field, { value: value[field], enumerable: true, writable: true, configurable: true });
    }
  }
  const remove = Object.keys(saw).filter((field) => !Object.hasOwn(value, field));
  const next = applyMapUpdate(has, { type: "map/update", path: operation.path, key: operation.key, fields, remove })!;
  if (!valid(operation.path, operation.key, next)) return undefined;
  return Object.freeze({ type: "map/set", path: operation.path, key: operation.key, value: next });
}

export function concurrentChanges<S extends SchemaShape>(source: ConcurrentSource<S>): ConcurrentChanges<S> {
  const byPath = new Map<string, PathChanges>();
  // Bunches no writer can make: a writer's own end in a positive sequence number.
  let bunches = 0;
  const newBunch = () => JSON.stringify([source.clientId, "copy", source.serverSeq, ++bunches]);
  const at = (path: string) => {
    let changes = byPath.get(path);
    if (changes === undefined) byPath.set(path, changes = changesAt(source.commits, path));
    return changes;
  };
  return Object.freeze({
    commits: source.commits,
    keys: (path: Extract<keyof S, string>) => at(path).keys,
    inserted: (path: Extract<keyof S, string>, id: Readonly<ElementId>) => at(path).inserted.has(elementKey(id)),
    deleted: (path: Extract<keyof S, string>, id: Readonly<ElementId>) => at(path).deleted.has(elementKey(id)),
    textInsideDeletions(path: TextPath<S>, operations: readonly DocumentOperation<S>[]) {
      return Object.freeze(insideDeletions(textEdits(source, path, operations)));
    },
    lostReplacements(path: TextPath<S>, operations: readonly DocumentOperation<S>[]) {
      const target: string = path;
      const own = operations.filter((operation) => operation.path === target);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the shape's paths and operations are read.
      return Object.freeze(lostReplacements(textEdits(source, path, operations), own as unknown as readonly DocumentOperation<SchemaShape>[]));
    },
    mergeMapSets(path: MapPath<S>, operations: readonly DocumentOperation<S>[]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the shape's paths and operations are read and kept.
      const merged = mergeMapSets(source as unknown as ConcurrentSource<SchemaShape>, path, operations as unknown as readonly DocumentOperation<SchemaShape>[]);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Operations keep their paths, kinds and keys.
      return Object.freeze(merged as unknown as readonly DocumentOperation<S>[]);
    },
    followMoves(path: TextPath<S>, operations: readonly DocumentOperation<S>[]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the shape's paths and operations are read and kept.
      const followed = followMoves(source as unknown as ConcurrentSource<SchemaShape>, path, operations as unknown as TextOperations, newBunch);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Operations keep their paths, kinds and payloads.
      return Object.freeze(followed as unknown as readonly DocumentOperation<S>[]);
    },
  });
}
