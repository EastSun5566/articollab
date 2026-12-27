import { equalsId, type ElementId } from "articulated";
import { concurrentChanges, type ConcurrentChanges, type MapValueBefore, type RetainedCommit } from "./concurrent.ts";

import {
  freezeListOperation,
  ListState,
  RuntimeList,
  type List,
  type ListDeleteOperation,
  type ListInsertOperation,
  type ListMoveOperation,
  type ListSetOperation,
  type ListOperation,
} from "./list.ts";
import {
  freezeTextOperation,
  RuntimeText,
  TextState,
  type Text,
  type TextCopy,
  type TextDeleteOperation,
  type TextInsertOperation,
  type TextBlockOperation,
  type TextEmbedOperation,
  type TextSetOperation,
  type TextMarkOperation,
  type TextOperation,
} from "./text.ts";
import {
  freezeMapOperation,
  MapState,
  RuntimeMap,
  type MapCollection,
  type MapDeleteOperation,
  type MapOperation,
  type MapSetOperation,
  type MapUpdateOperation,
} from "./map.ts";
import {
  freezeCounterMapOperation,
  freezeCounterOperation,
  CounterMapState,
  RuntimeCounter,
  RuntimeCounterMap,
  type Counter,
  type CounterAddOperation,
  type CounterMap,
  type CounterMapAddOperation,
  type CounterMapDeleteOperation,
  type CounterMapOperation,
} from "./counter.ts";
import type {
  CounterMapSchema,
  CounterSchema,
  DocumentSchema,
  BlockShape,
  EmbedShape,
  MarkShape,
  JsonValue,
  ListSchema,
  MapSchema,
  SchemaShape,
  SnapshotType,
  TextSchema,
  ValueSchema,
} from "./schema.ts";
import { checkUser, SchemaVersionError } from "./schema.ts";
import { decodeClientCheckpoint, decodeServerCheckpoint, decodeServerLogEntry, formatField, pendingFormatField } from "./wire.ts";
import { clientNumber } from "./client-id.ts";
import { assertClientBatchNamespace } from "./namespace.ts";
import {
  applyOperations,
  initialStates,
  isStructuredState,
  replayPending,
  saveSnapshot,
  unknownOperationType,
  wrongCollectionKind,
  type CollectionState,
} from "./state.ts";
import { canonicalJson, copyJsonValue, jsonEquals, jsonPointer, validateJsonValue } from "./json.ts";
import { checkPayload, PayloadValidationError, type PayloadOf, type PayloadSchema } from "./payload.ts";
import { reuseSentIds } from "./action-ids.ts";
import { actionArgs, actionEntries, ActionRefusal, runAction, type Action, type BatchAction } from "./actions.ts";
import { CollectionConflictError } from "./conflict.ts";
import { InvertedMarkError } from "./marks.ts";
import { integerOption, requireNumber } from "./options.ts";

export interface ValueSetOperation<
  Path extends string = string,
  T extends JsonValue = JsonValue,
> {
  readonly type: "value/set";
  readonly path: Path;
  readonly value: T;
}

export type Operation =
  | ValueSetOperation
  | ListInsertOperation
  | ListDeleteOperation
  | ListSetOperation
  | ListMoveOperation
  | TextInsertOperation
  | TextDeleteOperation
  | TextMarkOperation
  | TextBlockOperation
  | TextEmbedOperation
  | TextSetOperation
  | MapSetOperation
  | MapDeleteOperation
  | MapUpdateOperation
  | CounterAddOperation
  | CounterMapAddOperation
  | CounterMapDeleteOperation;

type OperationFor<D, Path extends string> =
  D extends ValueSchema<infer T extends JsonValue>
    ? ValueSetOperation<Path, T>
    : D extends ListSchema<infer T extends JsonValue>
      ? ListOperation<Path, T>
      : D extends TextSchema<infer M, infer B, infer E>
        ? TextOperation<Path, M, B, E>
        : D extends MapSchema<infer T extends JsonValue>
          ? MapOperation<Path, T>
          : D extends CounterSchema
            ? CounterAddOperation<Path>
            : D extends CounterMapSchema
              ? CounterMapOperation<Path>
              : never;

export type DocumentOperation<S extends SchemaShape> = {
  [K in Extract<keyof S, string>]: OperationFor<S[K], K>;
}[Extract<keyof S, string>];

export interface ClientBatchRef {
  readonly clientId: string;
  readonly seq: number;
}

export interface ClientBatch<TOperation extends Operation = Operation>
  extends ClientBatchRef {
  readonly operations: readonly TOperation[];
  /** The action that made it, for the server to run again: `doc.act()` sets it. */
  readonly action?: BatchAction;
  /** The schema version it was made under, when the schema has one. */
  readonly version?: number;
  /**
   * The last server commit its writer had applied when it made the batch. Commits after it were
   * made concurrently, without the writer seeing them. Absent from batches of writers before 0.16.
   */
  readonly baseSeq?: number;
}

/** The first batch that cannot currently be replayed on authoritative state. */
export interface PendingReplayConflict<TOperation extends Operation = Operation> {
  readonly batch: ClientBatch<TOperation>;
  readonly operationIndex: number;
  readonly message: string;
}

/** Why the server changed or refused a batch, for the app to act on or show. */
export interface CommitReason {
  /**
   * The name of the check that refused the batch, or what the resolver passed to `explain()` or the
   * action to `refuse()`. `"action_failed"` when an action threw on the server.
   */
  readonly code: string;
  readonly detail?: JsonValue;
}

export interface ServerCommit<TOperation extends Operation = Operation> {
  readonly serverSeq: number;
  readonly source: ClientBatchRef;
  readonly operations: readonly TOperation[];
  /** Only on a commit that differs from its batch, when a check, the resolver or an action gave a reason. */
  readonly reason?: CommitReason;
}

/** Transport-local routing information; only the commit goes on the wire. */
export interface ServerReceipt<TOperation extends Operation = Operation> {
  readonly commit: ServerCommit<TOperation>;
  readonly replayed: boolean;
}

export interface ServerReplayEntry<TOperation extends Operation = Operation> {
  readonly batch: ClientBatch<TOperation>;
  readonly commit: ServerCommit<TOperation>;
}

/** An open writer session and the last batch the server processed from it. */
export interface ServerClientSession {
  readonly clientId: string;
  /** Last processed batch sequence; 0 before the first batch. */
  readonly lastSeq: number;
  /** Server sequence of that batch's commit; null before the first batch. */
  readonly lastServerSeq: number | null;
}

export interface LocalChangeEvent<TOperation extends Operation = Operation> {
  readonly origin: "local";
  readonly batch: ClientBatch<TOperation>;
}

export interface ServerChangeEvent<TOperation extends Operation = Operation> {
  readonly origin: "server";
  readonly commit: ServerCommit<TOperation>;
}

/** List sets and moves in an own acknowledged commit that had no effect because their target was already deleted. */
export interface DiscardEvent<TOperation extends Operation = Operation> {
  readonly commit: ServerCommit<TOperation>;
  readonly operations: readonly Extract<TOperation, { readonly type: "list/set" | "list/move" }>[];
}

/** What the server did with one of this writer's batches, once its acknowledgement was received. */
export interface KnownBatchOutcome<TOperation extends Operation = Operation> {
  /** "rejected": the commit has no operations; "transformed": it is not JSON-equal to the batch. */
  readonly status: "accepted" | "transformed" | "rejected";
  readonly batch: ClientBatch<TOperation>;
  readonly commit: ServerCommit<TOperation>;
  /** Sent operations the commit lacks, in batch order, compared as JSON. */
  readonly dropped: readonly TOperation[];
  /** Committed operations that were not sent, in commit order, compared as JSON. */
  readonly added: readonly TOperation[];
  /** Committed List sets and moves whose element was already deleted, as `discard` reports them. */
  readonly discarded: readonly Extract<TOperation, { readonly type: "list/set" | "list/move" }>[];
  /** The commit's reason, when a check, the resolver or an action gave one. */
  readonly reason?: CommitReason;
}

/**
 * A batch the server processed before a `rebase()`: the snapshot holds its effect, but its commit
 * is gone, so whether it was accepted, transformed or rejected cannot be told.
 */
export interface UnknownBatchOutcome<TOperation extends Operation = Operation> {
  readonly status: "unknown";
  readonly batch: ClientBatch<TOperation>;
  readonly commit: undefined;
  readonly dropped: readonly [];
  readonly added: readonly [];
  readonly discarded: readonly [];
  readonly reason?: undefined;
}

/** What `server.act()` did: a commit, a refusal with its reason, or neither when the action changed nothing. */
export type ServerActionResult<TOperation extends Operation = Operation> =
  | { readonly commit: ServerCommit<TOperation> | undefined; readonly reason: undefined }
  | { readonly commit: undefined; readonly reason: CommitReason };

/** What the server did with one of this writer's batches, or `"unknown"` after a rebase. */
export type BatchOutcome<TOperation extends Operation = Operation> =
  KnownBatchOutcome<TOperation> | UnknownBatchOutcome<TOperation>;

/** The result of `doc.track()`: the callback's value, the batch it recorded, and its outcome. */
export interface TrackedChange<T, TOperation extends Operation = Operation> {
  readonly value: T;
  /** Undefined when the callback recorded no operation. */
  readonly batch: ClientBatch<TOperation> | undefined;
  /**
   * Resolves once the batch's acknowledgement is received, or as unknown when a rebase drops it; to
   * undefined when there is no batch. Never rejects.
   */
  readonly settled: Promise<BatchOutcome<TOperation> | undefined>;
}

/** An action that refused on the page: its edits were undone and nothing was sent. */
export interface RefusedActionOutcome {
  readonly status: "rejected";
  readonly batch: undefined;
  readonly commit: undefined;
  readonly dropped: readonly [];
  readonly added: readonly [];
  readonly discarded: readonly [];
  readonly reason: CommitReason;
}

/** The result of `doc.act()`: the batch the action recorded, and its outcome. */
export interface ActionChange<TOperation extends Operation = Operation> {
  /** Undefined when the action refused or changed nothing. */
  readonly batch: ClientBatch<TOperation> | undefined;
  /**
   * Resolves like `track()`'s, once the server has run the action: to `"accepted"` when its run made
   * the same change. At once when the action refused on the page, and to undefined when it changed
   * nothing. Never rejects.
   */
  readonly settled: Promise<BatchOutcome<TOperation> | RefusedActionOutcome | undefined>;
}

interface Waiter<TOperation extends Operation> {
  readonly promise: Promise<BatchOutcome<TOperation>>;
  readonly resolve: (outcome: BatchOutcome<TOperation>) => void;
  batch?: ClientBatch<TOperation>;
}

/**
 * An own acknowledged batch whose commit differs from what this writer sent: the server transformed
 * or rejected it. `dropped` lists sent operations the commit lacks, in batch order, and `added` the
 * commit's operations that were not sent, in commit order; both compare operations as JSON.
 */
export interface TransformEvent<TOperation extends Operation = Operation> {
  readonly batch: ClientBatch<TOperation>;
  readonly commit: ServerCommit<TOperation>;
  readonly dropped: readonly TOperation[];
  readonly added: readonly TOperation[];
  /** The commit's reason, when a check, the resolver or an action gave one. */
  readonly reason?: CommitReason;
}

/** The document was rebased onto a newer snapshot with `rebase()`; there is no commit to show. */
export interface RebaseChangeEvent {
  readonly origin: "rebase";
  /** The snapshot's server sequence: the document's new watermark. */
  readonly serverSeq: number;
}

export type ChangeEvent<TOperation extends Operation = Operation> =
  | LocalChangeEvent<TOperation>
  | ServerChangeEvent<TOperation>
  | RebaseChangeEvent;

export type DocumentSnapshotData<S extends SchemaShape> = Readonly<{
  [K in keyof S]: SnapshotType<S[K]>;
}>;

export interface DocumentSnapshot<
  S extends SchemaShape = SchemaShape,
> {
  readonly serverSeq: number;
  readonly data: DocumentSnapshotData<S>;
}

export interface ServerCheckpoint<
  S extends SchemaShape = SchemaShape,
> {
  /** The saved-data format, when a commit's reason needs a newer reader than 0.18. */
  readonly format?: number;
  readonly snapshot: DocumentSnapshot<S>;
  readonly lastClientNumber: number;
  readonly clients: readonly {
    readonly clientId: string;
    readonly replay: ServerReplayEntry<DocumentOperation<S>> | null;
  }[];
  readonly history: readonly ServerCommit<DocumentOperation<S>>[];
  /**
   * `[serverSeq, baseSeq]` for the history commits whose batch's `baseSeq` is known, in order. Pairs
   * for commits not in `history` are ignored. Absent when none is known, and before 0.16.
   */
  readonly historyBaseSeqs?: readonly (readonly [serverSeq: number, baseSeq: number])[];
  /**
   * `[serverSeq, copies]` for the history commits whose insertions copy other elements, in order:
   * what `text.moveBlocks()` marked. Pairs for commits not in `history` are ignored. Absent when
   * there are none, and before 0.17.
   */
  readonly historyCopies?: readonly (readonly [serverSeq: number, copies: readonly TextCopy[]])[];
  /**
   * `[serverSeq, values]` for the history commits that set, updated or deleted Map keys, in order:
   * the value each key had before the commit, without `value` when it was absent, and the
   * batch's own operations on the key as `sent` where the commit differs from them, for
   * `concurrent.mergeMapSets()`. Pairs for commits not in `history` are ignored. Absent when there
   * are none, and before 0.17. A history commit that changes a Map key without a pair, as from
   * before 0.17, has unknown values: so do the commits before it.
   */
  readonly historyMapBefore?: readonly (readonly [serverSeq: number, values: readonly MapValueBefore[]])[];
}

/**
 * One change to a server, for a store that records them instead of saving whole checkpoints: a
 * writer session opened or closed, a new batch processed with its commit, or a server write.
 * `copies`, when present, are what the commit's insertions copy, kept out of the commit.
 */
export type ServerLogEntry<S extends SchemaShape = SchemaShape> =
  | { readonly type: "open"; readonly clientId: string }
  | { readonly type: "close"; readonly clientId: string }
  | {
    readonly type: "write";
    readonly clientId: string;
    readonly commit: ServerCommit<DocumentOperation<S>> | null;
    readonly copies?: readonly TextCopy[];
  }
  | {
    readonly type: "batch";
    readonly batch: ClientBatch<DocumentOperation<S>>;
    readonly commit: ServerCommit<DocumentOperation<S>>;
    readonly copies?: readonly TextCopy[];
    /** The saved-data format, when the commit's reason needs a newer reader than 0.18. */
    readonly format?: number;
  };

export interface ClientCheckpoint<S extends SchemaShape = SchemaShape> {
  /** The saved-data format, when a pending batch names an action, which needs a newer reader than 0.20. */
  readonly format?: number;
  readonly clientId: string;
  readonly snapshot: DocumentSnapshot<S>;
  /** Last emitted local batch sequence, including still-pending batches. */
  readonly lastLocalSeq: number;
  readonly pendingBatches: readonly ClientBatch<DocumentOperation<S>>[];
  /** Last allocated bunch per List/Text path, including rolled-back allocations. */
  readonly lastBunchSeqs: Readonly<{
    [K in keyof S as S[K] extends ListSchema | TextSchema ? K : never]: number;
  }>;
}

export interface CreateClientOptions<S extends SchemaShape, U = unknown> {
  readonly clientId: string;
  readonly onBatch: (batch: ClientBatch<DocumentOperation<S>>) => void;
  readonly snapshot?: DocumentSnapshot<S>;
  readonly checkpoint?: ClientCheckpoint<S>;
  /**
   * Who writes, for the page's own run of an action: `act()` needs it when the document declares a
   * `user`. It is never sent. The server uses the user it authenticated.
   */
  readonly user?: U;
}

export interface ServerResolveContext<S extends SchemaShape, U = unknown> {
  /** Who sent the batch, as given to `receive()` and checked by the document's `user` schema. Undefined when it declares none. */
  readonly user: U;
  readonly batch: ClientBatch<DocumentOperation<S>>;
  readonly snapshot: DocumentSnapshot<S>;
  /**
   * The document before the batch, read like a client's `doc.state`, without copying it. Its
   * collections throw if edited.
   */
  readonly state: DocumentState<S>;
  /**
   * What other writers changed after the last commit the batch's writer had seen, or null when that
   * is unknown: the batch has no `baseSeq`, from a writer before 0.16, or the server no longer keeps
   * commits that old (`maxHistory`).
   */
  readonly concurrent: ConcurrentChanges<S> | null;
  /**
   * Gives the reason the writer receives if the returned operations differ from the batch; the last
   * call counts. Every writer can read it.
   */
  readonly explain: (code: string, detail?: JsonValue) => void;
}

export type ServerResolver<S extends SchemaShape, U = unknown> = (
  context: ServerResolveContext<S, U>
) => readonly DocumentOperation<S>[];

/** The paths of a document's Maps and `counterMap()`s. */
type KeyedPath<S extends SchemaShape> = { [K in keyof S]: S[K] extends MapSchema | CounterMapSchema ? K : never }[keyof S] & string;

export interface ServerCheckContext<S extends SchemaShape, U = unknown> {
  /** Who sent the batch, as given to `receive()` and checked by the document's `user` schema. Undefined when it declares none. */
  readonly user: U;
  /** The batch as its writer sent it, before `resolve`. */
  readonly batch: ClientBatch<DocumentOperation<S>>;
  /** The document before the batch. Its collections throw if edited. */
  readonly before: DocumentState<S>;
  /** The document as the batch would leave it, after `resolve`. Its collections throw if edited. */
  readonly after: DocumentState<S>;
  /**
   * The keys of a Map or `counterMap()` whose values differ between `before` and `after`: added,
   * removed or changed. A rule about each value needs to look only at these.
   */
  readonly changedKeys: (path: KeyedPath<S>) => ReadonlySet<string>;
  /**
   * Refuses the whole batch and ends the check. The writer receives the check's name and `detail` as
   * the reason; every writer can read it.
   */
  readonly reject: (detail?: JsonValue) => never;
}

/** A rule on the state a batch leaves. */
export interface ServerCheck<S extends SchemaShape, U = unknown> {
  /** The collections the rule reads: it runs only for batches whose resolved operations touch one. */
  readonly paths: readonly (keyof S & string)[];
  /** Calls `reject()` to refuse the batch; returns nothing to let it through. Synchronous. */
  test(context: ServerCheckContext<S, U>): undefined;
}

export interface CreateServerOptions<S extends SchemaShape, U = unknown> {
  /**
   * The actions writers may name, from `defineActions()`. The server runs one again on its own state,
   * and that run replaces the operations the writer sent. A batch whose action is not here, or whose
   * arguments the action's schema refuses, counts as a plain edit: its operations go to `resolve`.
   */
  readonly actions?: Readonly<Record<string, Action<S, PayloadSchema, U>>>;
  /**
   * Called when an action threw on the server without calling `refuse()`. Its batch is refused with
   * the code `"action_failed"`: the state is not one the action expects, so a retry cannot help.
   */
  readonly onActionError?: (error: unknown, batch: ClientBatch<DocumentOperation<S>>) => void;
  /** Sees every client batch, except those of actions the server runs. */
  readonly resolve?: ServerResolver<S, U>;
  /** Rules on the state each client batch leaves, by name, run in order after `resolve`. */
  readonly checks?: Readonly<Record<string, ServerCheck<S, U>>>;
  readonly checkpoint?: ServerCheckpoint<S>;
  /**
   * Changes recorded after `checkpoint`, or after a new server without one, in the order the
   * server made them. They are applied without the resolver, like the checkpoint itself.
   */
  readonly log?: readonly ServerLogEntry<S>[];
  readonly maxHistory?: number;
  /** Maximum open writer sessions, including those without a batch. */
  readonly maxClients?: number;
  /** Skip incoming insertion namespace checks; application code owns the policy. */
  readonly allowCustomClientNamespaces?: boolean;
}

/** An optimistic collaborative value. Values are treated as immutable. */
export interface Value<T extends JsonValue> {
  get value(): T;
  set value(nextValue: T);
  set(nextValue: T): void;
}

class RuntimeValue<T extends JsonValue> implements Value<T> {
  private current: T;
  private readonly path: string;
  private readonly mutate: (operation: ValueSetOperation<string, T>) => void;
  private readonly beforeMutation: () => void;
  private readonly payload: PayloadSchema | undefined;

  constructor(
    mutate: (operation: ValueSetOperation<string, T>) => void,
    path: string,
    initialValue: T,
    beforeMutation: () => void,
    payload: PayloadSchema | undefined
  ) {
    this.mutate = mutate;
    this.path = path;
    this.current = initialValue;
    this.beforeMutation = beforeMutation;
    this.payload = payload;
  }

  get state(): T {
    return this.current;
  }

  get value(): T {
    return this.current;
  }

  set value(nextValue: T) {
    this.set(nextValue);
  }

  set(nextValue: T): void {
    this.beforeMutation();
    validateJsonValue(nextValue, [this.path]);
    checkPayload(this.payload, nextValue, [this.path]);
    this.current = nextValue;
    this.mutate(
      Object.freeze({
        type: "value/set",
        path: this.path,
        value: nextValue,
      })
    );
  }

  restore(value: T): void {
    this.current = value;
  }

  visibleEquals(value: T): boolean {
    return Object.is(this.current, value);
  }
}

type RuntimeCollection =
  | RuntimeValue<JsonValue>
  | RuntimeList<JsonValue>
  | RuntimeText
  | RuntimeMap<JsonValue>
  | RuntimeCounter
  | RuntimeCounterMap;

function restoreServerCheckpoint<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  checkpoint: ServerCheckpoint<S>
): {
  readonly states: Map<string, CollectionState>;
  readonly clients: Map<string, ServerReplayEntry<DocumentOperation<S>> | null>;
  readonly lastClientNumber: number;
  readonly history: readonly ServerCommit<DocumentOperation<S>>[];
  readonly baseSeqs: Map<number, number>;
  readonly copies: Map<number, readonly TextCopy[]>;
  readonly mapBefore: Map<number, readonly MapValueBefore[]>;
  /** The first commit whose Map values before it are known. */
  readonly mapBeforeFrom: number;
  readonly nextServerSeq: number;
} {
  // Use the same structural and cross-entry validation at both restore boundaries.
  const owned = decodeServerCheckpoint(schema, checkpoint);
  // Only the history's own commits: a pair for a later sequence would outlive a new commit there.
  const kept = new Set(owned.history.map((commit) => commit.serverSeq));
  const baseSeqs = new Map((owned.historyBaseSeqs ?? []).filter(([serverSeq]) => kept.has(serverSeq)));
  const copies = new Map((owned.historyCopies ?? []).filter(([serverSeq]) => kept.has(serverSeq)));
  const mapBefore = new Map((owned.historyMapBefore ?? []).filter(([serverSeq]) => kept.has(serverSeq)));
  return {
    states: initialStates(schema, owned.snapshot),
    clients: new Map(owned.clients.map((entry) => [entry.clientId, entry.replay])),
    lastClientNumber: owned.lastClientNumber,
    history: owned.history,
    baseSeqs,
    copies,
    mapBefore,
    mapBeforeFrom: knownMapBeforeFrom(owned.history, mapBefore, initialStates(schema, undefined)),
    nextServerSeq: owned.snapshot.serverSeq + 1,
  };
}

/** Collections with `observe()`. */
function isObservable(
  runtime: RuntimeCollection | undefined
): runtime is RuntimeList<JsonValue> | RuntimeText | RuntimeMap<JsonValue> | RuntimeCounterMap {
  return runtime instanceof RuntimeText || runtime instanceof RuntimeList || runtime instanceof RuntimeMap ||
    runtime instanceof RuntimeCounterMap;
}

function runtimeState(runtime: RuntimeCollection): CollectionState {
  return runtime.state;
}

function sameAnchor(left: Readonly<ElementId> | null, right: Readonly<ElementId> | null): boolean {
  return left === right || (left !== null && right !== null && equalsId(left, right));
}

/** An operation as JSON, without the copies it names: the server keeps those out of commits. */
function operationKey(operation: Operation): string {
  if ((operation.type !== "text/insert" && operation.type !== "text/embed") || operation.copyOf === undefined) return canonicalJson(operation);
  const { copyOf: _copies, ...rest } = operation;
  return canonicalJson(rest);
}

const reasonField = (reason: CommitReason | undefined): { readonly reason?: CommitReason } =>
  reason === undefined ? {} : { reason };

/** An owned, frozen reason; throws unless `detail` is JSON. */
function commitReason(code: string, detail: JsonValue | undefined): CommitReason {
  if (detail === undefined) return Object.freeze({ code });
  return Object.freeze({ code, detail: copyJsonValue(detail, [], (path, message) => {
    throw new TypeError(`The detail of reason ${code} must be JSON: ${message} at ${jsonPointer(path)}`);
  }) });
}

/** Whether the writer of `batch` sees `commit` as transformed or rejected. */
function changesBatch(batch: ClientBatch, commit: Pick<ServerCommit, "operations">): boolean {
  return batch.operations.length !== commit.operations.length ||
    batch.operations.some((operation, index) => operationKey(operation) !== operationKey(commit.operations[index]!));
}

/** For a changed batch, matches sent and committed operations as a JSON multiset in each side's order. */
function transformEvent<TOperation extends Operation>(
  batch: ClientBatch<TOperation>, commit: ServerCommit<TOperation>
): TransformEvent<TOperation> | undefined {
  const sentKeys = batch.operations.map(operationKey);
  const commitKeys = commit.operations.map(operationKey);
  if (sentKeys.length === commitKeys.length && sentKeys.every((key, index) => key === commitKeys[index])) return undefined;
  const unmatched = new Map<string, number>();
  for (const key of commitKeys) unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  const sent = new Map<string, number>();
  const dropped = batch.operations.filter((_operation, index) => {
    const key = sentKeys[index]!;
    const count = unmatched.get(key) ?? 0;
    if (count === 0) return true;
    unmatched.set(key, count - 1);
    sent.set(key, (sent.get(key) ?? 0) + 1);
    return false;
  });
  const added = commit.operations.filter((_operation, index) => {
    const key = commitKeys[index]!;
    const count = sent.get(key) ?? 0;
    if (count === 0) return true;
    sent.set(key, count - 1);
    return false;
  });
  return Object.freeze({ batch, commit, dropped: Object.freeze(dropped), added: Object.freeze(added), ...reasonField(commit.reason) });
}

/**
 * Whether two batches do the same, with payloads compared by `sameValue`. JSON equality would lose
 * payload identity and signed-zero changes, so what depends on neither passes `jsonEquals`.
 */
function sameOperations(
  left: readonly Operation[], right: readonly Operation[], sameValue: (left: unknown, right: unknown) => boolean = Object.is
): boolean {
  if (left.length !== right.length) return false;
  return left.every((operation, index) => {
    const other = right[index]!;
    if (operation.path !== other.path) return false;
    switch (operation.type) {
      case "value/set":
        return other.type === "value/set" && sameValue(operation.value, other.value);
      case "list/insert":
        return other.type === "list/insert" && sameAnchor(operation.before, other.before) &&
          equalsId(operation.id, other.id) && sameValue(operation.value, other.value);
      case "list/delete":
        return other.type === "list/delete" && equalsId(operation.id, other.id);
      case "list/set":
        return other.type === "list/set" && equalsId(operation.id, other.id) &&
          sameValue(operation.value, other.value);
      case "list/move":
        return other.type === "list/move" && equalsId(operation.id, other.id) &&
          sameAnchor(operation.before, other.before) && equalsId(operation.position, other.position);
      case "text/insert":
        return other.type === "text/insert" && sameAnchor(operation.before, other.before) &&
          equalsId(operation.id, other.id) && operation.value === other.value;
      case "text/delete":
        return other.type === "text/delete" && operation.ranges.length === other.ranges.length &&
          operation.ranges.every((range, rangeIndex) => {
            const otherRange = other.ranges[rangeIndex]!;
            return range.count === otherRange.count && equalsId(range.start, otherRange.start);
          });
      case "text/mark":
        // A changed mark value changes what is visible, so it never counts as a payload change.
        return other.type === "text/mark" && operation.key === other.key && jsonEquals(operation.value, other.value) &&
          sameAnchor(operation.start.anchor, other.start.anchor) && operation.start.bind === other.start.bind &&
          sameAnchor(operation.end.anchor, other.end.anchor) && operation.end.bind === other.end.bind;
      case "text/block":
        return other.type === "text/block" && operation.key === other.key && jsonEquals(operation.value, other.value) &&
          sameAnchor(operation.id, other.id);
      case "text/embed":
        // An embed's value is visible, like a mark's.
        return other.type === "text/embed" && sameAnchor(operation.before, other.before) && equalsId(operation.id, other.id) &&
          operation.key === other.key && jsonEquals(operation.value, other.value);
      case "text/set":
        return other.type === "text/set" && equalsId(operation.id, other.id) && operation.key === other.key &&
          jsonEquals(operation.value, other.value);
      case "map/set":
        return other.type === "map/set" && operation.key === other.key &&
          sameValue(operation.value, other.value);
      case "map/delete":
        return other.type === "map/delete" && operation.key === other.key;
      case "map/update":
        // The server applies an update to its own value, so the fields, not the result, must match.
        return other.type === "map/update" && operation.key === other.key && jsonEquals(operation, other);
      case "counter/add":
        return other.type === "counter/add" && sameValue(operation.delta, other.delta);
      case "counterMap/add":
        return other.type === "counterMap/add" && operation.key === other.key &&
          sameValue(operation.delta, other.delta);
      case "counterMap/delete":
        return other.type === "counterMap/delete" && operation.key === other.key;
      default:
        return false;
    }
  });
}

function runtimeVisibleEquals(
  runtime: RuntimeCollection,
  state: CollectionState,
  path: string,
  skipComparison: boolean,
  ownTextUnchanged: boolean,
  listComparisonIds?: readonly Readonly<ElementId>[],
  textComparisonOperations?: readonly TextOperation[],
  mapComparisonKeys?: readonly string[]
): boolean {
  if (runtime instanceof RuntimeList) {
    if (!(state instanceof ListState)) throw wrongCollectionKind(path);
    return skipComparison || (listComparisonIds === undefined ? runtime.visibleEquals(state) :
      listComparisonIds.every((id) => runtime.state.visibleValueEquals(state, id)));
  }
  if (runtime instanceof RuntimeText) {
    if (!(state instanceof TextState)) throw wrongCollectionKind(path);
    return skipComparison || ownTextUnchanged || (textComparisonOperations === undefined ? runtime.visibleEquals(state) :
      runtime.state.visibleEqualsAt(state, textComparisonOperations));
  }
  if (runtime instanceof RuntimeMap) {
    if (!(state instanceof MapState)) throw wrongCollectionKind(path);
    return skipComparison || (mapComparisonKeys === undefined ? runtime.visibleEquals(state) :
      mapComparisonKeys.every((key) => runtime.state.visibleKeyEquals(state, key)));
  }
  if (runtime instanceof RuntimeCounterMap) {
    if (!(state instanceof CounterMapState)) throw wrongCollectionKind(path);
    return skipComparison || (mapComparisonKeys === undefined ? runtime.visibleEquals(state) :
      mapComparisonKeys.every((key) => runtime.state.visibleKeyEquals(state, key)));
  }
  if (runtime instanceof RuntimeCounter) {
    if (typeof state !== "number") throw wrongCollectionKind(path);
    return skipComparison || runtime.visibleEquals(state);
  }
  if (isStructuredState(state)) {
    throw wrongCollectionKind(path);
  }
  return skipComparison || runtime.visibleEquals(state);
}

function restoreRuntime(
  runtime: RuntimeCollection,
  state: CollectionState,
  path: string,
  singleMoveId?: Readonly<ElementId>
): void {
  if (runtime instanceof RuntimeList) {
    if (!(state instanceof ListState)) throw wrongCollectionKind(path);
    runtime.restore(state, singleMoveId);
  } else if (runtime instanceof RuntimeText) {
    if (!(state instanceof TextState)) throw wrongCollectionKind(path);
    runtime.restore(state);
  } else if (runtime instanceof RuntimeMap) {
    if (!(state instanceof MapState)) throw wrongCollectionKind(path);
    runtime.restore(state);
  } else if (runtime instanceof RuntimeCounterMap) {
    if (!(state instanceof CounterMapState)) throw wrongCollectionKind(path);
    runtime.restore(state);
  } else if (runtime instanceof RuntimeCounter) {
    if (typeof state !== "number") throw wrongCollectionKind(path);
    runtime.restore(state);
  } else {
    if (isStructuredState(state)) {
      throw wrongCollectionKind(path);
    }
    runtime.restore(state);
  }
}

function freezeOperation(operation: Operation): Operation {
  switch (operation.type) {
    case "value/set":
      return Object.freeze({ ...operation });
    case "list/insert":
    case "list/delete":
    case "list/set":
    case "list/move":
      return freezeListOperation(operation);
    case "text/insert":
    case "text/delete":
    case "text/mark":
    case "text/block":
    case "text/embed":
    case "text/set":
      return freezeTextOperation(operation);
    case "map/set":
    case "map/delete":
    case "map/update":
      return freezeMapOperation(operation);
    case "counter/add":
      return freezeCounterOperation(operation);
    case "counterMap/add":
    case "counterMap/delete":
      return freezeCounterMapOperation(operation);
    default:
      throw unknownOperationType(operation);
  }
}

function freezeOperations<TOperation extends Operation>(
  operations: readonly TOperation[]
): readonly TOperation[] {
  return Object.freeze(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Copying/freezing preserves the input operation discriminator, path and payload.
    operations.map((operation) => freezeOperation(operation) as TOperation)
  );
}

/** The operations without `copyOf`, and what each insertion that had it copies. */
function withoutCopies<TOperation extends Operation>(
  operations: readonly TOperation[]
): { readonly operations: readonly TOperation[]; readonly copies: readonly TextCopy[] } {
  if (!operations.some((operation) => "copyOf" in operation)) return { operations, copies: [] };
  const copies: TextCopy[] = [];
  const plain = operations.map((operation) => {
    if ((operation.type !== "text/insert" && operation.type !== "text/embed") || !("copyOf" in operation)) return operation;
    const { copyOf, ...rest } = operation;
    copies.push(Object.freeze({ path: operation.path, id: operation.id, copyOf }));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Dropping an optional field keeps the operation's type.
    return Object.freeze(rest) as TOperation;
  });
  return { operations: Object.freeze(plain), copies: Object.freeze(copies) };
}

const noValuesBefore: readonly MapValueBefore[] = Object.freeze([]);

/**
 * The first history commit after the last one that changes a Map key with no values before it
 * recorded, as in history from before 0.17. Commits without Map changes count as known: a batch's
 * own Map operations that its commit dropped are unknown there too, but only from before 0.17.
 */
function knownMapBeforeFrom(
  history: readonly ServerCommit[], mapBefore: ReadonlyMap<number, readonly MapValueBefore[]>,
  states: ReadonlyMap<string, CollectionState>
): number {
  for (let index = history.length - 1; index >= 0; index--) {
    const commit = history[index]!;
    if (mapBefore.has(commit.serverSeq)) continue;
    if (commit.operations.some((operation) => (operation.type === "map/set" || operation.type === "map/update" ||
      operation.type === "map/delete") && states.get(operation.path) instanceof MapState)) return commit.serverSeq + 1;
  }
  return 1;
}

/**
 * The value each Map key that `operations` or the batch's own `sent` operations set, update or
 * delete had in `states`, each key once, with the batch's operations on it where they differ.
 */
function mapValuesBefore(
  states: ReadonlyMap<string, CollectionState>, operations: readonly Operation[], sent: readonly Operation[]
): readonly MapValueBefore[] {
  type Entry = { value: JsonValue | undefined; committed: MapOperation[]; sent: MapOperation[] };
  const paths = new Map<string, Map<string, Entry>>();
  const add = (list: readonly Operation[], side: "committed" | "sent") => {
    for (const operation of list) {
      if (operation.type !== "map/set" && operation.type !== "map/update" && operation.type !== "map/delete") continue;
      const state = states.get(operation.path);
      if (!(state instanceof MapState)) continue;
      let keys = paths.get(operation.path);
      if (keys === undefined) paths.set(operation.path, keys = new Map<string, Entry>());
      let entry = keys.get(operation.key);
      if (entry === undefined) keys.set(operation.key, entry = { value: state.get(operation.key), committed: [], sent: [] });
      entry[side].push(operation);
    }
  };
  add(operations, "committed");
  if (sent !== operations) add(sent, "sent");
  const values: MapValueBefore[] = [];
  for (const [path, keys] of paths) {
    for (const [key, { value, committed, sent: own }] of keys) {
      const same = sent === operations || (own.length === committed.length &&
        own.every((operation, index) => operation === committed[index] || jsonEquals(operation, committed[index])));
      values.push(Object.freeze({ path, key, ...(value === undefined ? {} : { value }), ...(same ? {} : { sent: Object.freeze(own) }) }));
    }
  }
  return Object.freeze(values);
}

/** `copies` as a field to spread, when there are any. */
function copiesField(copies: readonly TextCopy[]): { readonly copies?: readonly TextCopy[] } {
  return copies.length === 0 ? {} : { copies };
}

type DocumentCollection<D> =
  D extends ValueSchema<infer T extends JsonValue>
    ? Value<T>
    : D extends ListSchema<infer T extends JsonValue>
      ? List<T>
      : D extends TextSchema<infer M, infer B, infer E>
        ? Text<M, B, E>
        : D extends MapSchema<infer T extends JsonValue>
          ? MapCollection<T>
          : D extends CounterSchema
            ? Counter
            : D extends CounterMapSchema
              ? CounterMap
              : never;

export type DocumentState<S extends SchemaShape> = Readonly<{
  [K in keyof S]: DocumentCollection<S[K]>;
}>;

type ChangeListener<S extends SchemaShape> = (
  event: ChangeEvent<DocumentOperation<S>>
) => void;

type DiscardListener<S extends SchemaShape> = (
  event: DiscardEvent<DocumentOperation<S>>
) => void;

type TransformListener<S extends SchemaShape> = (
  event: TransformEvent<DocumentOperation<S>>
) => void;

interface ClientProgress<S extends SchemaShape> {
  readonly serverSeq: number;
  readonly lastLocalSeq: number;
  readonly nextPendingBatch: ClientBatch<DocumentOperation<S>> | undefined;
}

/** The operations of a batch or its commit, with every collection's state right before and after them. Internal, for undo. */
export interface HistoryStep<S extends SchemaShape> {
  readonly batch: ClientBatch<DocumentOperation<S>>;
  /** Runs the batch's action again, as a batch of its own; undefined for plain edits and commits. */
  readonly again?: (() => void) | undefined;
  readonly operations: readonly DocumentOperation<S>[];
  readonly before: ReadonlyMap<string, CollectionState>;
  readonly after: ReadonlyMap<string, CollectionState>;
}

/** What the undo manager hears from its document. */
export interface HistoryRecorder<S extends SchemaShape> {
  /** A local batch was made. */
  local(step: HistoryStep<S>): void;
  /**
   * The server answered a local batch: what it committed, between the server's states around it.
   * When that is what the batch says, `transformed` is false and the operations are the batch's own.
   */
  answered(step: HistoryStep<S>, transformed: boolean): void;
  /** A rebase skipped this batch's commit. The snapshot cannot say what the batch did. */
  unknown(seq: number): void;
  /** The document has received a commit or snapshot and told its listeners. Not `editable` inside another change. */
  received(editable: boolean): void;
}

/** Internal access for the undo manager, which hears about each local batch while attached. Initialized by ClientDocument. */
export let attachHistory: <S extends SchemaShape>(
  document: ClientDocument<S>, recorder: HistoryRecorder<S> | undefined
) => void;

/** Internal: whether a transaction is open on the document. Initialized by ClientDocument. */
export let isTransacting: <S extends SchemaShape>(document: ClientDocument<S>) => boolean;
/** `transact` without its compile-time check that the callback is synchronous, for callers that check it themselves. */
let runTransaction: <S extends SchemaShape, T>(document: ClientDocument<S>, callback: () => T) => T;

/** Internal access for the sync adapter. Initialized by ClientDocument. */
export let readClientProgress: <S extends SchemaShape>(document: ClientDocument<S>) => ClientProgress<S>;
export let pauseClientEdits: <S extends SchemaShape>(document: ClientDocument<S>) => () => void;
/** Refuses this writer's edits, or allows them again. */
export let setReadOnly: <S extends SchemaShape>(document: ClientDocument<S>, readOnly: boolean) => void;

/** Each client's schema, for `restoreSnapshot`. Internal. */
export const clientSchemas = new WeakMap<object, DocumentSchema<SchemaShape>>();

const READ_ONLY = "The state a resolver or check reads is read-only";
const NO_EDITS = "This writer may only read the document";

/** States for the next client constructed, set only by the server for its own clients. */
let presetStates: { readonly states: ReadonlyMap<string, CollectionState>; readonly serverSeq: number; readonly readOnly: boolean } | undefined;

/** A client over the server's current states, without saving and loading a snapshot. */
function serverClient<S extends SchemaShape>(
  schema: DocumentSchema<S>, clientId: string, states: ReadonlyMap<string, CollectionState>, serverSeq: number,
  readOnly: boolean, onBatch: CreateClientOptions<S>["onBatch"],
): ClientDocument<S> {
  presetStates = { states, serverSeq, readOnly };
  try {
    return new ClientDocument(schema, { clientId, onBatch });
  } finally {
    presetStates = undefined;
  }
}

/** The document in `states`, for the server's own rules to read. */
function readOnlyState<S extends SchemaShape>(
  schema: DocumentSchema<S>, states: ReadonlyMap<string, CollectionState>, serverSeq: number
): DocumentState<S> {
  return serverClient(schema, "resolver", states, serverSeq, true, () => { throw new TypeError(READ_ONLY); }).state;
}

/** A client-side optimistic document with server reconciliation. */
export class ClientDocument<S extends SchemaShape> {
  readonly state: DocumentState<S>;
  /** The writer ID this client was created with: the `clientId` of its batches. */
  readonly clientId: string;

  /**
   * Whether edits are refused because this writer may only read the document, as its sync client
   * heard from the server. Editing throws then; commits are still received.
   */
  get readOnly(): boolean { return this.editsRefused || this.rulesOnly; }
  /** Whether this client only reads the server's state, for a resolver or a check. */
  private readonly rulesOnly: boolean;
  private readonly onBatch: CreateClientOptions<S>["onBatch"];
  private readonly user: unknown;
  private readonly listeners = new Set<ChangeListener<S>>();
  private readonly discardListeners = new Set<DiscardListener<S>>();
  private readonly transformListeners = new Set<TransformListener<S>>();
  /** Outcome promises by local sequence, created only on request. */
  private readonly waiters = new Map<number, Waiter<DocumentOperation<S>>>();
  private readonly collections = new Map<string, RuntimeCollection>();
  private authoritativeStates: Map<string, CollectionState>;
  private readonly pendingBatches: ClientBatch<DocumentOperation<S>>[] = [];
  private currentReplayConflict: PendingReplayConflict<DocumentOperation<S>> | null = null;
  /** Pending batches that no longer apply, so none of their changes show. */
  private hiddenBatches: ReadonlySet<ClientBatch<DocumentOperation<S>>> = new Set();

  private nextSeq = 1;
  private lastServerSeq = 0;
  private checkpointSnapshot: DocumentSnapshot<S> | undefined;
  private transactionDepth = 0;
  private operations: Operation[] = [];
  /** The action whose edits the next commit takes. */
  private action: { readonly sent: BatchAction; readonly again: () => void } | undefined;
  private transactionSnapshot: Map<string, CollectionState> | undefined;
  private notificationDepth = 0;
  private editsPaused = false;
  private editsRefused = false;
  private drainingObservers = false;
  private observerCount = 0;
  private historyRecorder: HistoryRecorder<S> | undefined;
  /** States before the batch being built, kept only while history is attached. */
  private batchBefore: Map<string, CollectionState> | undefined;

  static {
    attachHistory = <Shape extends SchemaShape>(
      document: ClientDocument<Shape>, recorder: HistoryRecorder<Shape> | undefined
    ): void => {
      if (recorder !== undefined && document.historyRecorder !== undefined) {
        throw new Error("This document already has an undo manager");
      }
      document.historyRecorder = recorder;
      document.batchBefore = undefined;
    };
    isTransacting = <Shape extends SchemaShape>(document: ClientDocument<Shape>): boolean => document.transactionDepth !== 0;
    runTransaction = <Shape extends SchemaShape, T>(document: ClientDocument<Shape>, callback: () => T): T => document.runTransaction(callback);
    readClientProgress = <Shape extends SchemaShape>(document: ClientDocument<Shape>): ClientProgress<Shape> => {
      document.assertOutsideTransactionForCheckpoint();
      return {
        serverSeq: document.lastServerSeq,
        lastLocalSeq: document.nextSeq - 1,
        nextPendingBatch: document.pendingBatches[0],
      };
    };
    pauseClientEdits = <Shape extends SchemaShape>(document: ClientDocument<Shape>): (() => void) => {
      document.assertOutsideTransactionForCheckpoint();
      if (document.editsPaused) throw new Error("Client edits are already paused");
      document.editsPaused = true;
      return () => { document.editsPaused = false; };
    };
    setReadOnly = (document, readOnly) => { document.editsRefused = readOnly; };
  }

  constructor(schema: DocumentSchema<S>, options: CreateClientOptions<S>) {
    if (options.clientId.length === 0) {
      throw new Error("clientId must not be empty");
    }

    if (options.snapshot !== undefined && options.checkpoint !== undefined) {
      throw new Error("Cannot provide both snapshot and checkpoint");
    }
    const checkpoint =
      options.checkpoint === undefined
        ? undefined
        : decodeClientCheckpoint(schema, options.checkpoint);
    if (checkpoint !== undefined && checkpoint.clientId !== options.clientId) {
      throw new Error("Checkpoint clientId must match client options");
    }

    this.clientId = options.clientId;
    this.onBatch = options.onBatch;
    this.user = options.user;
    if (this.user !== undefined) checkUser(schema, this.user);
    clientSchemas.set(this, schema);
    const snapshot = checkpoint?.snapshot ?? options.snapshot;
    // The server's own clients start from its states, which are immutable, instead of a saved snapshot.
    const preset = presetStates;
    presetStates = undefined;
    this.rulesOnly = preset?.readOnly ?? false;
    this.authoritativeStates = preset === undefined ? initialStates(schema, snapshot) : new Map(preset.states);
    this.lastServerSeq = preset?.serverSeq ?? snapshot?.serverSeq ?? 0;
    this.nextSeq = checkpoint === undefined ? 1 : checkpoint.lastLocalSeq + 1;
    if (checkpoint !== undefined) {
      for (const batch of checkpoint.pendingBatches) {
        this.pendingBatches.push(batch);
      }
    }
    const { states, conflict, hidden } = replayPending(this.authoritativeStates, this.pendingBatches);
    this.currentReplayConflict = conflict;
    this.hiddenBatches = hidden;
    const lastBunchSeqs = checkpoint?.lastBunchSeqs as
      | Readonly<Record<string, number>>
      | undefined;
    const beforeMutation = () => {
      this.assertCanMutate();
      // The first mutation of a batch runs before any collection changes.
      if (this.historyRecorder !== undefined && this.batchBefore === undefined) this.batchBefore = this.currentStates();
    };

    const publicState: Partial<
      Record<keyof S, Value<JsonValue> | List<JsonValue> | Text<MarkShape, BlockShape, EmbedShape> | MapCollection<JsonValue> | Counter | CounterMap>
    > = {};
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The fixed schema’s own keys are the document paths.
    for (const path of Object.keys(schema.definition) as Array<
      Extract<keyof S, string>
    >) {
      const descriptor = schema.definition[path];
      const collectionState = states.get(path);
      if (collectionState === undefined) {
        throw new Error(`Missing document path: ${path}`);
      }

      let runtime: RuntimeCollection;
      if (descriptor.kind === "value") {
        if (isStructuredState(collectionState)) {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeValue(
          (operation) => this.mutate(operation),
          path,
          collectionState,
          beforeMutation,
          descriptor.payload
        );
      } else if (descriptor.kind === "list") {
        if (!(collectionState instanceof ListState)) {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeList(
          (operation) => this.mutate(operation),
          this.clientId,
          path,
          collectionState,
          beforeMutation,
          lastBunchSeqs?.[path] ?? 0,
          () => this.registerObserver("List"),
          descriptor.payload
        );
      } else if (descriptor.kind === "counter") {
        if (typeof collectionState !== "number") {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeCounter((operation) => this.mutate(operation), path, collectionState, beforeMutation);
      } else if (descriptor.kind === "counterMap") {
        if (!(collectionState instanceof CounterMapState)) {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeCounterMap(
          (operation) => this.mutate(operation),
          path,
          collectionState,
          beforeMutation,
          (callback) => { this.transact(callback); },
          () => this.registerObserver("CounterMap")
        );
      } else if (descriptor.kind === "map") {
        if (!(collectionState instanceof MapState)) {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeMap(
          (operation) => this.mutate(operation),
          path,
          collectionState,
          beforeMutation,
          (callback) => { this.transact(callback); },
          () => this.registerObserver("Map"),
          descriptor.payload
        );
      } else {
        if (!(collectionState instanceof TextState)) {
          throw wrongCollectionKind(path);
        }
        runtime = new RuntimeText(
          (operation) => this.mutate(operation),
          this.clientId,
          path,
          collectionState,
          beforeMutation,
          lastBunchSeqs?.[path] ?? 0,
          () => this.registerObserver("Text"),
          descriptor.marks,
          descriptor.blocks,
          descriptor.embeds,
          (callback) => { this.transact(callback); }
        );
      }
      this.collections.set(path, runtime);
      publicState[path] = runtime;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The loop builds one matching runtime collection for every schema descriptor.
    this.state = Object.freeze(publicState) as DocumentState<S>;
  }

  get replayConflict(): PendingReplayConflict<DocumentOperation<S>> | null {
    return this.currentReplayConflict;
  }

  /** Saves authoritative state and the pending work needed to rebuild this client. */
  checkpoint(): ClientCheckpoint<S> {
    this.assertOutsideTransactionForCheckpoint();
    const lastBunchSeqs = Object.freeze(
      Object.fromEntries(
        [...this.collections].flatMap(([path, runtime]) =>
          runtime instanceof RuntimeList || runtime instanceof RuntimeText
            ? [[path, runtime.lastBunchSeq]]
            : []
        )
      )
    ) as ClientCheckpoint<S>["lastBunchSeqs"]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Only List/Text runtimes contribute their allocation counters.
    return Object.freeze({
      clientId: this.clientId,
      snapshot: this.checkpointSnapshot ??= saveSnapshot<S>(this.authoritativeStates, this.lastServerSeq),
      lastLocalSeq: this.nextSeq - 1,
      pendingBatches: Object.freeze([...this.pendingBatches]),
      lastBunchSeqs,
      ...pendingFormatField(this.pendingBatches),
    });
  }

  private assertOutsideTransactionForCheckpoint(): void {
    if (this.transactionDepth !== 0) {
      throw new Error("Cannot checkpoint during a transaction");
    }
  }

  private assertCanMutate(): void {
    if (this.rulesOnly) throw new TypeError(READ_ONLY);
    if (this.editsRefused) throw new Error(NO_EDITS);
    if (this.editsPaused) throw new Error("Cannot edit while a sync restart is in progress");
    this.assertReplayable();
    if (!Number.isSafeInteger(this.nextSeq)) {
      throw new Error("Client sequence exhausted");
    }
  }

  private assertReplayable(): void {
    if (this.currentReplayConflict !== null) {
      throw new Error("Cannot mutate while pending replay is blocked");
    }
  }

  private mutate(operation: Operation): void {
    this.operations.push(operation);
    if (this.transactionDepth === 0) this.commit();
  }

  /**
   * Like `transact()`, and also returns the batch it recorded and a promise of its outcome. The
   * promise resolves when the acknowledgement is received and never rejects.
   */
  track<T>(
    callback: () => T,
    ...mustBeSynchronous: [T] extends [never]
      ? []
      : T extends PromiseLike<unknown>
        ? [never]
        : []
  ): TrackedChange<T, DocumentOperation<S>>;
  track<T>(callback: () => T): TrackedChange<T, DocumentOperation<S>> {
    if (this.transactionDepth !== 0) throw new Error("Cannot track inside a transaction");
    // Wait before committing: a synchronous transport may acknowledge the batch inside onBatch.
    const seq = this.nextSeq;
    const waiter = this.waiter(seq);
    let value: T;
    try {
      value = this.runTransaction(callback);
    } finally {
      if (waiter.batch === undefined) this.waiters.delete(seq);
    }
    const batch = waiter.batch;
    return Object.freeze({ value, batch, settled: batch === undefined ? Promise.resolve(undefined) : waiter.promise });
  }

  /**
   * Runs an action from `defineActions()` as one batch, which names it, so that the server runs it
   * again on its own state. When the action refuses, its edits are undone and nothing is sent.
   */
  act<A extends PayloadSchema>(action: Action<S, A>, args: PayloadOf<A>): ActionChange<DocumentOperation<S>> {
    if (this.transactionDepth !== 0) throw new Error("Cannot run an action inside a transaction");
    const { name } = action;
    const sent: BatchAction = Object.freeze({ name, args: actionArgs(name, action.args, args) });
    // Without a user that the document declares, the action cannot run as its author wrote it.
    if (this.user === undefined) checkUser(clientSchemas.get(this)!, undefined);
    try {
      const { batch, settled } = this.track(() => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The action's own schema accepted these arguments.
        runAction(name, action as unknown as Action<S>, this.state, sent.args, this.user, commitReason);
        // Set last: the commit of this transaction reads and clears it.
        // A redo before the answer runs with the frozen arguments, even if the caller reused its form.
        this.action = { sent, again: () => { this.act<PayloadSchema>(action, sent.args); } };
      });
      return Object.freeze({ batch, settled });
    } catch (error) {
      if (!(error instanceof ActionRefusal)) throw error;
      const outcome: RefusedActionOutcome = Object.freeze({
        status: "rejected", batch: undefined, commit: undefined, dropped: Object.freeze([] as const),
        added: Object.freeze([] as const), discarded: Object.freeze([] as const), reason: error.reason,
      });
      return Object.freeze({ batch: undefined, settled: Promise.resolve(outcome) });
    }
  }

  /** The outcome of a pending batch of this document, such as one restored from a checkpoint. Never rejects. */
  settled(batch: ClientBatch<DocumentOperation<S>>): Promise<BatchOutcome<DocumentOperation<S>>> {
    const pending = typeof batch === "object" && batch !== null && batch.clientId === this.clientId
      ? this.pendingBatches.find(({ seq }) => seq === batch.seq) : undefined;
    if (pending === undefined) throw new Error("The batch is not pending in this document");
    const waiter = this.waiter(pending.seq);
    waiter.batch ??= pending;
    return waiter.promise;
  }

  private waiter(seq: number): Waiter<DocumentOperation<S>> {
    let waiter = this.waiters.get(seq);
    if (waiter === undefined) {
      let resolve!: (outcome: BatchOutcome<DocumentOperation<S>>) => void;
      const promise = new Promise<BatchOutcome<DocumentOperation<S>>>((settle) => { resolve = settle; });
      waiter = { promise, resolve };
      this.waiters.set(seq, waiter);
    }
    return waiter;
  }

  /** Groups all synchronous mutations in callback into one client batch. */
  transact<T>(
    callback: () => T,
    ...mustBeSynchronous: [T] extends [never]
      ? []
      : T extends PromiseLike<unknown>
        ? [never]
        : []
  ): T;
  transact<T>(callback: () => T): T {
    return this.runTransaction(callback);
  }

  private runTransaction<T>(callback: () => T): T {
    this.assertReplayable();
    const isOuterTransaction = this.transactionDepth === 0;
    if (isOuterTransaction) {
      this.transactionSnapshot = new Map(
        [...this.collections].map(([path, runtime]) => [
          path,
          runtimeState(runtime),
        ])
      );
    }

    this.transactionDepth++;
    let result: T;
    try {
      result = callback();
    } catch (error) {
      this.transactionDepth--;
      if (isOuterTransaction) this.rollbackTransaction();
      throw error;
    }

    this.transactionDepth--;
    if (isOuterTransaction) {
      this.transactionSnapshot = undefined;
      this.commit();
    }
    return result;
  }

  on(event: "change", listener: ChangeListener<S>): () => void;
  /** Own list sets and moves that the server applied after their target was deleted, once per acknowledged commit. */
  on(event: "discard", listener: DiscardListener<S>): () => void;
  /** Own batches whose acknowledged commit differs from what was sent: transformed or rejected. */
  on(event: "transform", listener: TransformListener<S>): () => void;
  on(
    event: "change" | "discard" | "transform",
    listener: ChangeListener<S> | DiscardListener<S> | TransformListener<S>
  ): () => void {
    if (event !== "change" && event !== "discard" && event !== "transform") {
      throw new Error(`Unknown event: ${event as string}`);
    }
    // The overloads pair each event name with its listener type.
    const listeners = (event === "change" ? this.listeners
      : event === "discard" ? this.discardListeners : this.transformListeners) as Set<typeof listener>;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /** Applies the next authoritative server commit and replays local changes. */
  receive(commit: ServerCommit<DocumentOperation<S>>): void {
    this.notificationDepth++;
    try {
      const before = this.authoritativeStates;
      const { discarded, ownBatch, changed, exactAck } = this.receiveCommit(commit);
      if (ownBatch !== undefined && this.historyRecorder !== undefined) {
        // Decoded objects are never the ones the batch has.
        const same = exactAck || sameOperations(commit.operations, ownBatch.operations, jsonEquals);
        this.historyRecorder.answered({ batch: ownBatch, operations: same ? ownBatch.operations : commit.operations,
          before, after: this.authoritativeStates }, !same);
      }
      // Before listeners run, so a throwing listener cannot leave the outcome unresolved.
      const waiter = ownBatch === undefined ? undefined : this.waiters.get(ownBatch.seq);
      let transform: TransformEvent<DocumentOperation<S>> | undefined;
      try {
        if (ownBatch !== undefined && waiter !== undefined) {
          if (!exactAck) transform = transformEvent(ownBatch, commit);
          this.waiters.delete(ownBatch.seq);
          waiter.resolve(Object.freeze({
            status: commit.operations.length === 0 ? "rejected" : transform === undefined ? "accepted" : "transformed",
            batch: ownBatch, commit,
            dropped: transform?.dropped ?? Object.freeze([]),
            added: transform?.added ?? Object.freeze([]),
            discarded: Object.freeze([...discarded]),
            ...reasonField(commit.reason),
          }));
        }
      } finally {
        // Report the applied change even if computing the outcome throws.
        if (changed) this.emitChange(Object.freeze({ origin: "server", commit }));
      }
      if (this.transformListeners.size !== 0) {
        // A change listener can subscribe to transform events for this commit.
        const event = waiter === undefined && !exactAck && ownBatch !== undefined ? transformEvent(ownBatch, commit) : transform;
        if (event !== undefined) {
          for (const listener of [...this.transformListeners]) listener(event);
        }
      }
      if (discarded.length !== 0) {
        const event = Object.freeze({ commit, operations: Object.freeze(discarded) });
        for (const listener of [...this.discardListeners]) listener(event);
      }
    } finally {
      this.notificationDepth--;
    }
    this.flushObservers();
    this.historyRecorder?.received(this.notificationDepth === 0 && !this.editsPaused);
  }

  /**
   * Starts again from a newer snapshot, for when the server's history no longer reaches this
   * writer's watermark. The server processed this writer's batches up to `processedSeq`, as its
   * session's `lastSeq` says: those are already in the snapshot and are dropped; the later ones are
   * replayed on top, as after any commit. The dropped batches' `settled` promises resolve with
   * `status: "unknown"`: their commits are gone. Visible changes reach observers and `change`
   * listeners, with `origin: "rebase"`.
   */
  rebase(snapshot: DocumentSnapshot<S>, processedSeq: number): void {
    if (this.transactionDepth !== 0) throw new Error("Cannot rebase during a transaction");
    if (this.notificationDepth !== 0) throw new Error("Cannot rebase while notifying listeners");
    requireNumber(processedSeq, "processedSeq");
    const acknowledged = (this.pendingBatches[0]?.seq ?? this.nextSeq) - 1;
    if (!Number.isSafeInteger(processedSeq) || processedSeq < acknowledged || processedSeq > this.nextSeq - 1) {
      throw new RangeError(`processedSeq must be from ${acknowledged} to ${this.nextSeq - 1}: ${processedSeq}`);
    }
    if (typeof snapshot !== "object" || snapshot === null || !Number.isSafeInteger(snapshot.serverSeq)) {
      throw new TypeError("Expected a document snapshot");
    }
    if (snapshot.serverSeq < this.lastServerSeq) {
      throw new RangeError(`The snapshot is at server sequence ${snapshot.serverSeq}, before this writer's ${this.lastServerSeq}`);
    }
    const schema = clientSchemas.get(this)!;
    // Validates the snapshot before anything changes.
    const nextAuthoritativeStates = initialStates(schema, snapshot);
    const remainingBatches = this.pendingBatches.filter((batch) => batch.seq > processedSeq);
    const { states: nextOptimisticStates, conflict, hidden } = replayPending(nextAuthoritativeStates, remainingBatches);
    const previous = this.currentReplayConflict;
    const sameConflict = previous === null || conflict === null
      ? previous === conflict
      : previous.batch === conflict.batch && previous.operationIndex === conflict.operationIndex && previous.message === conflict.message;
    let changed = !sameConflict;
    for (const [path, runtime] of this.collections) {
      if (!runtimeVisibleEquals(runtime, nextOptimisticStates.get(path)!, path, changed, false)) changed = true;
    }

    this.batchBefore = undefined;
    const unknown: [Waiter<DocumentOperation<S>>, BatchOutcome<DocumentOperation<S>>][] = [];
    for (const batch of this.pendingBatches.splice(0, this.pendingBatches.length - remainingBatches.length)) {
      // Its commit is not in the snapshot's history, so its outcome cannot be told.
      this.historyRecorder?.unknown(batch.seq);
      const waiter = this.waiters.get(batch.seq);
      if (waiter === undefined) continue;
      this.waiters.delete(batch.seq);
      unknown.push([waiter, Object.freeze({
        status: "unknown", batch, commit: undefined,
        dropped: Object.freeze([] as const), added: Object.freeze([] as const), discarded: Object.freeze([] as const),
      } as const)]);
    }
    this.authoritativeStates = nextAuthoritativeStates;
    this.lastServerSeq = snapshot.serverSeq;
    this.checkpointSnapshot = undefined;
    this.currentReplayConflict = sameConflict ? previous : conflict;
    this.hiddenBatches = hidden;
    for (const [path, runtime] of this.collections) {
      restoreRuntime(runtime, nextOptimisticStates.get(path)!, path);
      if (isObservable(runtime)) runtime.requireFullComparison();
    }
    // Before listeners run, so a throwing listener cannot leave an outcome unresolved.
    for (const [waiter, outcome] of unknown) waiter.resolve(outcome);
    this.notificationDepth++;
    try {
      if (changed) this.emitChange(Object.freeze({ origin: "rebase", serverSeq: snapshot.serverSeq }));
    } finally {
      this.notificationDepth--;
    }
    this.flushObservers();
    this.historyRecorder?.received(!this.editsPaused);
  }

  /** Applies one commit and returns the information needed to deliver its outcome and events. */
  private receiveCommit(commit: ServerCommit<DocumentOperation<S>>): {
    readonly discarded: Extract<DocumentOperation<S>, { readonly type: "list/set" | "list/move" }>[];
    readonly ownBatch: ClientBatch<DocumentOperation<S>> | undefined;
    readonly changed: boolean;
    readonly exactAck: boolean;
  } {
    if (this.transactionDepth !== 0) {
      throw new Error("Cannot receive a server commit during a transaction");
    }

    // A mutation that failed validation may have captured states this commit is about to replace.
    this.batchBefore = undefined;
    const expectedServerSeq = this.lastServerSeq + 1;
    if (commit.serverSeq !== expectedServerSeq) {
      throw new Error(
        `Expected server sequence ${expectedServerSeq}, received ${commit.serverSeq}`
      );
    }

    const isOwnCommit = commit.source.clientId === this.clientId;
    const ownBatch = isOwnCommit ? this.pendingBatches[0] : undefined;
    if (isOwnCommit) {
      const pending = this.pendingBatches[0];
      if (pending === undefined || pending.seq !== commit.source.seq) {
        throw new Error(
          `Server commit does not match the next pending batch: ${commit.source.seq}`
        );
      }
    }

    const nextAuthoritativeStates = new Map(this.authoritativeStates);
    const discarded: Extract<DocumentOperation<S>, { readonly type: "list/set" | "list/move" }>[] = [];
    applyOperations(nextAuthoritativeStates, commit.operations, isOwnCommit
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Commit operations are this schema's operations.
      ? (operation) => { discarded.push(operation as Extract<DocumentOperation<S>, { readonly type: "list/set" | "list/move" }>); }
      : undefined);

    // shortcut: exact, conflict-free own acks preserve the entire optimistic view.
    if (isOwnCommit && this.currentReplayConflict === null &&
      sameOperations(commit.operations, this.pendingBatches[0]!.operations)) {
      // With no remaining pending, these states are also authoritative; keep references aligned.
      if (this.pendingBatches.length === 1) {
        for (const [path, runtime] of this.collections) {
          nextAuthoritativeStates.set(path, runtimeState(runtime));
        }
      }
      this.authoritativeStates = nextAuthoritativeStates;
      this.pendingBatches.shift();
      this.lastServerSeq = commit.serverSeq;
      this.checkpointSnapshot = undefined;
      return { discarded, ownBatch, changed: false, exactAck: true };
    }

    const remainingBatches = isOwnCommit
      ? this.pendingBatches.slice(1)
      : this.pendingBatches;
    const commitPaths = new Set<string>(commit.operations.map((operation) => operation.path));
    // shortcut: disjoint paths cannot change replayability of a conflict-free pending batch.
    const canKeepPending = !isOwnCommit && remainingBatches.length > 0 &&
      this.currentReplayConflict === null && remainingBatches.every((batch) =>
        batch.operations.every((operation) => !commitPaths.has(operation.path)));
    const { states: nextOptimisticStates, conflict, hidden } = canKeepPending
      ? { states: new Map([...this.collections].map(([path, runtime]) => [path,
          commitPaths.has(path) ? nextAuthoritativeStates.get(path)! : runtimeState(runtime),
        ])), conflict: null, hidden: this.hiddenBatches }
      : replayPending(nextAuthoritativeStates, remainingBatches);
    const previous = this.currentReplayConflict;
    const sameConflict = previous === null || conflict === null
      ? previous === conflict
      : previous.batch === conflict.batch &&
        previous.operationIndex === conflict.operationIndex &&
        previous.message === conflict.message;
    // A pending batch that disappears or comes back changes more than the commit's own targets.
    const sameHidden = (ownBatch === undefined || !this.hiddenBatches.has(ownBatch)) &&
      remainingBatches.every((batch) => this.hiddenBatches.has(batch) === hidden.has(batch));
    // shortcut: matching own structure preserves IDs and Text; Value/List payloads may differ.
    // Both replays must be conflict-free; otherwise compare the entire visible prefix.
    const compareOwnPayloads = isOwnCommit && previous === null && conflict === null && sameHidden &&
      sameOperations(commit.operations, this.pendingBatches[0]!.operations, () => true);
    // shortcut: complete fixed-ID replay preserves untouched IDs/values. General moves compare in full.
    const compareRemoteTargets = !isOwnCommit && previous === null && conflict === null && sameHidden;
    // Each moved List has an entry. Only one move on that path with no pending work can use its ID.
    let movesByPath: Map<string, Readonly<ElementId> | undefined> | undefined;
    const listComparisonIds = compareOwnPayloads || compareRemoteTargets
      ? new Map<string, Readonly<ElementId>[]>() : undefined;
    const textComparisonOperations = compareRemoteTargets
      ? new Map<string, TextOperation[]>() : undefined;
    // Map operations touch only their own key; own acks compare the keys whose payload may differ.
    const mapComparisonKeys = listComparisonIds === undefined ? undefined : new Map<string, string[]>();
    if (listComparisonIds !== undefined) {
      for (const operation of commit.operations) {
        if (operation.type === "list/insert" || operation.type === "list/set" ||
          (compareRemoteTargets && operation.type === "list/delete")) {
          const ids = listComparisonIds.get(operation.path) ?? [];
          ids.push(operation.id);
          listComparisonIds.set(operation.path, ids);
        } else if (operation.type === "list/move" && compareRemoteTargets) {
          movesByPath ??= new Map();
          const single = remainingBatches.length === 0 && !movesByPath.has(operation.path);
          movesByPath.set(operation.path, single ? operation.id : undefined);
        } else if (operation.type === "map/set" || operation.type === "map/update" || operation.type === "counterMap/add" ||
          (compareRemoteTargets && (operation.type === "map/delete" || operation.type === "counterMap/delete"))) {
          const keys = mapComparisonKeys!.get(operation.path) ?? [];
          keys.push(operation.key);
          mapComparisonKeys!.set(operation.path, keys);
        } else if (textComparisonOperations !== undefined &&
          // A mark, paragraph attribute or embed makes the Text compare in full; see TextState.visibleEqualsAt.
          (operation.type === "text/insert" || operation.type === "text/delete" || operation.type === "text/mark" ||
            operation.type === "text/block" || operation.type === "text/embed" || operation.type === "text/set")) {
          const operations = textComparisonOperations.get(operation.path) ?? [];
          operations.push(operation);
          textComparisonOperations.set(operation.path, operations);
        }
      }
    }
    if (movesByPath !== undefined) {
      for (const path of movesByPath.keys()) {
        if (listComparisonIds?.has(path)) movesByPath.set(path, undefined);
      }
    }
    let changed = !sameConflict;
    for (const [path, runtime] of this.collections) {
      const nextState = nextOptimisticStates.get(path);
      if (nextState === undefined) {
        throw new Error(`Missing document path: ${path}`);
      }
      const singleMoveId = movesByPath?.get(path);
      if (singleMoveId !== undefined && runtime instanceof RuntimeList && nextState instanceof ListState) {
        if (!changed) changed = !runtime.state.singleMoveVisibleEquals(nextState, singleMoveId);
        continue;
      }
      // For general moves, testing only affected IDs and values cannot establish order equality.
      const ids = listComparisonIds === undefined || movesByPath?.has(path)
        ? undefined : listComparisonIds.get(path) ?? [];
      const textOperations = textComparisonOperations === undefined ? undefined : textComparisonOperations.get(path) ?? [];
      const keys = mapComparisonKeys === undefined ? undefined : mapComparisonKeys.get(path) ?? [];
      if (!runtimeVisibleEquals(runtime, nextState, path, changed, compareOwnPayloads, ids, textOperations, keys)) changed = true;
    }

    this.authoritativeStates = nextAuthoritativeStates;
    if (isOwnCommit) this.pendingBatches.shift();
    this.lastServerSeq = commit.serverSeq;
    this.checkpointSnapshot = undefined;
    this.currentReplayConflict = sameConflict ? previous : conflict;
    this.hiddenBatches = hidden;

    for (const [path, runtime] of this.collections) {
      restoreRuntime(runtime, nextOptimisticStates.get(path)!, path,
        this.observerCount > 0 ? movesByPath?.get(path) : undefined);
      if (isObservable(runtime) &&
        (previous !== null || conflict !== null || !sameHidden || (isOwnCommit && !compareOwnPayloads))) {
        runtime.requireFullComparison();
      }
    }
    this.trackObservedOperations(commit.operations, movesByPath);
    if (ownBatch !== undefined) this.trackObservedOperations(ownBatch.operations);

    return { discarded, ownBatch, changed, exactAck: false };
  }

  private currentStates(): Map<string, CollectionState> {
    return new Map([...this.collections].map(([path, runtime]) => [path, runtimeState(runtime)]));
  }

  private commit(): void {
    const before = this.batchBefore, { action } = this;
    this.batchBefore = undefined;
    this.action = undefined;
    if (this.operations.length === 0) return;

    const operations = Object.freeze(
      this.operations.splice(0)
    ) as readonly DocumentOperation<S>[]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Operations originate from this schema’s collection runtimes; copying preserves their wire types.
    const version = clientSchemas.get(this)!.version;
    const batch: ClientBatch<DocumentOperation<S>> = Object.freeze({
      clientId: this.clientId,
      seq: this.nextSeq++,
      baseSeq: this.lastServerSeq,
      operations,
      ...(action === undefined ? {} : { action: action.sent }),
      ...(version === undefined ? {} : { version }),
    });

    this.pendingBatches.push(batch);
    const waiter = this.waiters.get(batch.seq);
    if (waiter !== undefined) waiter.batch = batch;
    this.trackObservedOperations(operations);
    if (before !== undefined && this.historyRecorder !== undefined) {
      this.historyRecorder.local({ batch, again: action?.again, operations, before, after: this.currentStates() });
    }
    this.notificationDepth++;
    try {
      this.onBatch(batch);
      this.emitChange(Object.freeze({ origin: "local", batch }));
    } finally {
      this.notificationDepth--;
    }
    this.flushObservers();
  }

  private registerObserver(kind: "List" | "Text" | "Map" | "CounterMap"): () => void {
    if (this.transactionDepth !== 0) throw new Error(`Cannot observe ${kind} during a transaction`);
    this.observerCount++;
    return () => { this.observerCount--; };
  }

  private trackObservedOperations(
    operations: readonly Operation[], movesByPath?: ReadonlyMap<string, Readonly<ElementId> | undefined>
  ): void {
    if (this.observerCount === 0) return;
    for (const operation of operations) {
      const runtime = this.collections.get(operation.path);
      switch (operation.type) {
        case "text/insert": case "text/delete": case "text/embed": case "text/set":
          if (runtime instanceof RuntimeText) runtime.track(operation);
          break;
        case "text/mark": case "text/block":
          // A mark can change the attributes of any element in its range.
          if (runtime instanceof RuntimeText) runtime.requireFullComparison();
          break;
        case "list/insert": case "list/delete": case "list/set": case "list/move":
          // The matching single-move transition was already recorded by restore().
          if (runtime instanceof RuntimeList && (operation.type !== "list/move" || movesByPath?.get(operation.path) === undefined)) {
            runtime.track(operation);
          }
          break;
        case "map/set": case "map/delete": case "map/update":
          if (runtime instanceof RuntimeMap) runtime.track(operation);
          break;
        case "counterMap/add": case "counterMap/delete":
          if (runtime instanceof RuntimeCounterMap) runtime.track(operation);
          break;
        default:
          break;
      }
    }
  }

  private flushObservers(): void {
    if (this.observerCount === 0 || this.notificationDepth !== 0 || this.drainingObservers) return;
    this.drainingObservers = true;
    try {
      let pending: boolean;
      do {
        pending = false;
        for (const runtime of this.collections.values()) {
          if (isObservable(runtime) && runtime.hasPendingObservers) {
            runtime.flushObservers();
          }
        }
        for (const runtime of this.collections.values()) {
          if (isObservable(runtime) && runtime.hasPendingObservers) {
            pending = true;
          }
        }
      } while (pending);
    } finally {
      this.drainingObservers = false;
    }
  }

  private emitChange(event: ChangeEvent<DocumentOperation<S>>): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private rollbackTransaction(): void {
    const snapshot = this.transactionSnapshot;
    this.transactionSnapshot = undefined;
    this.operations = [];
    this.batchBefore = undefined;

    if (snapshot === undefined) return;
    for (const [path, state] of snapshot) {
      const runtime = this.collections.get(path);
      if (runtime !== undefined) restoreRuntime(runtime, state, path);
    }
  }
}

/**
 * The operations without marks that end before they start on `states`: the server's run of an action,
 * or a resolver, placed the text at their ends in another order. Their writer's page shows nothing
 * for them. Ends at the same element cannot change order, so such a mark was never valid: it throws.
 */
function withoutInvertedMarks<TOperation extends Operation>(
  states: ReadonlyMap<string, CollectionState>, operations: readonly TOperation[]
): readonly TOperation[] {
  const next = new Map(states);
  return Object.freeze(operations.filter((operation) => {
    try {
      applyOperations(next, [operation]);
      return true;
    } catch (error) {
      if (error instanceof InvertedMarkError && operation.type === "text/mark" &&
        !sameAnchor(operation.start.anchor, operation.end.anchor)) return false;
      throw error;
    }
  }));
}

/** Whether every value a Map update produced passes its collection's payload schema. */
function updatedValuesValid(
  definition: Readonly<SchemaShape>, states: ReadonlyMap<string, CollectionState>, operations: readonly Operation[]
): boolean {
  for (const operation of operations) {
    if (operation.type !== "map/update") continue;
    const descriptor = Object.hasOwn(definition, operation.path) ? definition[operation.path] : undefined;
    const payload = descriptor === undefined || !("payload" in descriptor) ? undefined : descriptor.payload;
    if (payload === undefined) continue;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An update applied, so its path holds a MapState.
    const value = (states.get(operation.path) as MapState<JsonValue>).get(operation.key);
    // A later operation in the batch may have deleted it.
    if (value === undefined) continue;
    try {
      checkPayload(payload, value, [operation.path, operation.key]);
    } catch (error) {
      if (error instanceof PayloadValidationError) return false;
      throw error;
    }
  }
  return true;
}

/** Throws a PayloadValidationError for the first written value its collection's schema rejects. */
function checkOperationPayloads(definition: Readonly<SchemaShape>, operations: readonly Operation[]): void {
  for (const operation of operations) {
    const descriptor = Object.hasOwn(definition, operation.path) ? definition[operation.path] : undefined;
    if (operation.type === "text/mark" && descriptor?.kind === "text") {
      const marks = descriptor.marks ?? {};
      const config = Object.hasOwn(marks, operation.key) ? marks[operation.key] : undefined;
      if (config === undefined) throw new Error(`Unknown mark for ${operation.path}: ${operation.key}`);
      if (operation.value !== null) checkPayload(config.payload, operation.value, [operation.path, operation.key]);
      continue;
    }
    if (operation.type === "text/block" && descriptor?.kind === "text") {
      const blocks = descriptor.blocks ?? {};
      const config = Object.hasOwn(blocks, operation.key) ? blocks[operation.key] : undefined;
      if (config === undefined) throw new Error(`Unknown block attribute for ${operation.path}: ${operation.key}`);
      if (operation.value !== null) checkPayload(config.payload, operation.value, [operation.path, operation.key]);
      continue;
    }
    if ((operation.type === "text/embed" || operation.type === "text/set") && descriptor?.kind === "text") {
      const embeds = descriptor.embeds ?? {};
      const config = Object.hasOwn(embeds, operation.key) ? embeds[operation.key] : undefined;
      if (config === undefined) throw new Error(`Unknown embed for ${operation.path}: ${operation.key}`);
      checkPayload(config.payload, operation.value, [operation.path, operation.key]);
      continue;
    }
    const payload = descriptor === undefined || !("payload" in descriptor) ? undefined : descriptor.payload;
    if (payload === undefined) continue;
    switch (operation.type) {
      case "value/set": case "list/insert": case "list/set":
        checkPayload(payload, operation.value, [operation.path]);
        break;
      case "map/set":
        checkPayload(payload, operation.value, [operation.path, operation.key]);
        break;
      default:
        break;
    }
  }
}

/** Internal: the current watermark without materializing a snapshot. Initialized by ServerDocument. */
export let readServerSequence: <S extends SchemaShape>(server: ServerDocument<S>) => number;

/** Internal: whether a writer session is open, without listing sessions. Initialized by ServerDocument. */
export let hasOpenClient: <S extends SchemaShape>(server: ServerDocument<S>, clientId: string) => boolean;

/** Internal: calls `listener` after `closeClient()` closes an open session; returns the function that stops it. */
export let onClientClosed: <S extends SchemaShape>(
  server: ServerDocument<S>, listener: (clientId: string) => void
) => () => void;

/** The checks as entries, validated when the server is created rather than at the first batch. */
function checkEntries<S extends SchemaShape>(
  definition: Readonly<S>, checks: CreateServerOptions<S>["checks"]
): readonly (readonly [string, ServerCheck<S>])[] {
  if (checks === undefined) return [];
  if (typeof checks !== "object" || checks === null || Array.isArray(checks)) {
    throw new TypeError("checks must be an object of named checks");
  }
  const entries = Object.entries<ServerCheck<S>>(checks);
  for (const [name, check] of entries) {
    if (name === "") throw new TypeError("A check needs a name: it is the code of its reason");
    if (typeof check !== "object" || check === null || typeof check.test !== "function" ||
      !Array.isArray(check.paths) || check.paths.length === 0) {
      throw new TypeError(`Check ${name} needs a test function and at least one path`);
    }
    for (const path of check.paths) {
      if (typeof path !== "string" || !Object.hasOwn(definition, path)) throw new Error(`Unknown document path: ${String(path)}`);
    }
  }
  return entries;
}

/** The keys at `path` that `operations` gave another value from `before` to `after`. */
function changedKeys(
  path: string, operations: readonly Operation[],
  before: ReadonlyMap<string, CollectionState>, after: ReadonlyMap<string, CollectionState>
): ReadonlySet<string> {
  const from = before.get(path), to = after.get(path);
  const differs = from instanceof MapState && to instanceof MapState ? (key: string) => !from.visibleKeyEquals(to, key)
    : from instanceof CounterMapState && to instanceof CounterMapState ? (key: string) => !from.visibleKeyEquals(to, key)
    : undefined;
  if (differs === undefined) throw new TypeError(`changedKeys() needs the path of a Map or counterMap(): ${path}`);
  const keys = new Set<string>();
  for (const operation of operations) {
    if (operation.path === path && "key" in operation && differs(operation.key)) keys.add(operation.key);
  }
  return keys;
}

/** Runs one check; returns the reason if it refused the batch. */
function refusedBy<S extends SchemaShape>(
  name: string, check: ServerCheck<S>, context: Omit<ServerCheckContext<S>, "reject">
): CommitReason | undefined {
  let refused: CommitReason | undefined, running = true;
  const reject = (detail?: JsonValue): never => {
    if (!running) throw new Error(`Check ${name} called reject() after the check returned`);
    refused = commitReason(name, detail);
    throw new Error(`Check ${name} refused the batch`);
  };
  let result: unknown;
  try {
    result = check.test(Object.freeze({ ...context, reject }));
  } catch (error) {
    if (refused === undefined) throw error;
  } finally {
    running = false;
  }
  // A boolean or a promise would let every batch through: fail instead.
  if (result !== undefined) {
    void Promise.resolve(result).catch(() => {});
    throw new TypeError(`Check ${name} must be synchronous and return nothing; call reject() to refuse the batch`);
  }
  return refused;
}

/** A synchronous authoritative document that resolves and orders client batches. */
export class ServerDocument<S extends SchemaShape> {
  private authoritativeStates: Map<string, CollectionState>;
  private readonly clients: Map<string, ServerReplayEntry<DocumentOperation<S>> | null>;
  private readonly closeListeners = new Set<(clientId: string) => void>();
  private readonly entryListeners = new Set<(entry: ServerLogEntry<S>) => void>();
  private lastClientNumber: number;
  private readonly maxHistory: number;
  private readonly maxClients: number | undefined;
  private readonly allowCustomClientNamespaces: boolean;
  /** Retained commits are `history[historyStart..]`; evicted entries are dropped in amortized batches. */
  private history: ServerCommit<DocumentOperation<S>>[];
  private historyStart = 0;
  /** The `baseSeq` of each retained commit's batch, by server sequence, where it is known. */
  private readonly baseSeqs: Map<number, number>;
  /** What each retained commit's insertions copy, by server sequence, when any do. */
  private readonly copies: Map<number, readonly TextCopy[]>;
  /** The value before each retained commit of each Map key it changed, by server sequence. */
  private readonly mapBefore: Map<number, readonly MapValueBefore[]>;
  /** The first commit whose Map values before it are known: later than history restored without them. */
  private readonly mapBeforeFrom: number;
  private readonly resolve: ServerResolver<S> | undefined;
  private readonly checks: readonly (readonly [name: string, check: ServerCheck<S>])[];
  private readonly actions: ReadonlyMap<string, Action<S>>;
  private readonly onActionError: CreateServerOptions<S>["onActionError"];
  private readonly schema: DocumentSchema<S>;
  private readonly definition: Readonly<S>;
  private readonly version: number | undefined;
  private nextServerSeq = 1;
  private receiving = false;

  static {
    readServerSequence = (server) => server.nextServerSeq - 1;
    hasOpenClient = <Shape extends SchemaShape>(server: ServerDocument<Shape>, clientId: string): boolean =>
      server.clients.has(clientId);
    onClientClosed = <Shape extends SchemaShape>(server: ServerDocument<Shape>, listener: (clientId: string) => void) => {
      server.closeListeners.add(listener);
      return () => { server.closeListeners.delete(listener); };
    };
  }

  constructor(
    schema: DocumentSchema<S>,
    options: CreateServerOptions<S> = {}
  ) {
    this.schema = schema;
    this.definition = schema.definition;
    this.version = schema.version;
    const allowCustomClientNamespaces = options.allowCustomClientNamespaces;
    if (allowCustomClientNamespaces !== undefined && typeof allowCustomClientNamespaces !== "boolean") {
      throw new TypeError("allowCustomClientNamespaces must be a boolean");
    }
    this.allowCustomClientNamespaces = allowCustomClientNamespaces ?? false;
    this.maxClients = options.maxClients === undefined ? undefined : integerOption(options.maxClients, "maxClients", 0);
    const maxHistory = integerOption(options.maxHistory === undefined ? 1000 : options.maxHistory, "maxHistory", 0);
    this.maxHistory = maxHistory;
    const restored =
      options.checkpoint === undefined
        ? undefined
        : restoreServerCheckpoint(schema, options.checkpoint);
    if (this.maxClients !== undefined && restored !== undefined && restored.clients.size > this.maxClients) {
      throw new Error("Checkpoint exceeds maxClients");
    }
    this.authoritativeStates =
      restored?.states ?? initialStates(schema, undefined);
    this.clients = restored?.clients ?? new Map<string, ServerReplayEntry<DocumentOperation<S>> | null>();
    this.lastClientNumber = restored?.lastClientNumber ?? 0;
    this.history =
      maxHistory === 0 ? [] : (restored?.history ?? []).slice(-maxHistory);
    const firstKept = this.history[0]?.serverSeq ?? Infinity;
    this.baseSeqs = new Map([...restored?.baseSeqs ?? []].filter(([serverSeq]) => serverSeq >= firstKept));
    this.copies = new Map([...restored?.copies ?? []].filter(([serverSeq]) => serverSeq >= firstKept));
    this.mapBefore = new Map([...restored?.mapBefore ?? []].filter(([serverSeq]) => serverSeq >= firstKept));
    this.mapBeforeFrom = restored?.mapBeforeFrom ?? 1;
    this.nextServerSeq = restored?.nextServerSeq ?? 1;
    this.resolve = options.resolve;
    this.checks = checkEntries(this.definition, options.checks);
    this.actions = actionEntries(options.actions);
    if (options.onActionError !== undefined && typeof options.onActionError !== "function") {
      throw new TypeError("onActionError must be a function");
    }
    this.onActionError = options.onActionError;
    if (options.log !== undefined) this.applyLog(schema, options.log);
  }

  /** Replays recorded changes, checking that each one follows from the state before it. */
  private applyLog(schema: DocumentSchema<S>, log: readonly ServerLogEntry<S>[]): void {
    if (!Array.isArray(log)) throw new TypeError("log must be an array");
    for (const [index, input] of log.entries()) {
      const entry = decodeServerLogEntry(schema, input);
      const at = `Server log entry ${index}`;
      if (entry.type === "open") {
        if (entry.clientId !== `client-${this.lastClientNumber + 1}`) throw new Error(`${at} opens ${entry.clientId} out of order`);
        this.clients.set(entry.clientId, null);
        this.lastClientNumber++;
      } else if (entry.type === "close") {
        if (!this.clients.delete(entry.clientId)) throw new Error(`${at} closes ${entry.clientId}, which is not open`);
      } else {
        const { commit } = entry;
        if (entry.type === "write") {
          const { clientId } = entry;
          if (clientId !== `client-${this.lastClientNumber + 1}`) throw new Error(`${at} names ${clientId} out of order`);
          this.lastClientNumber++;
        } else {
          const { batch } = entry;
          const previous = this.clients.get(batch.clientId);
          if (previous === undefined) throw new Error(`${at} names ${batch.clientId}, which is not open`);
          if (batch.seq !== (previous?.batch.seq ?? 0) + 1) throw new Error(`${at} skips a batch of ${batch.clientId}`);
        }
        if (commit === null) continue;
        if (commit.serverSeq !== this.nextServerSeq) throw new Error(`${at} has server sequence ${commit.serverSeq}, not ${this.nextServerSeq}`);
        const before = this.authoritativeStates;
        const next = new Map(before);
        applyOperations(next, commit.operations);
        this.authoritativeStates = next;
        if (entry.type === "batch") this.clients.set(entry.batch.clientId, Object.freeze({ batch: entry.batch, commit }));
        this.retain(commit, entry.type === "batch" ? entry.batch.baseSeq : commit.serverSeq - 1, entry.copies ?? [], before,
          entry.type === "batch" ? entry.batch.operations : commit.operations);
        this.nextServerSeq++;
      }
    }
    // Older logs could record a server write as a session that briefly exceeded maxClients.
    if (this.maxClients !== undefined && this.clients.size > this.maxClients) throw new Error("Server log exceeds maxClients");
  }

  /**
   * Subscribes to each change this server makes: a session opened or closed, a new batch processed,
   * or a writer ID allocated by `write()`, with its commit if any. Listeners run synchronously once
   * the change is made; a throw propagates and does not undo it.
   */
  on(event: "entry", listener: (entry: ServerLogEntry<S>) => void): () => void {
    if (event !== "entry") throw new TypeError(`Unknown server event: ${String(event)}`);
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    const subscription = (entry: ServerLogEntry<S>) => { listener(entry); };
    this.entryListeners.add(subscription);
    return () => { this.entryListeners.delete(subscription); };
  }

  private record(entry: ServerLogEntry<S>): void {
    for (const listener of [...this.entryListeners]) listener(entry);
  }

  /** Returns the current authoritative state and its server sequence. */
  snapshot(): DocumentSnapshot<S> {
    return saveSnapshot<S>(this.authoritativeStates, this.nextServerSeq - 1);
  }

  /** Opens a writer session. Disconnecting does not close it. */
  openClient(): string {
    if (this.receiving) throw new Error("Cannot call server.openClient() reentrantly");
    if (this.maxClients !== undefined && this.clients.size >= this.maxClients) {
      throw new Error("Server client capacity exhausted");
    }
    const clientId = this.nextClientId();
    this.clients.set(clientId, null);
    this.lastClientNumber++;
    this.record(Object.freeze({ type: "open", clientId }));
    return clientId;
  }

  private nextClientId(): string {
    if (this.lastClientNumber === Number.MAX_SAFE_INTEGER) {
      throw new Error("Client ID allocation exhausted");
    }
    return `client-${this.lastClientNumber + 1}`;
  }

  /**
   * Makes `edit` to the current state as one trusted batch, which the resolver does not see, and
   * commits it. `edit` runs synchronously, so no other batch lands between what it reads and what it
   * writes. The commit has its own writer ID and does not use a session slot.
   */
  write<T>(
    edit: (state: DocumentState<S>) => T,
    ...mustBeSynchronous: [T] extends [never]
      ? []
      : T extends PromiseLike<unknown>
        ? [never]
        : []
  ): { readonly value: T; readonly commit: ServerCommit<DocumentOperation<S>> | undefined };
  write<T>(edit: (state: DocumentState<S>) => T): { readonly value: T; readonly commit: ServerCommit<DocumentOperation<S>> | undefined } {
    if (this.receiving) throw new Error("Cannot call server.write() reentrantly");
    return this.edit(edit);
  }

  /** Commits `edit` under a writer ID of its own. For an action, the checks run and throw `ActionRefusal`. */
  private edit<T>(
    edit: (state: DocumentState<S>) => T, acting?: { readonly action: BatchAction; readonly user: unknown }
  ): { readonly value: T; readonly commit: ServerCommit<DocumentOperation<S>> | undefined } {
    const clientId = this.nextClientId();
    this.lastClientNumber++;
    this.receiving = true;
    let batch: ClientBatch<DocumentOperation<S>> | undefined;
    let commit: ServerCommit<DocumentOperation<S>> | undefined;
    let copies: readonly TextCopy[] = [];
    try {
      const writer = serverClient(this.schema, clientId, this.authoritativeStates, this.nextServerSeq - 1, false,
        (change) => { batch = change; });
      const value = runTransaction(writer, () => {
        const result = edit(writer.state);
        if (((typeof result === "object" && result !== null) || typeof result === "function") &&
            "then" in result && typeof result.then === "function") {
          void Promise.resolve(result).catch(() => {});
          throw new TypeError("server.write() needs a synchronous edit; nothing was committed");
        }
        return result;
      });
      this.receiving = false;
      if (batch !== undefined) ({ receipt: { commit }, copies } = this.processNewBatch(batch, false, true, acting?.user, acting?.action));
      return Object.freeze({ value, commit });
    } finally {
      this.receiving = false;
      // Save the allocation and commit together, including allocations whose edit did not commit.
      this.record(Object.freeze({ type: "write", clientId, commit: commit ?? null, ...copiesField(copies) }));
    }
  }

  /** Permanently closes this writer session; pending work is caller-owned. */
  closeClient(clientId: string): void {
    if (this.receiving) throw new Error("Cannot call server.closeClient() reentrantly");
    const number = clientNumber(clientId);
    if (number === undefined || number > this.lastClientNumber) {
      throw new TypeError("Unknown client ID");
    }
    if (!this.clients.delete(clientId)) return;
    for (const listener of [...this.closeListeners]) listener(clientId);
    this.record(Object.freeze({ type: "close", clientId }));
  }

  /** Lists open writer sessions in opening order, without copying state or history. */
  listClients(): readonly ServerClientSession[] {
    return Object.freeze([...this.clients].map(([clientId, replay]) => Object.freeze({
      clientId,
      lastSeq: replay?.batch.seq ?? 0,
      lastServerSeq: replay?.commit.serverSeq ?? null,
    })));
  }

  /** Returns the state needed to restore this authoritative server. */
  checkpoint(): ServerCheckpoint<S> {
    return Object.freeze({
      ...formatField([...this.history.slice(this.historyStart),
        ...[...this.clients.values()].flatMap((replay) => replay === null ? [] : [replay.commit])]),
      snapshot: this.snapshot(),
      lastClientNumber: this.lastClientNumber,
      clients: Object.freeze(
        [...this.clients].map(([clientId, replay]) => Object.freeze({ clientId, replay }))
      ),
      history: Object.freeze(this.history.slice(this.historyStart)),
      ...this.historyBaseSeqs(),
      ...this.historyCopies(),
      ...this.historyMapBefore(),
    });
  }

  private historyMapBefore(): Pick<ServerCheckpoint<S>, "historyMapBefore"> {
    const pairs = this.history.slice(this.historyStart).flatMap((commit) => {
      const values = this.mapBefore.get(commit.serverSeq);
      return values === undefined ? [] : [Object.freeze([commit.serverSeq, values] as const)];
    });
    return pairs.length === 0 ? {} : { historyMapBefore: Object.freeze(pairs) };
  }

  private historyCopies(): Pick<ServerCheckpoint<S>, "historyCopies"> {
    const pairs = this.history.slice(this.historyStart).flatMap((commit) => {
      const copies = this.copies.get(commit.serverSeq);
      return copies === undefined ? [] : [Object.freeze([commit.serverSeq, copies] as const)];
    });
    return pairs.length === 0 ? {} : { historyCopies: Object.freeze(pairs) };
  }

  private historyBaseSeqs(): Pick<ServerCheckpoint<S>, "historyBaseSeqs"> {
    const pairs = this.history.slice(this.historyStart).flatMap((commit) => {
      const base = this.baseSeqs.get(commit.serverSeq);
      return base === undefined ? [] : [Object.freeze([commit.serverSeq, base] as const)];
    });
    return pairs.length === 0 ? {} : { historyBaseSeqs: Object.freeze(pairs) };
  }

  /** Other writers' commits after the batch's `baseSeq`, up to `watermark`, or null if unknown. */
  private concurrentWith(
    batch: ClientBatch<DocumentOperation<S>>, watermark: number, states: ReadonlyMap<string, CollectionState>
  ): ConcurrentChanges<S> | null {
    if (batch.baseSeq === undefined) return null;
    const later = this.commitsSince(batch.baseSeq);
    if (later === null) return null;
    // A writer's own earlier batches were on its copy when it made this one.
    return concurrentChanges<S>({
      commits: Object.freeze(later.filter((commit) => commit.serverSeq <= watermark && commit.source.clientId !== batch.clientId)),
      clientId: batch.clientId, baseSeq: batch.baseSeq, states,
      retained: (from) => this.retainedAfter(from, watermark),
      serverSeq: watermark + 1,
      validMapValue: (path, key, value) => {
        const descriptor = Object.hasOwn(this.definition, path) ? this.definition[path] : undefined;
        const payload = descriptor === undefined || !("payload" in descriptor) ? undefined : descriptor.payload;
        if (payload === undefined) return true;
        try {
          checkPayload(payload, value, [path, key]);
          return true;
        } catch (error) {
          if (error instanceof PayloadValidationError) return false;
          throw error;
        }
      },
    });
  }

  /** Retained commits after `from`, or after the oldest retained one, up to `watermark`, with their bases. */
  private retainedAfter(from: number, watermark: number): { readonly from: number; readonly commits: readonly RetainedCommit[] } {
    const first = this.history[this.historyStart];
    if (first === undefined) return { from, commits: [] };
    const start = Math.max(from, first.serverSeq - 1);
    const commits: RetainedCommit[] = [];
    for (let index = this.historyStart + start - first.serverSeq + 1; index < this.history.length; index++) {
      const commit = this.history[index]!;
      if (commit.serverSeq > watermark) break;
      const copies = this.copies.get(commit.serverSeq);
      commits.push({
        commit, baseSeq: this.baseSeqs.get(commit.serverSeq) ?? commit.serverSeq - 1, ...copiesField(copies ?? []),
        ...(commit.serverSeq < this.mapBeforeFrom ? {} : { mapBefore: this.mapBefore.get(commit.serverSeq) ?? noValuesBefore }),
      });
    }
    return { from: start, commits };
  }

  /** Returns every later commit, or null if any required history was evicted. */
  commitsSince(
    serverSeq: number
  ): readonly ServerCommit<DocumentOperation<S>>[] | null {
    const currentSeq = this.nextServerSeq - 1;
    if (!Number.isSafeInteger(serverSeq) || serverSeq < 0 || serverSeq > currentSeq) {
      throw new Error(
        "Catch-up watermark must be a non-negative safe integer no greater than the current server sequence"
      );
    }
    if (serverSeq === currentSeq) return Object.freeze([]);
    const first = this.history[this.historyStart];
    if (first === undefined || serverSeq < first.serverSeq - 1) return null;
    return Object.freeze(this.history.slice(this.historyStart + serverSeq - first.serverSeq + 1));
  }

  /** Appends to retained history in amortized O(1); runs only after the commit is fully applied. */
  private retain(
    commit: ServerCommit<DocumentOperation<S>>, baseSeq: number | undefined, copies: readonly TextCopy[],
    before: ReadonlyMap<string, CollectionState>, sent: readonly Operation[]
  ): void {
    if (this.maxHistory === 0) return;
    this.history.push(commit);
    if (baseSeq !== undefined) this.baseSeqs.set(commit.serverSeq, baseSeq);
    if (copies.length > 0) this.copies.set(commit.serverSeq, copies);
    const mapBefore = mapValuesBefore(before, commit.operations, sent);
    if (mapBefore.length > 0) this.mapBefore.set(commit.serverSeq, mapBefore);
    if (this.history.length - this.historyStart > this.maxHistory) {
      const evicted = this.history[this.historyStart]!.serverSeq;
      this.baseSeqs.delete(evicted);
      this.copies.delete(evicted);
      this.mapBefore.delete(evicted);
      this.historyStart++;
    }
    // Compact once the evicted prefix is at least as long as the retained window.
    if (this.historyStart >= Math.max(this.maxHistory, 1024)) {
      this.history = this.history.slice(this.historyStart);
      this.historyStart = 0;
    }
  }

  /**
   * Resolves the next batch or replays this client's last identical batch. `user` is who sent it, as
   * you authenticated them: required when the document declares a `user`, for the rules to read.
   */
  receive(
    batch: ClientBatch<DocumentOperation<S>>,
    options: { readonly user?: unknown } = {}
  ): ServerReceipt<DocumentOperation<S>> {
    return this.processBatch(batch, false, options.user);
  }

  /**
   * Runs an action on the current state and commits what it did, unless the action or a check refuses
   * it: then `reason` says why. The action need not be one of the server's `actions`, which writers
   * can name. Pass the `user` it acts for when the document declares one. Throws what the action
   * throws, and for arguments or a user that the schemas refuse, with nothing committed.
   */
  act<A extends PayloadSchema, U>(
    action: Action<S, A, U>, args: PayloadOf<A>, ...options: undefined extends U ? [{ readonly user?: U }?] : [{ readonly user: U }]
  ): ServerActionResult<DocumentOperation<S>> {
    if (this.receiving) throw new Error("Cannot call server.act() reentrantly");
    const { name } = action, user: unknown = options[0]?.user;
    const sent: BatchAction = Object.freeze({ name, args: actionArgs(name, action.args, args) });
    checkUser(this.schema, user);
    try {
      const { commit } = this.edit((state) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The action's own schema accepted these arguments.
        runAction(name, action as unknown as Action<S>, state, sent.args, user, commitReason);
      }, { action: sent, user });
      return Object.freeze({ commit, reason: undefined });
    } catch (error) {
      if (!(error instanceof ActionRefusal)) throw error;
      return Object.freeze({ commit: undefined, reason: error.reason });
    }
  }

  /** Rejects a new batch, or replays its original result if already processed. */
  reject(
    batch: ClientBatch<DocumentOperation<S>>
  ): ServerReceipt<DocumentOperation<S>> {
    return this.processBatch(batch, true, undefined);
  }

  private processBatch(
    batch: ClientBatch<DocumentOperation<S>>,
    reject: boolean,
    user: unknown
  ): ServerReceipt<DocumentOperation<S>> {
    const { receipt, copies } = this.processNewBatch(batch, reject, false, user);
    if (!receipt.replayed) {
      const replay = this.clients.get(receipt.commit.source.clientId)!;
      this.record(Object.freeze({
        type: "batch", batch: replay.batch, commit: receipt.commit, ...copiesField(copies), ...formatField([receipt.commit]),
      }));
    }
    return receipt;
  }

  /** The reason of the first check that refuses `batch`, whose resolved `operations` lead to `next`. */
  private refused(
    batch: ClientBatch<DocumentOperation<S>>, operations: readonly Operation[], next: ReadonlyMap<string, CollectionState>, user: unknown
  ): CommitReason | undefined {
    const touched = new Set<string>(operations.map((operation) => operation.path));
    const checks = this.checks.filter(([, check]) => check.paths.some((path) => touched.has(path)));
    if (checks.length === 0) return undefined;
    const current = this.authoritativeStates;
    const context = {
      batch,
      user,
      before: readOnlyState(this.schema, current, this.nextServerSeq - 1),
      after: readOnlyState(this.schema, next, this.nextServerSeq),
      changedKeys: (path: string) => changedKeys(path, operations, current, next),
    };
    for (const [name, check] of checks) {
      const reason = refusedBy(name, check, context);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  /** The action `batch` names, unless the server does not have it or its schema refuses the arguments. */
  private knownAction(batch: ClientBatch<DocumentOperation<S>>): { readonly action: Action<S>; readonly sent: BatchAction } | undefined {
    if (batch.action === undefined) return undefined;
    const { name, args } = batch.action;
    const action = this.actions.get(name);
    if (action === undefined) return undefined;
    try {
      return { action, sent: { name, args: actionArgs(name, action.args, args) } };
    } catch (error) {
      if (error instanceof PayloadValidationError) return undefined;
      throw error;
    }
  }

  /** Runs an action on the current state: its operations, under the writer's IDs where they match, or why it was refused. */
  private rerun(
    batch: ClientBatch<DocumentOperation<S>>, { action, sent }: { readonly action: Action<S>; readonly sent: BatchAction }, user: unknown
  ): { readonly operations: readonly DocumentOperation<S>[]; readonly reason?: CommitReason } {
    let made: readonly DocumentOperation<S>[] = [];
    // The IDs it makes name the commit, so no writer can make them.
    const writer = serverClient(this.schema, `action:${this.nextServerSeq}`, this.authoritativeStates, this.nextServerSeq - 1, false,
      (change) => { made = change.operations; });
    try {
      runTransaction(writer, () => { runAction(sent.name, action, writer.state, sent.args, user, commitReason); });
    } catch (error) {
      if (error instanceof ActionRefusal) return { operations: [], reason: error.reason };
      try { this.onActionError?.(error, batch); } catch { /* Reporting must not stop the writer. */ }
      return { operations: [], reason: commitReason("action_failed", undefined) };
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Replacing IDs keeps every operation's type and path.
    return { operations: reuseSentIds(made, batch.operations) as readonly DocumentOperation<S>[] };
  }

  private processNewBatch(
    batch: ClientBatch<DocumentOperation<S>>,
    reject: boolean,
    trusted: boolean,
    user: unknown,
    serverAction?: BatchAction
  ): { readonly receipt: ServerReceipt<DocumentOperation<S>>; readonly copies: readonly TextCopy[] } {
    if (this.receiving) {
      throw new Error(`Cannot call server.${reject ? "reject" : "receive"}() reentrantly`);
    }

    this.receiving = true;
    try {
      const previous = trusted ? null : this.clients.get(batch.clientId);
      if (previous === undefined) throw new Error("Client session is not open");
      const expectedClientSeq = (previous?.batch.seq ?? 0) + 1;
      if (previous !== null && batch.seq === previous.batch.seq) {
        if (!jsonEquals(batch.operations, previous.batch.operations)) {
          throw new Error(
            `Retry batch differs from the saved batch for ${batch.clientId} sequence ${batch.seq}`
          );
        }
        return { receipt: Object.freeze({ commit: previous.commit, replayed: true }), copies: [] };
      }
      if (batch.seq !== expectedClientSeq) {
        throw new Error(
          `Expected client sequence ${expectedClientSeq} for ${batch.clientId}, received ${batch.seq}`
        );
      }
      if (!Number.isSafeInteger(this.nextServerSeq)) {
        throw new Error("Server sequence exhausted");
      }

      if (!reject && !trusted) checkUser(this.schema, user);
      // A cancelled batch is never applied, so it may come from any version.
      if (!reject && batch.version !== this.version) throw new SchemaVersionError(this.version, batch.version);
      const { baseSeq } = batch;
      if (baseSeq !== undefined && (!Number.isSafeInteger(baseSeq) || baseSeq < 0 || baseSeq >= this.nextServerSeq)) {
        throw new RangeError(`Batch baseSeq must be from 0 to the server's last commit, ${this.nextServerSeq - 1}: ${baseSeq}`);
      }
      const incomingOperations = freezeOperations(batch.operations);
      const ownedBatch: ClientBatch<DocumentOperation<S>> = Object.freeze({
        clientId: batch.clientId,
        seq: batch.seq,
        ...(baseSeq === undefined ? {} : { baseSeq }),
        operations: incomingOperations,
        ...(batch.version === undefined ? {} : { version: batch.version }),
      });
      if (!reject && !this.allowCustomClientNamespaces) {
        assertClientBatchNamespace(ownedBatch, ownedBatch.clientId);
      }
      // What the server saves does not name the action: from here on only the commit counts.
      const named = batch.action ?? serverAction;
      const seenBatch = named === undefined ? ownedBatch : Object.freeze({ ...ownedBatch, action: Object.freeze({ ...named }) });
      const known = reject ? undefined : this.knownAction(batch);
      // A rejected batch is never applied, nor is what an action's writer sent, so the payloads need not be valid.
      if (!reject && known === undefined) checkOperationPayloads(this.definition, incomingOperations);
      const states = this.authoritativeStates;
      const watermark = this.nextServerSeq - 1;
      let snapshot: DocumentSnapshot<S> | undefined;
      let state: DocumentState<S> | undefined;
      let concurrent: ConcurrentChanges<S> | null | undefined;
      let reason: CommitReason | undefined;
      const findConcurrent = () => this.concurrentWith(ownedBatch, watermark, states);
      const schema = this.schema;
      const rerun = known === undefined ? undefined : this.rerun(seenBatch, known, user);
      const resolvedOperations =
        reject
          ? []
          : rerun !== undefined
          ? rerun.operations
          : this.resolve === undefined || trusted
            ? incomingOperations
            : this.resolve(
                Object.freeze({
                  batch: seenBatch,
                  user,
                  // Both capture pre-batch state even if the context is read after later commits.
                  get snapshot(): DocumentSnapshot<S> {
                    return snapshot ??= saveSnapshot<S>(states, watermark);
                  },
                  get state(): DocumentState<S> {
                    return state ??= readOnlyState(schema, states, watermark);
                  },
                  get concurrent(): ConcurrentChanges<S> | null {
                    if (concurrent === undefined) concurrent = findConcurrent();
                    return concurrent;
                  },
                  explain(code: string, detail?: JsonValue): void {
                    if (typeof code !== "string" || code === "") throw new TypeError("explain() needs a non-empty code");
                    reason = commitReason(code, detail);
                  },
                })
              );
      if (!Array.isArray(resolvedOperations)) {
        throw new Error("Server resolver must return an array of operations");
      }

      // Commits keep their format for writers before 0.17: what insertions copy is kept beside them.
      let { operations, copies } = withoutCopies(freezeOperations<DocumentOperation<S>>(resolvedOperations));
      checkOperationPayloads(this.definition, operations);
      let nextAuthoritativeStates = new Map(this.authoritativeStates);
      // A Map update applies to the value the server has. If it no longer applies, or leaves a value
      // its schema rejects, the batch is rejected: a thrown error would stop the writer instead.
      const apply = () => applyOperations(nextAuthoritativeStates, operations) &&
        updatedValuesValid(this.definition, nextAuthoritativeStates, operations);
      let applies: boolean;
      try {
        try {
          applies = apply();
        } catch (error) {
          if (!(error instanceof InvertedMarkError) || trusted) throw error;
          operations = withoutInvertedMarks(this.authoritativeStates, operations);
          nextAuthoritativeStates = new Map(this.authoritativeStates);
          applies = apply();
        }
      } catch (error) {
        // An action's writer sends it even when it no longer fits, and waits for this answer.
        if (batch.action === undefined || !(error instanceof CollectionConflictError)) throw error;
        applies = false;
      }
      const refusal = applies && (!trusted || serverAction !== undefined)
        ? this.refused(seenBatch, operations, nextAuthoritativeStates, user) : undefined;
      // Nobody waits for an answer: nothing is committed, and `act()` returns the reason.
      if (serverAction !== undefined && refusal !== undefined) throw new ActionRefusal(serverAction.name, refusal);
      if (!applies || refusal !== undefined) {
        operations = Object.freeze([]);
        copies = [];
        nextAuthoritativeStates = new Map(this.authoritativeStates);
        // The resolver's reason explained operations that are not committed.
        reason = refusal;
      }
      reason ??= rerun?.reason;
      if (reason !== undefined && !changesBatch(ownedBatch, { operations })) reason = undefined;

      const commit: ServerCommit<DocumentOperation<S>> = Object.freeze({
        serverSeq: this.nextServerSeq,
        source: Object.freeze({ clientId: ownedBatch.clientId, seq: ownedBatch.seq }),
        operations,
        ...reasonField(reason),
      });
      const before = this.authoritativeStates;
      this.authoritativeStates = nextAuthoritativeStates;
      if (!trusted) this.clients.set(ownedBatch.clientId, Object.freeze({ batch: ownedBatch, commit }));
      // Committed as sent: the resolver returned the batch's own operations, and they applied.
      const asSent = resolvedOperations === incomingOperations && operations.length === incomingOperations.length;
      this.retain(commit, ownedBatch.baseSeq, copies, before, asSent ? operations : incomingOperations);
      this.nextServerSeq++;
      return { receipt: Object.freeze({ commit, replayed: false }), copies };
    } finally {
      this.receiving = false;
    }
  }
}

export function createClient<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>,
  options: CreateClientOptions<S, U>
): ClientDocument<S> {
  return new ClientDocument(schema, options);
}

export function createServer<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>,
  options: CreateServerOptions<S, U> = {}
): ServerDocument<S> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The schema checks every user before the rules read it.
  return new ServerDocument(schema, options as CreateServerOptions<S>);
}
