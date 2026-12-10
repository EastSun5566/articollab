import type { ElementId } from "articulated";
import type { Cursor } from "./cursor.ts";
import type { SchemaShape, TextSchema } from "./schema.ts";
import type { CollectionState } from "./state.ts";
import type { DocumentOperation, ServerCommit } from "./runtime.ts";
import { applyOperations } from "./state.ts";
import { TextState, type TextCopy, type TextIdRange } from "./text.ts";

type TextPath<S extends SchemaShape> = { [K in keyof S]: S[K] extends TextSchema ? K : never }[keyof S] & string;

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
}

/** A commit the server retains, with the `baseSeq` of its batch (one before it when unknown). */
export interface RetainedCommit {
  readonly commit: ServerCommit;
  readonly baseSeq: number;
  /** What the commit's insertions copy, when any do. */
  readonly copies?: readonly TextCopy[];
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
  readonly retained: (from: number) => { readonly from: number; readonly commits: readonly RetainedCommit[] };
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

  constructor(
    before: TextState,
    path: string,
    own: readonly DocumentOperation<SchemaShape>[],
    source: ConcurrentSource<SchemaShape>
  ) {
    this.before = before;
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
          if (other) this.otherInserted.push(id);
          else if (edit.seq === Infinity) this.ownInserted.push(id);
        }, (id) => {
          const key = elementKey(id);
          const list = this.deletedBy.get(key);
          if (list === undefined) this.deletedBy.set(key, [edit]); else list.push(edit);
        });
      }
    };
    for (const { commit, baseSeq } of commits) {
      const edit: Edit = { seq: commit.serverSeq, by: commit.source.clientId, baseSeq: Math.max(baseSeq, from),
        deletes: commit.operations.some((operation) => operation.path === path && operation.type === "text/delete") };
      this.edits.push(edit);
      record(edit, commit.operations, commit.serverSeq > source.baseSeq && edit.by !== source.clientId);
    }
    this.current = { seq: Infinity, by: source.clientId, baseSeq: Math.max(source.baseSeq, from),
      deletes: own.some((operation) => operation.type === "text/delete") };
    this.edits.push(this.current);
    record(this.current, own, false);
  }

  /** Whether `viewer` saw the element when it made its edit. */
  seen(viewer: Edit, id: Readonly<ElementId>): boolean {
    const key = elementKey(id);
    const insert = this.insertedBy.get(key);
    const deletes = this.deletedBy.get(key) ?? [];
    if (insert !== undefined) {
      if (insert.seq > viewer.baseSeq && !(insert.by === viewer.by && insert.seq <= viewer.seq)) return false;
    } else if (!this.before.has(id) && deletes.length === 0) {
      // Deleted before any edit here was made.
      return false;
    }
    return !deletes.some((edit) => edit.seq <= viewer.baseSeq || (edit.by === viewer.by && edit.seq < viewer.seq));
  }

  /** Whether an edit concurrent with `edit` deleted the element. */
  deletedConcurrently(edit: Edit, id: Readonly<ElementId>): boolean {
    return (this.deletedBy.get(elementKey(id)) ?? []).some((deleter) => concurrentEdits(deleter, edit));
  }

  /** Whether `edit` itself deleted the element. */
  deletedIn(edit: Edit, id: Readonly<ElementId>): boolean {
    return (this.deletedBy.get(elementKey(id)) ?? []).includes(edit);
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
    if (operation.type !== "text/insert") continue;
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

/** The changes concurrent with a batch, each path's indexed when it is first asked about. */
export function concurrentChanges<S extends SchemaShape>(source: ConcurrentSource<S>): ConcurrentChanges<S> {
  const byPath = new Map<string, PathChanges>();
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
  });
}
