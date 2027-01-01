import { ListState, type ListMoveOperation, type ListSetOperation, type ListSnapshotData } from "./list.ts";
import { TextState, type TextSnapshotData } from "./text.ts";
import { applyMapUpdate, MapState, type MapSnapshotData } from "./map.ts";
import { addCount, CounterMapState, type CounterMapSnapshotData } from "./counter.ts";
import type { DocumentSchema, JsonValue, SchemaShape } from "./schema.ts";
import type {
  ClientBatch,
  DocumentSnapshot,
  DocumentSnapshotData,
  Operation,
  PendingReplayConflict,
} from "./runtime.ts";
import { CollectionConflictError, PendingReplayError } from "./conflict.ts";
import { InvertedMarkError } from "./marks.ts";
import { validateJsonValue } from "./json.ts";

/** Collection states that are not plain Value payloads. */
export type StructuredState = ListState<JsonValue> | TextState | MapState<JsonValue> | CounterMapState;

export type CollectionState = JsonValue | StructuredState;

export function isStructuredState(state: CollectionState): state is StructuredState {
  return state instanceof ListState || state instanceof TextState || state instanceof MapState ||
    state instanceof CounterMapState;
}

// Only decoder-owned, frozen snapshots enter this cache; states remain persistent.
export const decodedCollectionStates = new WeakMap<object, StructuredState>();

export function wrongCollectionKind(path: string): Error {
  return new Error(`Operation type does not match document path: ${path}`);
}

export function unknownOperationType(operation: unknown): Error {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Diagnostic access only; invalid operation behavior is intentionally preserved.
  const type = (operation as { readonly type?: unknown }).type;
  return new Error(`Unknown operation type: ${String(type)}`);
}

/**
 * Applies operations in order; `onDiscarded` sees each list/set or list/move whose target was
 * already deleted. Returns false if a Map update did not apply, because its value was absent, not an
 * object or not as expected: the server rejects such a batch.
 */
export function applyOperations(
  states: Map<string, CollectionState>,
  operations: readonly Operation[],
  onDiscarded?: (operation: ListSetOperation | ListMoveOperation) => void
): boolean {
  let applied = true;
  for (const operation of operations) {
    if (!states.has(operation.path)) {
      throw new Error(`Unknown document path: ${operation.path}`);
    }
    const current = states.get(operation.path)!;

    switch (operation.type) {
      case "value/set":
        if (isStructuredState(current)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, operation.value);
        break;
      case "list/insert":
        if (!(current instanceof ListState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.insert(operation));
        break;
      case "list/delete":
        if (!(current instanceof ListState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.delete(operation));
        break;
      case "list/set":
        if (!(current instanceof ListState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.set(operation));
        // set() has thrown for unknown targets, so an absent target here is a tombstone.
        if (onDiscarded !== undefined && !current.has(operation.id)) onDiscarded(operation);
        break;
      case "list/move":
        if (!(current instanceof ListState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.move(operation));
        if (onDiscarded !== undefined && !current.has(operation.id)) onDiscarded(operation);
        break;
      case "text/insert":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.insert(operation));
        break;
      case "text/delete":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.delete(operation));
        break;
      case "text/mark":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.mark(operation));
        break;
      case "text/block":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.block(operation));
        break;
      case "text/embed":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.embed(operation));
        break;
      case "text/set":
        if (!(current instanceof TextState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.set(operation));
        break;
      case "map/set":
        if (!(current instanceof MapState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.set(operation.key, operation.value));
        break;
      case "map/delete":
        if (!(current instanceof MapState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.delete(operation.key));
        break;
      case "map/update":
        if (!(current instanceof MapState)) {
          throw wrongCollectionKind(operation.path);
        }
      {
        // An update that no longer applies changes nothing here; the server rejects its batch.
        const next = applyMapUpdate(current.get(operation.key), operation);
        if (next === undefined) applied = false;
        else states.set(operation.path, current.set(operation.key, next));
        break;
      }
      case "counter/add":
        if (typeof current !== "number") {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, addCount(current, operation.delta, operation.path));
        break;
      case "counterMap/add":
        if (!(current instanceof CounterMapState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.add(operation));
        break;
      case "counterMap/delete":
        if (!(current instanceof CounterMapState)) {
          throw wrongCollectionKind(operation.path);
        }
        states.set(operation.path, current.delete(operation));
        break;
      default:
        throw unknownOperationType(operation);
    }
  }
  return applied;
}

/** Replay whole batches only, retaining the last complete optimistic prefix. */
export function replayPending<TOperation extends Operation>(
  authoritative: ReadonlyMap<string, CollectionState>,
  pending: readonly ClientBatch<TOperation>[]
): {
  readonly states: Map<string, CollectionState>;
  readonly conflict: PendingReplayConflict<TOperation> | null;
  /** The batches left out of `states` because they do not apply to them. */
  readonly hidden: ReadonlySet<ClientBatch<TOperation>>;
} {
  const hidden = new Set<ClientBatch<TOperation>>();
  let states = new Map(authoritative);
  for (const [batchIndex, batch] of pending.entries()) {
    const next = new Map(states);
    let applies = true;
    for (const [operationIndex, operation] of batch.operations.entries()) {
      try {
        if (!applyOperations(next, [operation])) applies = false;
      } catch (error) {
        // The server's followMoves() can place this writer's earlier typing in another writer's
        // copy, where a mark it set over that typing ends before it starts. The server rewrites the
        // mark; until its commit arrives, the mark shows nothing.
        if (error instanceof InvertedMarkError) continue;
        if (!(error instanceof CollectionConflictError)) {
          throw new PendingReplayError(batchIndex, operationIndex, error);
        }
        // The server runs an action again on its own state, so what was sent need not fit.
        if (batch.action !== undefined) { applies = false; break; }
        return {
          states,
          conflict: Object.freeze({ batch, operationIndex, message: error.message }),
          hidden,
        };
      }
    }
    // A batch with an update that no longer applies will be rejected, or its action run again on
    // the server's state: until then, none of it shows.
    if (applies) states = next;
    else hidden.add(batch);
  }
  return { states, conflict: null, hidden };
}

function validateSnapshot<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  snapshot: DocumentSnapshot<S>
): Readonly<Record<string, unknown>> {
  if (typeof snapshot !== "object" || snapshot === null) {
    throw new Error("Snapshot must be an object");
  }
  if (!Number.isSafeInteger(snapshot.serverSeq) || snapshot.serverSeq < 0) {
    throw new Error(
      `Snapshot server sequence must be a non-negative safe integer: ${snapshot.serverSeq}`
    );
  }
  if (
    typeof snapshot.data !== "object" ||
    snapshot.data === null ||
    Array.isArray(snapshot.data)
  ) {
    throw new Error("Snapshot data must be an object");
  }

  const schemaPaths = Object.keys(schema.definition);
  const snapshotData = snapshot.data as Readonly<Record<string, unknown>>;
  for (const path of schemaPaths) {
    if (!Object.hasOwn(snapshotData, path)) {
      throw new Error(`Missing snapshot path: ${path}`);
    }
  }

  const schemaPathSet = new Set(schemaPaths);
  for (const path of Object.keys(snapshotData)) {
    if (!schemaPathSet.has(path)) {
      throw new Error(`Unknown snapshot path: ${path}`);
    }
  }
  return snapshotData;
}

export function initialStates<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  snapshot: DocumentSnapshot<S> | undefined
): Map<string, CollectionState> {
  const snapshotData =
    snapshot === undefined ? undefined : validateSnapshot(schema, snapshot);
  const states = new Map<string, CollectionState>();

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The fixed schema’s own keys are the document paths.
  for (const path of Object.keys(schema.definition) as Array<
    Extract<keyof S, string>
  >) {
    const descriptor = schema.definition[path];
    const payload = snapshotData?.[path];
    const decoded = typeof payload === "object" && payload !== null
      ? decodedCollectionStates.get(payload) : undefined;
    if (descriptor.kind === "value") {
      const value =
        snapshotData === undefined
          ? descriptor.initialValue
          : payload;
      if (snapshotData === undefined) validateJsonValue(value, [path]);
      if (value === undefined) {
        throw new Error(`Missing document path: ${path}`);
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Typed snapshot boundary supplies the matching payload; collection loaders retain their runtime checks.
      states.set(path, value as JsonValue);
    } else if (descriptor.kind === "list") {
      states.set(
        path,
        snapshotData === undefined
          ? ListState.empty()
          : decoded instanceof ListState
            ? decoded
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Typed snapshot boundary supplies the matching payload; collection loaders retain their runtime checks.
            : ListState.load(payload as ListSnapshotData)
      );
    } else if (descriptor.kind === "counter") {
      const count = snapshotData === undefined ? descriptor.initialValue : payload;
      if (typeof count !== "number" || !Number.isSafeInteger(count)) {
        throw new Error(`Counter snapshot must be a safe integer: ${path}`);
      }
      states.set(path, count);
    } else if (descriptor.kind === "counterMap") {
      states.set(
        path,
        snapshotData === undefined
          ? CounterMapState.empty()
          : decoded instanceof CounterMapState
            ? decoded
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Typed snapshot boundary supplies the matching payload; the loader checks every count.
            : CounterMapState.load(payload as CounterMapSnapshotData)
      );
    } else if (descriptor.kind === "map") {
      states.set(
        path,
        snapshotData === undefined
          ? MapState.empty()
          : decoded instanceof MapState
            ? decoded
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Typed snapshot boundary supplies the matching payload; collection loaders retain their runtime checks.
            : MapState.load(payload as MapSnapshotData)
      );
    } else {
      states.set(
        path,
        snapshotData === undefined
          ? TextState.empty()
          : decoded instanceof TextState
            ? decoded
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Typed snapshot boundary supplies the matching payload; collection loaders retain their runtime checks.
            : TextState.load(payload as TextSnapshotData)
      );
    }
  }
  return states;
}

/** Saves authoritative state, never pending optimistic values. */
export function saveSnapshot<S extends SchemaShape>(
  states: ReadonlyMap<string, CollectionState>,
  serverSeq: number,
  cleanedSeq = 0
): DocumentSnapshot<S> {
  const data = Object.freeze(
    Object.fromEntries(
      [...states].map(([path, state]) => [
        path,
        isStructuredState(state) ? state.save() : state,
      ])
    )
  ) as DocumentSnapshotData<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Each state was created for the corresponding schema descriptor before serialization.
  return Object.freeze({ serverSeq, data, ...(cleanedSeq === 0 ? {} : { cleanedSeq }) });
}
