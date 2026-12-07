import type { ElementId } from "articulated";
import type { SchemaShape, TextSchema } from "./schema.ts";
import type { CollectionState } from "./state.ts";
import type { DocumentOperation, ServerCommit } from "./runtime.ts";
import { applyOperations } from "./state.ts";
import { TextState } from "./text.ts";

type TextPath<S extends SchemaShape> = { [K in keyof S]: S[K] extends TextSchema ? K : never }[keyof S] & string;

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
   * between two elements that were next to each other for the writer who deleted them. That is
   * text this batch typed into what those commits deleted, and text those commits typed into what
   * this batch deletes. Text typed right before or after the deleted text is not inside it.
   */
  textInsideDeletions(path: TextPath<S>, operations: readonly DocumentOperation<S>[]): readonly ElementId[];
}

/** Keys and element IDs that commits changed at one path. */
interface PathChanges {
  readonly keys: Set<string>;
  readonly inserted: Set<string>;
  /** The inserted elements, in the order they were inserted. */
  readonly insertedIds: ElementId[];
  readonly deleted: Set<string>;
}

function elementKey(bunchId: string, counter: number): string {
  return `${counter} ${bunchId}`;
}

function changesAt(commits: readonly Pick<ServerCommit, "operations">[], path: string): PathChanges {
  const changes: PathChanges = { keys: new Set(), inserted: new Set(), insertedIds: [], deleted: new Set() };
  const insert = (bunchId: string, counter: number) => {
    changes.inserted.add(elementKey(bunchId, counter));
    changes.insertedIds.push({ bunchId, counter });
  };
  for (const commit of commits) {
    for (const operation of commit.operations) {
      if (operation.path !== path) continue;
      switch (operation.type) {
        case "map/set": case "map/delete": case "map/update": case "counterMap/add": case "counterMap/delete":
          changes.keys.add(operation.key);
          break;
        case "list/insert": case "text/embed":
          insert(operation.id.bunchId, operation.id.counter);
          break;
        case "list/delete":
          changes.deleted.add(elementKey(operation.id.bunchId, operation.id.counter));
          break;
        case "text/insert": {
          // Each Unicode code point is an element, numbered on from the first.
          let counter = operation.id.counter;
          for (const _ of operation.value) insert(operation.id.bunchId, counter++);
          break;
        }
        case "text/delete":
          for (const range of operation.ranges) {
            for (let offset = 0; offset < range.count; offset++) {
              changes.deleted.add(elementKey(range.start.bunchId, range.start.counter + offset));
            }
          }
          break;
        default:
          break;
      }
    }
  }
  return changes;
}

/**
 * Text elements inside a deletion they were concurrent with, once `own` (the batch's operations at
 * the path) apply to `before`, given what concurrent commits changed there (`others`).
 */
function insideDeletions(before: TextState, own: readonly DocumentOperation<SchemaShape>[], path: string, others: PathChanges): ElementId[] {
  const next = new Map<string, CollectionState>([[path, before]]);
  applyOperations(next, own);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Text operations keep a Text a Text.
  const after = next.get(path) as TextState;
  const mine = changesAt([{ operations: own }], path);
  const key = (id: Readonly<ElementId>) => elementKey(id.bunchId, id.counter);
  // What the batch's writer saw: not typed since by others or in this batch, and not deleted
  // before (by then, or by the writer itself).
  const seen = (id: Readonly<ElementId>) => {
    const name = key(id);
    return !others.inserted.has(name) && !mine.inserted.has(name) && (before.has(id) || others.deleted.has(name));
  };
  // The nearest element the writer saw on each side, remembered for every element walked past.
  const nearest = [new Map<number, ElementId | null>(), new Map<number, ElementId | null>()] as const;
  const neighbor = (index: number, step: -1 | 1): ElementId | null => {
    const memo = nearest[step < 0 ? 0 : 1];
    const walked: number[] = [];
    let found: ElementId | null = null;
    for (let at = index + step; at >= 0 && at < after.knownLength; at += step) {
      const known = memo.get(at);
      if (known !== undefined) { found = known; break; }
      const id = after.knownIdAt(at);
      if (seen(id)) { found = id; break; }
      walked.push(at);
    }
    for (const at of walked) memo.set(at, found);
    return found;
  };
  const inside = (id: Readonly<ElementId>, deleted: ReadonlySet<string>) => {
    const index = after.knownIndexOf(id);
    const left = neighbor(index, -1), right = neighbor(index, 1);
    return left !== null && right !== null && deleted.has(key(left)) && deleted.has(key(right));
  };
  const found: ElementId[] = [];
  // Typed here into text that others deleted meanwhile.
  for (const id of mine.insertedIds) if (after.has(id) && inside(id, others.deleted)) found.push(id);
  // Typed by others into text that this batch deletes.
  for (const id of others.insertedIds) if (after.has(id) && inside(id, mine.deleted)) found.push(id);
  return found;
}

/**
 * The changes in `commits`, each path's indexed when it is first asked about. `states` is the
 * server's document before the batch.
 */
export function concurrentChanges<S extends SchemaShape>(
  commits: readonly ServerCommit<DocumentOperation<S>>[],
  states: ReadonlyMap<string, CollectionState>
): ConcurrentChanges<S> {
  const byPath = new Map<string, PathChanges>();
  const at = (path: string) => {
    let changes = byPath.get(path);
    if (changes === undefined) byPath.set(path, changes = changesAt(commits, path));
    return changes;
  };
  return Object.freeze({
    commits,
    keys: (path: Extract<keyof S, string>) => at(path).keys,
    inserted: (path: Extract<keyof S, string>, id: Readonly<ElementId>) => at(path).inserted.has(elementKey(id.bunchId, id.counter)),
    deleted: (path: Extract<keyof S, string>, id: Readonly<ElementId>) => at(path).deleted.has(elementKey(id.bunchId, id.counter)),
    textInsideDeletions(path: TextPath<S>, operations: readonly DocumentOperation<S>[]) {
      const before = states.get(path);
      if (!(before instanceof TextState)) throw new TypeError(`Not a Text: ${JSON.stringify(path)}`);
      const target: string = path;
      const own = operations.filter((operation) => operation.path === target);
      return Object.freeze(insideDeletions(before, own, path, at(path)));
    },
  });
}
