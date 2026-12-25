// Groups of a Map's keys, kept in order and carried from one version of the Map to the next.
import type { JsonValue } from "./schema.ts";
import { HamtMap } from "./vendor/hamt.ts";

/** What `defineIndex()` takes: how to group a Map's values, and optionally how to order each group. */
export type MapIndexDefinition<T extends JsonValue> = {
  /** The group a value belongs to, several groups, or `undefined` for none. Read only the value. */
  readonly by: (value: T) => string | readonly string[] | undefined;
} & ({
  /** What to order a group by: numbers ascending, then strings by UTF-16 code unit. */
  readonly order?: (value: T) => string | number;
  readonly compare?: undefined;
} | {
  readonly order?: undefined;
  /** Orders two values of a group, like `Array.prototype.sort()`. */
  readonly compare: (left: T, right: T) => number;
});

/** An index for a Map's `group()`. Make it with `defineIndex()`. */
export class MapIndex<T extends JsonValue> {
  private readonly by: MapIndexDefinition<T>["by"];
  private readonly sort: (left: T, right: T) => number;
  private readonly order: ((value: T) => string | number) | undefined;

  /** Internal; use `defineIndex()`. */
  constructor(by: MapIndexDefinition<T>["by"], sort: (left: T, right: T) => number, order?: (value: T) => string | number) {
    this.by = by;
    this.sort = sort;
    this.order = order;
    Object.freeze(this);
  }

  /** Internal: the groups of a value, each once. */
  groupsOf(value: T | undefined): readonly string[] {
    if (value === undefined) return NONE;
    const by = this.by, groups = by(value);
    if (groups === undefined) return NONE;
    if (typeof groups === "string") return [groups];
    if (!Array.isArray(groups) || groups.some((group) => typeof group !== "string")) {
      throw new TypeError("An index's by() must return a string, an array of strings or undefined");
    }
    return [...new Set<string>(groups)];
  }

  /** Internal: the order of two values, 0 when only their keys decide. */
  compare(left: T, right: T): number {
    const sort = this.sort;
    return sort(left, right);
  }

  /** Internal: what `order` gives for a value. */
  orderOf(value: T): string | number {
    const order = this.order;
    if (order === undefined) throw new TypeError("rankIn() needs an index with an order");
    return order(value);
  }
}

/**
 * Describes how to find a Map's keys by a field of their values, such as the cards of a column:
 * pass it to the Map's `group()`. Define it once, outside the function that reads it, because each
 * new index is built from the whole Map.
 */
export function defineIndex<T extends JsonValue>(definition: MapIndexDefinition<T>): MapIndex<T> {
  if (typeof definition !== "object" || definition === null || typeof definition.by !== "function") {
    throw new TypeError("An index needs a by function");
  }
  const { by, order, compare } = definition;
  if (order !== undefined && compare !== undefined) throw new TypeError("An index takes order or compare, not both");
  if (compare !== undefined) {
    if (typeof compare !== "function") throw new TypeError("An index's compare must be a function");
    return new MapIndex(by, compare);
  }
  if (order === undefined) return new MapIndex(by, () => 0);
  if (typeof order !== "function") throw new TypeError("An index's order must be a function");
  return new MapIndex(by, (left, right) => compareOrders(order(left), order(right)), order);
}

function compareOrders(left: unknown, right: unknown): number {
  if (!isOrder(left) || !isOrder(right)) throw new TypeError("An index's order() must return a string or a number");
  if (typeof left !== typeof right) return typeof left === "number" ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function isOrder(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && !Number.isNaN(value));
}

/** UTF-16 code unit order, the same on every replica. */
export function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

type Groups = HamtMap<readonly string[]>;
type Entry<T> = readonly [key: string, value: T];
const NONE: readonly string[] = Object.freeze([]);

/** An index as it was read last. */
interface Read<T extends JsonValue> {
  readonly entries: HamtMap<T>;
  readonly groups: Groups;
}

/**
 * The indexes read on any version of one Map. A version's groups come from the version read before
 * it and the keys that differ, so an edit costs nothing until someone reads an index again.
 */
export class MapIndexes<T extends JsonValue> {
  private readonly lastRead = new WeakMap<MapIndex<T>, Read<T>>();

  group(entries: HamtMap<T>, index: MapIndex<T>, name: string): readonly string[] {
    const last = this.lastRead.get(index);
    if (last?.entries === entries) return last.groups.get(name) ?? NONE;
    // Past a quarter of the Map, grouping it again is about as fast.
    const changed = last?.entries.changedKeys(entries, Math.max(16, entries.size / 4));
    const groups = last === undefined || changed === undefined
      ? buildGroups(entries, index)
      : updateGroups(last.groups, last.entries, entries, changed, index);
    this.lastRead.set(index, { entries, groups });
    return groups.get(name) ?? NONE;
  }
}

function compareEntries<T extends JsonValue>(index: MapIndex<T>, left: Entry<T>, right: Entry<T>): number {
  return index.compare(left[1], right[1]) || compareKeys(left[0], right[0]);
}

function buildGroups<T extends JsonValue>(entries: HamtMap<T>, index: MapIndex<T>): Groups {
  const members = new Map<string, Entry<T>[]>();
  for (const entry of entries.entries()) {
    for (const group of index.groupsOf(entry[1])) {
      const list = members.get(group);
      if (list === undefined) members.set(group, [entry]);
      else list.push(entry);
    }
  }
  return HamtMap.empty<readonly string[]>().mutate((draft) => {
    for (const [group, list] of members) {
      draft.set(group, Object.freeze(list.sort((left, right) => compareEntries(index, left, right)).map(([key]) => key)));
    }
  });
}

interface GroupEdit<T> {
  readonly removed: Entry<T>[];
  readonly added: Entry<T>[];
}

function updateGroups<T extends JsonValue>(
  groups: Groups, previous: HamtMap<T>, entries: HamtMap<T>, changed: readonly string[], index: MapIndex<T>
): Groups {
  const edits = new Map<string, GroupEdit<T>>();
  const editOf = (group: string): GroupEdit<T> => {
    const found = edits.get(group);
    if (found !== undefined) return found;
    const edit = { removed: [], added: [] };
    edits.set(group, edit);
    return edit;
  };
  for (const key of changed) {
    const before = previous.get(key), after = entries.get(key);
    const from = index.groupsOf(before), to = index.groupsOf(after);
    // A group keeps its array when the change neither moves a key into or out of it nor reorders it.
    const moved = before === undefined || after === undefined || index.compare(before, after) !== 0;
    if (before !== undefined) for (const group of from) if (moved || !to.includes(group)) editOf(group).removed.push([key, before]);
    if (after !== undefined) for (const group of to) if (moved || !from.includes(group)) editOf(group).added.push([key, after]);
  }
  let next = groups;
  for (const [group, edit] of edits) {
    const keys = editGroup(groups.get(group) ?? NONE, edit, previous, index);
    next = keys.length === 0 ? next.delete(group) : next.set(group, Object.freeze(keys));
  }
  return next;
}

/** `keys` without the removed ones and with the added ones in their places, by the `previous` values. */
function editGroup<T extends JsonValue>(
  keys: readonly string[], { removed, added }: GroupEdit<T>, previous: HamtMap<T>, index: MapIndex<T>
): string[] {
  const cuts: { readonly at: number; readonly add?: string }[] = [];
  for (const entry of added.sort((left, right) => compareEntries(index, left, right))) {
    cuts.push({ at: placeOf(keys, entry, previous, index), add: entry[0] });
  }
  for (const entry of removed) {
    const place = placeOf(keys, entry, previous, index);
    // A compare() that contradicts itself can hide a key from the search.
    const at = keys[place] === entry[0] ? place : keys.indexOf(entry[0]);
    if (at !== -1) cuts.push({ at });
  }
  // Stable, and added keys come first: one that takes the place of a removed key goes before it.
  cuts.sort((left, right) => left.at - right.at);
  const result: string[] = [];
  let at = 0;
  for (const cut of cuts) {
    while (at < cut.at) result.push(keys[at++]!);
    if (cut.add === undefined) at++;
    else result.push(cut.add);
  }
  while (at < keys.length) result.push(keys[at++]!);
  return result;
}

/** The index of the first of `keys` that does not sort before `entry`. */
function placeOf<T extends JsonValue>(
  keys: readonly string[], entry: Entry<T>, previous: HamtMap<T>, index: MapIndex<T>
): number {
  let low = 0, high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1, key = keys[middle]!;
    if (compareEntries(index, [key, previous.get(key)!], entry) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}
