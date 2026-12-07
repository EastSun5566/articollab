import type { ElementId } from "articulated";
import type { SchemaShape } from "./schema.ts";
import type { DocumentOperation, ServerCommit } from "./runtime.ts";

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
}

/** Keys and element IDs that commits changed at one path. */
interface PathChanges {
  readonly keys: Set<string>;
  readonly inserted: Set<string>;
  readonly deleted: Set<string>;
}

function elementKey(bunchId: string, counter: number): string {
  return `${counter} ${bunchId}`;
}

function changesAt(commits: readonly ServerCommit[], path: string): PathChanges {
  const changes: PathChanges = { keys: new Set(), inserted: new Set(), deleted: new Set() };
  for (const commit of commits) {
    for (const operation of commit.operations) {
      if (operation.path !== path) continue;
      switch (operation.type) {
        case "map/set": case "map/delete": case "map/update": case "counterMap/add": case "counterMap/delete":
          changes.keys.add(operation.key);
          break;
        case "list/insert": case "text/embed":
          changes.inserted.add(elementKey(operation.id.bunchId, operation.id.counter));
          break;
        case "list/delete":
          changes.deleted.add(elementKey(operation.id.bunchId, operation.id.counter));
          break;
        case "text/insert": {
          // Each Unicode code point is an element, numbered on from the first.
          let counter = operation.id.counter;
          for (const _ of operation.value) changes.inserted.add(elementKey(operation.id.bunchId, counter++));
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

/** The changes in `commits`, each path's indexed when it is first asked about. */
export function concurrentChanges<S extends SchemaShape>(
  commits: readonly ServerCommit<DocumentOperation<S>>[]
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
  });
}
