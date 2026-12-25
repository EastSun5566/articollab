import type { JsonValue } from "./schema.ts";
import { HamtMap } from "./vendor/hamt.ts";
import { isJsonObject, jsonEquals, validateJsonValue } from "./json.ts";
import { checkPayload, PayloadValidationError, type PayloadSchema } from "./payload.ts";
import { CollectionObservers, type ObserverTargets } from "./observe.ts";
import { compareKeys, MapIndex, MapIndexes } from "./map-index.ts";
import { isRank, rankBetween } from "./rank.ts";

export interface MapSetOperation<
  Path extends string = string,
  T extends JsonValue = JsonValue,
> {
  readonly type: "map/set";
  readonly path: Path;
  readonly key: string;
  readonly value: T;
}

export interface MapDeleteOperation<Path extends string = string> {
  readonly type: "map/delete";
  readonly path: Path;
  readonly key: string;
}

/** Field values for a Map value of type `T`: every field optional, `undefined` meaning absent. */
export type MapFields<T extends JsonValue> = T extends readonly unknown[]
  ? never
  : T extends { readonly [key: string]: JsonValue }
    ? { readonly [K in keyof T]?: T[K] | undefined }
    : never;

/** The keys of `T` that it lets you leave out. */
type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];

/**
 * Fields that `update()` sets for a Map value of type `T`: every field optional. Only a field `T`
 * marks optional may be `undefined`, which removes it. With `exactOptionalPropertyTypes`, TypeScript
 * also refuses an explicit `undefined` for a required field.
 */
export type MapUpdateFields<T extends JsonValue> = T extends readonly unknown[]
  ? never
  : T extends { readonly [key: string]: JsonValue }
    ? { readonly [K in keyof T]?: K extends OptionalKeys<T> ? T[K] | undefined : T[K] }
    : never;

export interface MapUpdateOptions<T extends JsonValue> {
  /**
   * Fields that must still hold these values, or be absent where the value is `undefined`. The
   * server checks them against its own state when the batch arrives and rejects the batch if one
   * does not hold.
   */
  readonly expect?: MapFields<T>;
}

/**
 * Changes some top-level fields of an object value and keeps the rest. It applies only if the value
 * is present and is an object, and, with `expect` and `expectMissing`, only if those fields still
 * hold those values (by JSON equality) or are absent.
 */
export interface MapUpdateOperation<Path extends string = string> {
  readonly type: "map/update";
  readonly path: Path;
  readonly key: string;
  /** Fields to set. */
  readonly fields: Readonly<Record<string, JsonValue>>;
  /** Fields to remove. */
  readonly remove?: readonly string[];
  /** Fields that must equal these values. */
  readonly expect?: Readonly<Record<string, JsonValue>>;
  /** Fields that must be absent. */
  readonly expectMissing?: readonly string[];
}

export type MapOperation<
  Path extends string = string,
  T extends JsonValue = JsonValue,
> = MapSetOperation<Path, T> | MapDeleteOperation<Path> | MapUpdateOperation<Path>;

/** A Map snapshot: an own-property JSON object from key to value. */
export type MapSnapshotData<T extends JsonValue = JsonValue> = Readonly<Record<string, T>>;

/** One key's visible change. `previous` is undefined when a set adds the key. */
export type MapChange<T extends JsonValue = JsonValue> =
  | { readonly type: "set"; readonly key: string; readonly value: T; readonly previous: T | undefined }
  | { readonly type: "delete"; readonly key: string; readonly previous: T };

export interface MapChangeEvent<T extends JsonValue = JsonValue> {
  /** Sorted by key. */
  readonly changes: readonly MapChange<T>[];
}

/** An optimistic collaborative map from string keys to immutable values, iterated in key order. */
export interface MapCollection<T extends JsonValue> extends Iterable<[string, T]> {
  readonly size: number;
  get(key: string): T | undefined;
  has(key: string): boolean;
  set(key: string, value: T): void;
  /**
   * Sets some top-level fields of an object value, keeping the others; `undefined` removes an optional field.
   * Returns false, recording nothing, if the key is absent here or `expect` does not hold here. The
   * server applies the fields to the value it has, and rejects the batch if the key is gone by then,
   * `expect` no longer holds or the result fails the payload schema.
   */
  update(key: string, fields: MapUpdateFields<T>, options?: MapUpdateOptions<T>): boolean;
  /** Records a delete even when the key is absent here; returns whether it was present here. */
  delete(key: string): boolean;
  /** Deletes every key visible here, in one batch. */
  clear(): void;
  keys(): IterableIterator<string>;
  values(): IterableIterator<T>;
  entries(): IterableIterator<[string, T]>;
  /**
   * The keys whose values belong to one group of an index from `defineIndex()`, in its order, and by
   * key where that is equal. The array is frozen, and stays the same one while the group does.
   */
  group(index: MapIndex<T>, name: string): readonly string[];
  /**
   * A rank that puts `key` in a group right before the key `before`, or last if `before` is absent
   * or not in the group. Write it, with the group, to the field the index's `order` reads. `key`
   * keeps its rank if it is there already. Ranks of other keys never change.
   */
  rankIn(index: MapIndex<T>, name: string, key: string, before?: string | null): string;
  /** A new plain object with the visible entries. */
  toObject(): Record<string, T>;
  /** Subscribes from the current view; changes are sorted by key. */
  observe(listener: (event: MapChangeEvent<T>) => void): () => void;
}

const keyTargets: ObserverTargets<string> = { key: (key) => key, own: (key) => key };

function setChange<T extends JsonValue>(key: string, value: T, previous: T | undefined): MapChange<T> {
  return Object.freeze({ type: "set", key, value, previous });
}

function deleteChange<T extends JsonValue>(key: string, previous: T): MapChange<T> {
  return Object.freeze({ type: "delete", key, previous });
}

/** Internal persistent state for one Map collection. */
export class MapState<T extends JsonValue> {
  private readonly entriesByKey: HamtMap<T>;
  /** Shared by every state that comes from the same one. */
  private readonly indexes: MapIndexes<T>;
  private sortedKeys: readonly string[] | undefined;

  private constructor(entriesByKey: HamtMap<T>, indexes: MapIndexes<T> = new MapIndexes()) {
    this.entriesByKey = entriesByKey;
    this.indexes = indexes;
  }

  static empty<T extends JsonValue>(): MapState<T> {
    return new MapState(HamtMap.empty<T>());
  }

  static load<T extends JsonValue>(snapshot: MapSnapshotData<T>): MapState<T> {
    if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
      throw new Error("Map snapshot must be an object");
    }
    const entries = HamtMap.empty<T>().mutate((draft) => {
      for (const key of Object.keys(snapshot)) {
        const value = snapshot[key];
        if (value === undefined) throw new Error(`Map snapshot value is missing for key: ${JSON.stringify(key)}`);
        draft.set(key, value);
      }
    });
    return new MapState(entries);
  }

  get size(): number {
    return this.entriesByKey.size;
  }

  get(key: string): T | undefined {
    return this.entriesByKey.get(key);
  }

  has(key: string): boolean {
    return this.entriesByKey.get(key) !== undefined;
  }

  set(operation: MapSetOperation<string, T>): MapState<T> {
    if (Object.is(this.get(operation.key), operation.value)) return this;
    return new MapState(this.entriesByKey.set(operation.key, operation.value), this.indexes);
  }

  /** The state after an update, or undefined if the value is absent, not an object or not as expected. */
  update(operation: MapUpdateOperation): MapState<T> | undefined {
    const current = this.get(operation.key);
    const merged = applyMapUpdate(current, operation);
    if (merged === undefined) return undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An update keeps an object value an object; its payload is checked where it is written.
    return merged === current ? this : new MapState(this.entriesByKey.set(operation.key, merged as T), this.indexes);
  }

  /** Deleting an absent key is a legal no-op. */
  delete(operation: MapDeleteOperation): MapState<T> {
    if (!this.has(operation.key)) return this;
    return new MapState(this.entriesByKey.delete(operation.key), this.indexes);
  }

  keys(): readonly string[] {
    this.sortedKeys ??= Object.freeze([...this.entriesByKey.entries()].map(([key]) => key).sort(compareKeys));
    return this.sortedKeys;
  }

  *entries(): IterableIterator<[string, T]> {
    for (const key of this.keys()) yield [key, this.get(key)!];
  }

  group(index: MapIndex<T>, name: string): readonly string[] {
    return this.indexes.group(this.entriesByKey, index, name);
  }

  visibleEquals(other: MapState<T>): boolean {
    if (this === other) return true;
    if (this.size !== other.size) return false;
    for (const [key, value] of this.entriesByKey.entries()) {
      if (!Object.is(value, other.get(key))) return false;
    }
    return true;
  }

  /** Whether one key has the same presence and value (by Object.is) in both states. */
  visibleKeyEquals(other: MapState<T>, key: string): boolean {
    return Object.is(this.get(key), other.get(key));
  }

  /** Visible changes to a later state; with targets, every other key must be unchanged. */
  changesTo(other: MapState<T>, targets?: Iterable<string>): MapChangeEvent<T> {
    const changes: MapChange<T>[] = [];
    if (this !== other) {
      const keys = targets === undefined ? new Set([...this.keys(), ...other.keys()]) : new Set(targets);
      for (const key of [...keys].sort(compareKeys)) {
        const before = this.get(key), after = other.get(key);
        if (Object.is(before, after)) continue;
        changes.push(after === undefined ? deleteChange(key, before!) : setChange(key, after, before));
      }
    }
    return Object.freeze({ changes: Object.freeze(changes) });
  }

  save(): MapSnapshotData<T> {
    // fromEntries defines own properties, so "__proto__" stays an ordinary key.
    return Object.freeze(Object.fromEntries(this.entries()));
  }
}

export function mapUpdateFieldConflict(
  fields: MapUpdateOperation["fields"], remove: MapUpdateOperation["remove"],
  expect: MapUpdateOperation["expect"], expectMissing: MapUpdateOperation["expectMissing"],
): { readonly field: "remove" | "expectMissing"; readonly message: string } | undefined {
  const removed = remove?.find((field) => Object.hasOwn(fields, field));
  if (removed !== undefined) return { field: "remove", message: `field is both set and removed: ${removed}` };
  const missing = expect === undefined ? undefined : expectMissing?.find((field) => Object.hasOwn(expect, field));
  if (missing !== undefined) return { field: "expectMissing", message: `field is both expected and missing: ${missing}` };
  return undefined;
}

function assertMapUpdateFields({ fields, remove, expect, expectMissing }: MapUpdateOperation): void {
  const conflict = mapUpdateFieldConflict(fields, remove, expect, expectMissing);
  if (conflict !== undefined) throw new TypeError(conflict.message);
}

/**
 * The value an update leaves, as the server computes it, or undefined if the update does not apply
 * to `current`: absent, not an object, or not as expected. Fields keep their order and new fields
 * follow. Contradictory fields throw TypeError. For a resolver that checks the value an update would leave.
 */
export function applyMapUpdate(current: JsonValue | undefined, operation: MapUpdateOperation): JsonValue | undefined {
  assertMapUpdateFields(operation);
  if (!isJsonObject(current)) return undefined;
  for (const field of Object.keys(operation.expect ?? {})) {
    if (!Object.hasOwn(current, field) || !jsonEquals(current[field], operation.expect![field])) return undefined;
  }
  for (const field of operation.expectMissing ?? []) {
    if (Object.hasOwn(current, field)) return undefined;
  }
  const removed = new Set(operation.remove);
  const changes = Object.keys(operation.fields).some((field) => !Object.hasOwn(current, field) || !Object.is(current[field], operation.fields[field])) ||
    [...removed].some((field) => Object.hasOwn(current, field));
  if (!changes) return current;
  const fields = current as Readonly<Record<string, JsonValue>>;
  const entries: [string, JsonValue][] = [];
  for (const field of Object.keys(fields)) {
    if (removed.has(field)) continue;
    entries.push([field, Object.hasOwn(operation.fields, field) ? operation.fields[field]! : fields[field]!]);
  }
  for (const field of Object.keys(operation.fields)) {
    if (!Object.hasOwn(current, field)) entries.push([field, operation.fields[field]!]);
  }
  // fromEntries defines own properties, so "__proto__" stays an ordinary field.
  return Object.freeze(Object.fromEntries(entries));
}

export function freezeMapOperation<Path extends string, T extends JsonValue>(
  operation: MapSetOperation<Path, T>
): MapSetOperation<Path, T>;
export function freezeMapOperation<Path extends string>(
  operation: MapDeleteOperation<Path>
): MapDeleteOperation<Path>;
export function freezeMapOperation<Path extends string>(
  operation: MapUpdateOperation<Path>
): MapUpdateOperation<Path>;
export function freezeMapOperation<Path extends string, T extends JsonValue>(
  operation: MapOperation<Path, T>
): MapOperation<Path, T>;
export function freezeMapOperation<Path extends string, T extends JsonValue>(
  operation: MapOperation<Path, T>
): MapOperation<Path, T> {
  if (operation.type === "map/set") {
    return Object.freeze({ type: operation.type, path: operation.path, key: operation.key, value: operation.value });
  }
  if (operation.type === "map/delete") return Object.freeze({ type: operation.type, path: operation.path, key: operation.key });
  const fields = (record: Readonly<Record<string, JsonValue>>) => Object.freeze(Object.fromEntries(Object.entries(record)));
  const owned = Object.freeze({
    type: operation.type, path: operation.path, key: operation.key, fields: fields(operation.fields),
    ...(operation.remove === undefined ? {} : { remove: Object.freeze([...operation.remove]) }),
    ...(operation.expect === undefined ? {} : { expect: fields(operation.expect) }),
    ...(operation.expectMissing === undefined ? {} : { expectMissing: Object.freeze([...operation.expectMissing]) }),
  });
  assertMapUpdateFields(owned);
  return owned;
}

/** Splits `undefined` fields out as removals, and checks that every other field is JSON. */
function splitFields(
  input: unknown, name: string, path: readonly string[]
): { readonly values: Readonly<Record<string, JsonValue>>; readonly absent: readonly string[] } {
  if (!isJsonObject(input)) throw new TypeError(`${name} must be a plain object`);
  const values: [string, JsonValue][] = [], absent: string[] = [];
  for (const field of Object.keys(input)) {
    const value = input[field];
    if (value === undefined) absent.push(field);
    else {
      validateJsonValue(value, [...path, field]);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Checked as JSON just above.
      values.push([field, value as JsonValue]);
    }
  }
  return { values: Object.fromEntries(values), absent };
}

function updateOperation(path: string, key: string, fields: unknown, expect: unknown): MapUpdateOperation {
  const changes = splitFields(fields, "Update fields", [path, key]);
  const checks = expect === undefined ? undefined : splitFields(expect, "expect", [path, key]);
  const operation: MapUpdateOperation = {
    type: "map/update", path, key, fields: changes.values,
    ...(changes.absent.length === 0 ? {} : { remove: changes.absent }),
    ...(checks === undefined || Object.keys(checks.values).length === 0 ? {} : { expect: checks.values }),
    ...(checks === undefined || checks.absent.length === 0 ? {} : { expectMissing: checks.absent }),
  };
  if (!updateChecksOrChanges(operation)) throw new TypeError("An update needs a field to change or to expect");
  return freezeMapOperation(operation);
}

/** Whether an update names any field. One that only expects is a check on the batch. */
export function updateChecksOrChanges(operation: MapUpdateOperation): boolean {
  return Object.keys(operation.fields).length > 0 || (operation.remove?.length ?? 0) > 0 ||
    Object.keys(operation.expect ?? {}).length > 0 || (operation.expectMissing?.length ?? 0) > 0;
}

export function requireKey(key: unknown, kind = "Map"): asserts key is string {
  if (typeof key !== "string") throw new TypeError(`${kind} keys must be strings: ${String(key)}`);
}

/** Internal mutable API wrapper around a persistent MapState. */
export class RuntimeMap<T extends JsonValue> implements MapCollection<T> {
  private current: MapState<T>;
  private readonly path: string;
  private readonly mutate: (operation: MapOperation<string, T>) => void;
  private readonly beforeMutation: () => void;
  private readonly transact: (callback: () => void) => void;
  private readonly observers: CollectionObservers<MapState<T>, MapChangeEvent<T>, string>;
  private readonly payload: PayloadSchema | undefined;

  constructor(
    mutate: (operation: MapOperation<string, T>) => void,
    path: string,
    initialState: MapState<T>,
    beforeMutation: () => void,
    transact: (callback: () => void) => void,
    beforeObserve: () => () => void,
    payload?: PayloadSchema
  ) {
    this.payload = payload;
    this.mutate = mutate;
    this.path = path;
    this.current = initialState;
    this.beforeMutation = beforeMutation;
    this.transact = transact;
    this.observers = new CollectionObservers(() => this.current, beforeObserve, keyTargets);
  }

  get state(): MapState<T> {
    return this.current;
  }

  get size(): number {
    return this.current.size;
  }

  get(key: string): T | undefined {
    requireKey(key);
    return this.current.get(key);
  }

  has(key: string): boolean {
    requireKey(key);
    return this.current.has(key);
  }

  set(key: string, value: T): void {
    requireKey(key);
    this.beforeMutation();
    validateJsonValue(value, [this.path, key]);
    checkPayload(this.payload, value, [this.path, key]);
    const operation = freezeMapOperation({ type: "map/set", path: this.path, key, value });
    this.current = this.current.set(operation);
    this.mutate(operation);
  }

  update(key: string, fields: MapUpdateFields<T>, options: MapUpdateOptions<T> = {}): boolean {
    requireKey(key);
    this.beforeMutation();
    const operation = updateOperation(this.path, key, fields, options.expect);
    const current = this.current.get(key);
    if (current === undefined) return false;
    if (!isJsonObject(current)) throw new TypeError(`Only an object value can be updated: ${JSON.stringify(key)}`);
    const merged = applyMapUpdate(current, operation);
    if (merged === undefined) return false;
    checkPayload(this.payload, merged, [this.path, key]);
    this.current = this.current.update(operation)!;
    this.mutate(operation);
    return true;
  }

  /** Internal, for undo: whether `update(key, fields)` would apply here and pass the payload schema. */
  accepts(key: string, fields: Readonly<Record<string, JsonValue | undefined>>): boolean {
    const merged = applyMapUpdate(this.current.get(key), updateOperation(this.path, key, fields, undefined));
    if (merged === undefined) return false;
    try {
      checkPayload(this.payload, merged, [this.path, key]);
      return true;
    } catch (error) {
      if (error instanceof PayloadValidationError) return false;
      throw error;
    }
  }

  delete(key: string): boolean {
    requireKey(key);
    this.beforeMutation();
    const present = this.current.has(key);
    const operation = freezeMapOperation({ type: "map/delete", path: this.path, key });
    this.current = this.current.delete(operation);
    this.mutate(operation);
    return present;
  }

  clear(): void {
    this.beforeMutation();
    const keys = this.current.keys();
    if (keys.length === 0) return;
    this.transact(() => { for (const key of keys) this.delete(key); });
  }

  *keys(): IterableIterator<string> {
    yield* this.current.keys();
  }

  *values(): IterableIterator<T> {
    for (const [, value] of this.current.entries()) yield value;
  }

  entries(): IterableIterator<[string, T]> {
    return this.current.entries();
  }

  group(index: MapIndex<T>, name: string): readonly string[] {
    if (!(index instanceof MapIndex)) throw new TypeError("group() needs an index from defineIndex()");
    if (typeof name !== "string") throw new TypeError(`Group names must be strings: ${String(name)}`);
    return this.current.group(index, name);
  }

  rankIn(index: MapIndex<T>, name: string, key: string, before: string | null = null): string {
    requireKey(key);
    const keys = this.group(index, name), here = keys.indexOf(key);
    const target = before === null ? -1 : keys.indexOf(before), end = target === -1 ? keys.length : target;
    // Any writer can store any string: skip what is not a rank, and keep equal ones on one side.
    const rankAt = (at: number, below: string | null): string | null => {
      const rank = index.orderOf(this.current.get(keys[at]!)!);
      if (typeof rank !== "string") throw new TypeError("rankIn() needs an index whose order is a string");
      return isRank(rank) && (below === null || rank < below) ? rank : null;
    };
    let high: string | null = null, low: string | null = null;
    for (let at = end; high === null && at < keys.length; at++) if (at !== here) high = rankAt(at, null);
    for (let at = end - 1; low === null && at >= 0; at--) if (at !== here) low = rankAt(at, high);
    const current = here === -1 ? null : rankAt(here, high);
    return current !== null && (low === null || low < current) ? current : rankBetween(low, high, key);
  }

  toObject(): Record<string, T> {
    return Object.fromEntries(this.current.entries());
  }

  observe(listener: (event: MapChangeEvent<T>) => void): () => void {
    return this.observers.observe(listener);
  }

  /** Every Map operation changes at most its own key. */
  track(operation: MapOperation): void {
    this.observers.track([operation.key]);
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

  [Symbol.iterator](): IterableIterator<[string, T]> {
    return this.entries();
  }

  restore(state: MapState<T>): void {
    this.current = state;
  }

  visibleEquals(state: MapState<T>): boolean {
    return this.current.visibleEquals(state);
  }
}
