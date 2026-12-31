import type { ElementId } from "articulated";
import { copyJsonValue, jsonArray, jsonEquals, jsonPointer, jsonRecord, type JsonPathSegment } from "./json.ts";
import { decodedCollectionStates, initialStates, replayPending, saveSnapshot } from "./state.ts";
import { PendingReplayError } from "./conflict.ts";
import { localBunchSeq, localBunchSeqReader } from "./namespace.ts";
import { clientNumber } from "./client-id.ts";
import type { Cursor, CursorRange } from "./cursor.ts";

import {
  ListState,
  validatedIdLists,
  type ListSnapshotData,
  type SavedIdRange,
} from "./list.ts";
import type {
  CollectionSchema,
  DocumentSchema,
  JsonValue,
  SchemaShape,
} from "./schema.ts";
import { MapState, mapUpdateFieldConflict, updateChecksOrChanges, type MapOperation, type MapSnapshotData } from "./map.ts";
import { CounterMapState, type CounterMapSnapshotData } from "./counter.ts";
import {
  TextState,
  type EmbedJson,
  type TextCopy,
  type TextCopyRange,
  type TextIdRange,
  type TextSnapshotData,
} from "./text.ts";
import type { TextMark } from "./marks.ts";
import type {
  ClientBatch,
  ClientBatchRef,
  ClientCheckpoint,
  CommitReason,
  DocumentOperation,
  DocumentSnapshot,
  DocumentSnapshotData,
  ServerCheckpoint,
  ServerCommit,
  ServerLogEntry,
} from "./runtime.ts";
import type { BatchAction } from "./actions.ts";

type PathSegment = JsonPathSegment;
type CollectionKind = CollectionSchema["kind"];
type WireRecord = Readonly<Record<string, unknown>>;

/**
 * The newest saved-data format this release reads. Snapshots, checkpoints and server log entries
 * name their format in a top-level `format` field only once they need a newer reader than 0.18;
 * data without one is format 1. Format 2 adds the reasons of commits, and
 * format 3 the actions of a client's pending batches.
 */
export const SAVED_DATA_FORMAT = 3;

/** A reason can survive in an open writer's replay even after its commit leaves history. */
export function formatField(commits: readonly ServerCommit[], clients?: ServerCheckpoint["clients"]): { readonly format?: number } {
  return commits.some((commit) => commit.reason !== undefined) || clients?.some(({ replay }) => replay?.commit.reason !== undefined)
    ? { format: 2 } : {};
}

/** The format as a field, for a client checkpoint with these pending batches: only those with an action need one. */
export function pendingFormatField(batches: readonly ClientBatch[]): { readonly format?: number } {
  return batches.some((batch) => batch.action !== undefined) ? { format: 3 } : {};
}

/**
 * An invalid value encountered while decoding parsed wire JSON. Saved data whose `format` is newer
 * than `SAVED_DATA_FORMAT` has `code: "newer_format"` and that `format`: a newer release saved it,
 * and an app can ask the user to update rather than report it as corrupt.
 */
export class WireDecodeError extends Error {
  readonly path: string;
  readonly code?: "newer_format";
  readonly format?: number;

  constructor(path: string, message: string, newerFormat?: number) {
    super(`Invalid wire value at ${path}: ${message}`);
    this.name = "WireDecodeError";
    this.path = path;
    if (newerFormat !== undefined) {
      this.code = "newer_format";
      this.format = newerFormat;
    }
  }
}

function fail(path: readonly PathSegment[], message: string): never {
  throw new WireDecodeError(jsonPointer(path), message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function decodeRecord(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): WireRecord {
  return jsonRecord(input, path, name, fail);
}

function requireExactFields(
  record: WireRecord,
  path: readonly PathSegment[],
  fields: readonly string[]
): void {
  const allowed = new Set(fields);
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) {
      fail([...path, field], "field is required");
    }
  }
  for (const field of Object.keys(record)) {
    if (!allowed.has(field)) {
      fail([...path, field], "field is not allowed");
    }
  }
}

/** Requires `required` fields, allows `optional` ones, and refuses any other. */
function requireFields(
  record: WireRecord,
  path: readonly PathSegment[],
  required: readonly string[],
  optional: readonly string[]
): void {
  for (const field of required) {
    if (!Object.hasOwn(record, field)) fail([...path, field], "field is required");
  }
  const allowed = new Set([...required, ...optional]);
  for (const field of Object.keys(record)) {
    if (!allowed.has(field)) fail([...path, field], "field is not allowed");
  }
}

/**
 * Refuses saved data in a newer format, before any other check: newer data may hold fields and
 * values this release does not know, and those would otherwise be reported as invalid.
 */
function checkFormat(record: WireRecord): void {
  if (!Object.hasOwn(record, "format")) return;
  const format = decodeSafeInteger(record.format, ["format"], "Saved data format", 1);
  if (format > SAVED_DATA_FORMAT) {
    throw new WireDecodeError("/format", `format ${format} was saved by a newer release; this release reads format ${SAVED_DATA_FORMAT} and older`, format);
  }
}

/** An own-property object of JSON values, keyed by field name. */
function decodeFieldValues(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): Readonly<Record<string, JsonValue>> {
  const record = decodeRecord(input, path, name);
  // fromEntries defines own properties, so "__proto__" stays an ordinary field.
  return Object.freeze(Object.fromEntries(Object.keys(record).map((field) => [field, decodeJsonValue(record[field], [...path, field])])));
}

/** A non-empty array of distinct field names. */
function decodeFieldNames(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): readonly string[] {
  const names = decodeDenseArray(input, path, name).map((field, index) => decodeString(field, [...path, index], "Field name"));
  if (names.length === 0) fail(path, `${name} must not be empty`);
  if (new Set(names).size !== names.length) fail(path, `${name} must not repeat a field`);
  return Object.freeze(names);
}

function decodeDenseArray(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): readonly unknown[] {
  return jsonArray(input, path, name, fail);
}

function decodeString(
  input: unknown,
  path: readonly PathSegment[],
  name: string,
  nonEmpty = false
): string {
  if (typeof input !== "string") fail(path, `${name} must be a string`);
  if (nonEmpty && input.length === 0) fail(path, `${name} must not be empty`);
  return input;
}

function decodeBoolean(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): boolean {
  if (typeof input !== "boolean") fail(path, `${name} must be a boolean`);
  return input;
}

function decodeSafeInteger(
  input: unknown,
  path: readonly PathSegment[],
  name: string,
  minimum: number
): number {
  if (
    typeof input !== "number" ||
    !Number.isSafeInteger(input) ||
    input < minimum
  ) {
    fail(
      path,
      `${name} must be a safe integer greater than or equal to ${minimum}`
    );
  }
  return input;
}

function assertSafeRangeEnd(
  start: number,
  count: number,
  path: readonly PathSegment[]
): void {
  if (start > Number.MAX_SAFE_INTEGER - count + 1) {
    fail(path, "range end must be a safe integer");
  }
}

function decodeJsonValue(
  input: unknown,
  path: readonly PathSegment[]
): JsonValue {
  return copyJsonValue(input, path, fail);
}

function decodeElementId(
  input: unknown,
  path: readonly PathSegment[]
): Readonly<ElementId> {
  const record = decodeRecord(input, path, "ElementId");
  requireExactFields(record, path, ["bunchId", "counter"]);
  return Object.freeze({
    bunchId: decodeString(
      record.bunchId,
      [...path, "bunchId"],
      "ElementId bunchId",
      true
    ),
    counter: decodeSafeInteger(
      record.counter,
      [...path, "counter"],
      "ElementId counter",
      0
    ),
  });
}

function decodeOptionalElementId(
  input: unknown,
  path: readonly PathSegment[]
): Readonly<ElementId> | null {
  return input === null ? null : decodeElementId(input, path);
}

function decodeTextRange(
  input: unknown,
  path: readonly PathSegment[]
): TextIdRange {
  const record = decodeRecord(input, path, "Text id range");
  requireExactFields(record, path, ["start", "count"]);
  const start = decodeElementId(record.start, [...path, "start"]);
  const count = decodeSafeInteger(
    record.count,
    [...path, "count"],
    "Text id range count",
    1
  );
  assertSafeRangeEnd(start.counter, count, [...path, "count"]);
  return Object.freeze({ start, count });
}

/** The elements an insertion of `length` elements copies: ranges in order, apart, within it. */
function decodeTextCopyOf(
  input: unknown,
  path: readonly PathSegment[],
  length: number
): readonly TextCopyRange[] {
  const inputs = decodeDenseArray(input, path, "Text copyOf");
  if (inputs.length === 0) fail(path, "Text copyOf must not be empty");
  let end = 0;
  return Object.freeze(inputs.map((inputRange, index) => {
    const rangePath = [...path, index];
    const record = decodeRecord(inputRange, rangePath, "Text copy range");
    requireExactFields(record, rangePath, ["offset", "start", "count"]);
    const offset = decodeSafeInteger(record.offset, [...rangePath, "offset"], "Text copy offset", 0);
    if (offset < end) fail([...rangePath, "offset"], "Text copy offsets must increase without overlapping");
    const start = decodeOptionalElementId(record.start, [...rangePath, "start"]);
    const count = decodeSafeInteger(record.count, [...rangePath, "count"], "Text copy count", 1);
    if (count > length - offset) fail([...rangePath, "count"], "Text copy range must lie within the insertion");
    if (start === null && count !== 1) fail([...rangePath, "count"], "Text copy of the text start must have a count of 1");
    if (start !== null) assertSafeRangeEnd(start.counter, count, [...rangePath, "count"]);
    end = offset + count;
    return Object.freeze({ offset, start, count });
  }));
}

/** `copyOf` as a field to spread, when present. */
function decodeOptionalTextCopyOf(
  record: WireRecord,
  path: readonly PathSegment[],
  length: number
): { readonly copyOf?: readonly TextCopyRange[] } {
  return record.copyOf === undefined ? {} : { copyOf: decodeTextCopyOf(record.copyOf, [...path, "copyOf"], length) };
}

function descriptorForPath<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  pathValue: unknown,
  path: readonly PathSegment[]
): { readonly path: string; readonly kind: CollectionKind; readonly descriptor: CollectionSchema } {
  const operationPath = decodeString(pathValue, path, "Operation path", true);
  if (!Object.hasOwn(schema.definition, operationPath)) {
    fail(path, `unknown document path: ${operationPath}`);
  }
  const descriptor = schema.definition[operationPath]!;
  return { path: operationPath, kind: descriptor.kind, descriptor };
}

function decodeCursorAt(input: unknown, path: readonly PathSegment[]): Cursor {
  const record = decodeRecord(input, path, "Cursor");
  requireExactFields(record, path, ["anchor", "bind"]);
  const bind = decodeString(record.bind, [...path, "bind"], "Cursor bind");
  if (bind !== "left" && bind !== "right") fail([...path, "bind"], `Cursor bind must be "left" or "right"`);
  return Object.freeze({ anchor: decodeOptionalElementId(record.anchor, [...path, "anchor"]), bind });
}

/** A paragraph attribute key, which must be one of the Text's block attributes. */
function decodeBlockKey(input: unknown, descriptor: CollectionSchema, path: readonly PathSegment[]): string {
  const key = decodeString(input, path, "Block attribute key", true);
  const blocks = descriptor.kind === "text" ? descriptor.blocks ?? {} : {};
  if (!Object.hasOwn(blocks, key)) fail(path, `unknown block attribute key: ${key}`);
  return key;
}

function decodeEmbedKey(input: unknown, descriptor: CollectionSchema, path: readonly PathSegment[]): string {
  const key = decodeString(input, path, "Embed key", true);
  const embeds = descriptor.kind === "text" ? descriptor.embeds ?? {} : {};
  if (!Object.hasOwn(embeds, key)) fail(path, `unknown embed key: ${key}`);
  return key;
}

function decodeEmbedValue(input: unknown, path: readonly PathSegment[]): EmbedJson {
  const value = decodeJsonValue(input, path);
  if (value === null) fail(path, "Embed values must not be null");
  return value;
}

/** The fields of a mark, for an operation or a snapshot; the key must be one of the Text's marks. */
function decodeMarkFields(
  record: WireRecord, descriptor: CollectionSchema, path: readonly PathSegment[]
): TextMark {
  const key = decodeString(record.key, [...path, "key"], "Mark key", true);
  const marks = descriptor.kind === "text" ? descriptor.marks ?? {} : {};
  if (!Object.hasOwn(marks, key)) fail([...path, "key"], `unknown mark key: ${key}`);
  return Object.freeze({
    start: decodeCursorAt(record.start, [...path, "start"]),
    end: decodeCursorAt(record.end, [...path, "end"]),
    key,
    value: record.value === null ? null : decodeJsonValue(record.value, [...path, "value"]),
  });
}

function requireKind(
  actual: CollectionKind,
  expected: CollectionKind,
  path: readonly PathSegment[]
): void {
  if (actual !== expected) {
    fail(path, `operation requires a ${expected} document path`);
  }
}

function decodeOperation<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[]
): DocumentOperation<S> {
  const record = decodeRecord(input, path, "Operation");
  if (!Object.hasOwn(record, "type")) fail([...path, "type"], "field is required");
  if (!Object.hasOwn(record, "path")) fail([...path, "path"], "field is required");

  const type = decodeString(record.type, [...path, "type"], "Operation type");
  const descriptor = descriptorForPath(schema, record.path, [...path, "path"]);

  switch (type) {
    case "value/set": {
      requireExactFields(record, path, ["type", "path", "value"]);
      requireKind(descriptor.kind, "value", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        value: decodeJsonValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "list/insert": {
      requireExactFields(record, path, [
        "type",
        "path",
        "before",
        "id",
        "value",
      ]);
      requireKind(descriptor.kind, "list", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        before: decodeOptionalElementId(record.before, [...path, "before"]),
        id: decodeElementId(record.id, [...path, "id"]),
        value: decodeJsonValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "list/set": {
      requireExactFields(record, path, ["type", "path", "id", "value"]);
      requireKind(descriptor.kind, "list", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        id: decodeElementId(record.id, [...path, "id"]),
        value: decodeJsonValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "list/move": {
      requireExactFields(record, path, ["type", "path", "id", "before", "position"]);
      requireKind(descriptor.kind, "list", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        id: decodeElementId(record.id, [...path, "id"]),
        before: decodeOptionalElementId(record.before, [...path, "before"]),
        position: decodeElementId(record.position, [...path, "position"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; moves carry no payload.
    }
    case "list/delete": {
      requireExactFields(record, path, ["type", "path", "id"]);
      requireKind(descriptor.kind, "list", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        id: decodeElementId(record.id, [...path, "id"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "text/insert": {
      requireFields(record, path, ["type", "path", "before", "id", "value"], ["copyOf"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      const id = decodeElementId(record.id, [...path, "id"]);
      const value = decodeString(
        record.value,
        [...path, "value"],
        "Text insert value",
        true
      );
      // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
      const length = [...value].length;
      assertSafeRangeEnd(id.counter, length, [...path, "id", "counter"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        before: decodeOptionalElementId(record.before, [...path, "before"]),
        id,
        value,
        ...decodeOptionalTextCopyOf(record, path, length),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "text/delete": {
      requireExactFields(record, path, ["type", "path", "ranges"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      const inputRanges = decodeDenseArray(
        record.ranges,
        [...path, "ranges"],
        "Text delete ranges"
      );
      if (inputRanges.length === 0) {
        fail([...path, "ranges"], "Text delete ranges must not be empty");
      }
      const ranges = Object.freeze(
        inputRanges.map((range, index) =>
          decodeTextRange(range, [...path, "ranges", index])
        )
      );
      return Object.freeze({
        type,
        path: descriptor.path,
        ranges,
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "text/mark": {
      requireExactFields(record, path, ["type", "path", "start", "end", "key", "value"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        ...decodeMarkFields(record, descriptor.descriptor, path),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path, collection kind and mark key were checked above.
    }
    case "text/block": {
      requireExactFields(record, path, ["type", "path", "id", "key", "value"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        id: decodeOptionalElementId(record.id, [...path, "id"]),
        key: decodeBlockKey(record.key, descriptor.descriptor, [...path, "key"]),
        value: record.value === null ? null : decodeJsonValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path, collection kind and block key were checked above.
    }
    case "text/embed": {
      requireFields(record, path, ["type", "path", "before", "id", "key", "value"], ["copyOf"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        before: decodeOptionalElementId(record.before, [...path, "before"]),
        id: decodeElementId(record.id, [...path, "id"]),
        key: decodeEmbedKey(record.key, descriptor.descriptor, [...path, "key"]),
        value: decodeEmbedValue(record.value, [...path, "value"]),
        ...decodeOptionalTextCopyOf(record, path, 1),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path, collection kind and embed key were checked above.
    }
    case "text/set": {
      requireExactFields(record, path, ["type", "path", "id", "key", "value"]);
      requireKind(descriptor.kind, "text", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        id: decodeElementId(record.id, [...path, "id"]),
        key: decodeEmbedKey(record.key, descriptor.descriptor, [...path, "key"]),
        value: decodeEmbedValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path, collection kind and embed key were checked above.
    }
    case "map/set": {
      requireExactFields(record, path, ["type", "path", "key", "value"]);
      requireKind(descriptor.kind, "map", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        key: decodeString(record.key, [...path, "key"], "Map key"),
        value: decodeJsonValue(record.value, [...path, "value"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; business payload T remains the caller’s responsibility.
    }
    case "map/delete": {
      requireExactFields(record, path, ["type", "path", "key"]);
      requireKind(descriptor.kind, "map", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        key: decodeString(record.key, [...path, "key"], "Map key"),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; map operations carry no IDs.
    }
    case "map/update": {
      requireFields(record, path, ["type", "path", "key", "fields"], ["remove", "expect", "expectMissing"]);
      requireKind(descriptor.kind, "map", [...path, "path"]);
      const fields = decodeFieldValues(record.fields, [...path, "fields"], "Update fields");
      const remove = record.remove === undefined ? undefined : decodeFieldNames(record.remove, [...path, "remove"], "Removed fields");
      const expect = record.expect === undefined ? undefined : decodeFieldValues(record.expect, [...path, "expect"], "Expected fields");
      const expectMissing = record.expectMissing === undefined
        ? undefined : decodeFieldNames(record.expectMissing, [...path, "expectMissing"], "Missing fields");
      const conflict = mapUpdateFieldConflict(fields, remove, expect, expectMissing);
      if (conflict !== undefined) fail([...path, conflict.field], conflict.message);
      const operation = Object.freeze({
        type,
        path: descriptor.path,
        key: decodeString(record.key, [...path, "key"], "Map key"),
        fields,
        ...(remove === undefined ? {} : { remove }),
        ...(expect === undefined ? {} : { expect }),
        ...(expectMissing === undefined ? {} : { expectMissing }),
      });
      if (!updateChecksOrChanges(operation)) fail([...path, "fields"], "an update must change or expect a field");
      return operation as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; the merged value is checked where it is applied.
    }
    case "counter/add": {
      requireExactFields(record, path, ["type", "path", "delta"]);
      requireKind(descriptor.kind, "counter", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        delta: decodeDelta(record.delta, [...path, "delta"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; counters carry only a delta.
    }
    case "counterMap/add": {
      requireExactFields(record, path, ["type", "path", "key", "delta"]);
      requireKind(descriptor.kind, "counterMap", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        key: decodeString(record.key, [...path, "key"], "Counter key"),
        delta: decodeDelta(record.delta, [...path, "delta"]),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; counters carry only a key and delta.
    }
    case "counterMap/delete": {
      requireExactFields(record, path, ["type", "path", "key"]);
      requireKind(descriptor.kind, "counterMap", [...path, "path"]);
      return Object.freeze({
        type,
        path: descriptor.path,
        key: decodeString(record.key, [...path, "key"], "Counter key"),
      }) as DocumentOperation<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Path and collection kind were checked above; counters carry only a key.
    }
    default:
      return fail([...path, "type"], `unknown operation type: ${type}`);
  }
}

/** A counter delta: a nonzero safe integer, since adding 0 is never recorded. */
function decodeDelta(input: unknown, path: readonly PathSegment[]): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input === 0) {
    fail(path, "Counter delta must be a nonzero safe integer");
  }
  return input;
}

function decodeOperations<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[],
  allowEmpty: boolean
): readonly DocumentOperation<S>[] {
  const operations = decodeDenseArray(input, path, "Operations");
  if (!allowEmpty && operations.length === 0) {
    fail(path, "Client batch operations must not be empty");
  }
  return Object.freeze(
    operations.map((operation, index) =>
      decodeOperation(schema, operation, [...path, index])
    )
  );
}

function decodeBatchRef(
  input: unknown,
  path: readonly PathSegment[],
  name: string
): ClientBatchRef {
  const record = decodeRecord(input, path, name);
  requireExactFields(record, path, ["clientId", "seq"]);
  return Object.freeze({
    clientId: decodeString(
      record.clientId,
      [...path, "clientId"],
      `${name} clientId`,
      true
    ),
    seq: decodeSafeInteger(record.seq, [...path, "seq"], `${name} sequence`, 1),
  });
}

function decodeSavedIdRange(
  input: unknown,
  path: readonly PathSegment[]
): SavedIdRange {
  const record = decodeRecord(input, path, "Saved id range");
  requireExactFields(record, path, [
    "bunchId",
    "startCounter",
    "count",
    "isDeleted",
  ]);
  const startCounter = decodeSafeInteger(
    record.startCounter,
    [...path, "startCounter"],
    "Saved id range startCounter",
    0
  );
  const count = decodeSafeInteger(
    record.count,
    [...path, "count"],
    "Saved id range count",
    1
  );
  assertSafeRangeEnd(startCounter, count, [...path, "count"]);
  return Object.freeze({
    bunchId: decodeString(
      record.bunchId,
      [...path, "bunchId"],
      "Saved id range bunchId",
      true
    ),
    startCounter,
    count,
    isDeleted: decodeBoolean(
      record.isDeleted,
      [...path, "isDeleted"],
      "Saved id range isDeleted"
    ),
  });
}

const SAVED_ID_RANGE_FIELDS = ["bunchId", "startCounter", "count", "isDeleted"] as const;

/**
 * The saved id range `input` holds, when it passes every check `decodeSavedIdRange` makes, without
 * building paths: a plain object whose own keys are exactly the four fields, each an enumerable
 * data property. Otherwise undefined.
 */
function validSavedIdRange(input: unknown): SavedIdRange | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  if (Reflect.ownKeys(input).length !== SAVED_ID_RANGE_FIELDS.length) return undefined;
  // Read each field once, from its descriptor, and keep the values checked: reading `input` again
  // could give others.
  const values: unknown[] = [];
  for (const field of SAVED_ID_RANGE_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    values.push(descriptor.value);
  }
  const [bunchId, startCounter, count, isDeleted] = values;
  return typeof bunchId === "string" && bunchId.length > 0 &&
    typeof startCounter === "number" && Number.isSafeInteger(startCounter) && startCounter >= 0 &&
    typeof count === "number" && Number.isSafeInteger(count) && count >= 1 &&
    startCounter <= Number.MAX_SAFE_INTEGER - count + 1 &&
    typeof isDeleted === "boolean"
    ? Object.freeze({ bunchId, startCounter, count, isDeleted })
    : undefined;
}

function decodeSavedIdList(
  input: unknown,
  path: readonly PathSegment[]
): readonly SavedIdRange[] {
  const inputRanges = decodeDenseArray(input, path, "Saved id list");
  // Most ranges are valid: check them without allocating paths, and let the full decoder report the
  // first invalid one with its path.
  const ranges = inputRanges.map((range, index) => validSavedIdRange(range) ?? decodeSavedIdRange(range, [...path, index]));

  // Ranges of one bunch must not overlap. Most bunches have one range, so only repeated bunches
  // keep a list of their ranges' indices.
  const first = new Map<string, number>();
  const repeated = new Map<string, number[]>();
  for (let index = 0; index < ranges.length; index++) {
    const { bunchId } = ranges[index]!;
    const earlier = first.get(bunchId);
    if (earlier === undefined) { first.set(bunchId, index); continue; }
    const indices = repeated.get(bunchId);
    if (indices === undefined) repeated.set(bunchId, [earlier, index]);
    else indices.push(index);
  }
  for (const indices of repeated.values()) {
    indices.sort((left, right) => ranges[left]!.startCounter - ranges[right]!.startCounter);
    for (let index = 1; index < indices.length; index++) {
      const previous = ranges[indices[index - 1]!]!;
      if (ranges[indices[index]!]!.startCounter <= previous.startCounter + previous.count - 1) {
        fail([...path, indices[index]!, "startCounter"], "saved id ranges must not overlap");
      }
    }
  }

  const decoded = Object.freeze(ranges);
  validatedIdLists.add(decoded);
  return decoded;
}

function validateSnapshotCollection(
  kind: "list" | "text",
  snapshot: ListSnapshotData | TextSnapshotData,
  path: readonly PathSegment[]
): void {
  try {
    if (kind === "list") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The caller constructs this snapshot for the selected collection kind, then hydration validates it.
      decodedCollectionStates.set(snapshot, ListState.load(snapshot as ListSnapshotData));
    } else {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The caller constructs this snapshot for the selected collection kind, then hydration validates it.
      decodedCollectionStates.set(snapshot, TextState.load(snapshot as TextSnapshotData,
        (boundaryPath, message) => fail([...path, "surrogateBoundaries", ...boundaryPath], message)));
    }
  } catch (error) {
    if (error instanceof WireDecodeError) throw error;
    fail(path, `invalid ${kind} snapshot: ${errorMessage(error)}`);
  }
}

function decodeSnapshotCollection(
  descriptor: CollectionSchema,
  input: unknown,
  path: readonly PathSegment[]
): JsonValue | ListSnapshotData | TextSnapshotData | MapSnapshotData | CounterMapSnapshotData {
  const { kind } = descriptor;
  if (kind === "value") return decodeJsonValue(input, path);
  if (kind === "counter") return decodeSafeInteger(input, path, "Counter", Number.MIN_SAFE_INTEGER);
  if (kind === "counterMap") {
    const record = decodeRecord(input, path, "counterMap snapshot");
    const snapshot: CounterMapSnapshotData = Object.freeze(Object.fromEntries(Object.keys(record).map((key) =>
      [key, decodeDelta(record[key], [...path, key])])));
    decodedCollectionStates.set(snapshot, CounterMapState.load(snapshot));
    return snapshot;
  }
  if (kind === "map") {
    const record = decodeRecord(input, path, "map snapshot");
    // fromEntries defines own properties, so "__proto__" stays an ordinary key.
    const snapshot: MapSnapshotData = Object.freeze(Object.fromEntries(Object.keys(record).map((key) =>
      [key, decodeJsonValue(record[key], [...path, key])])));
    decodedCollectionStates.set(snapshot, MapState.load(snapshot));
    return snapshot;
  }

  const record = decodeRecord(input, path, `${kind} snapshot`);
  if (kind === "list") {
    const hasMoves = Object.hasOwn(record, "moves");
    requireExactFields(record, path, hasMoves ? ["idList", "values", "moves"] : ["idList", "values"]);
    const inputValues = decodeDenseArray(
      record.values,
      [...path, "values"],
      "List snapshot values"
    );
    const moves = hasMoves ? Object.freeze(decodeDenseArray(record.moves, [...path, "moves"], "List snapshot moves")
      .map((entry, index) => {
        const entryPath = [...path, "moves", index];
        const move = decodeRecord(entry, entryPath, "List snapshot move");
        requireExactFields(move, entryPath, ["id", "position"]);
        return Object.freeze({
          id: decodeElementId(move.id, [...entryPath, "id"]),
          position: decodeElementId(move.position, [...entryPath, "position"]),
        });
      })) : undefined;
    const snapshot: ListSnapshotData = Object.freeze({
      idList: decodeSavedIdList(record.idList, [...path, "idList"]),
      values: Object.freeze(
        inputValues.map((value, index) =>
          decodeJsonValue(value, [...path, "values", index])
        )
      ),
      ...(moves === undefined ? {} : { moves }),
    });
    validateSnapshotCollection(kind, snapshot, path);
    return snapshot;
  }

  const hasBoundaries = Object.hasOwn(record, "surrogateBoundaries");
  const hasMarks = Object.hasOwn(record, "marks"), hasBlocks = Object.hasOwn(record, "blocks");
  const hasEmbeds = Object.hasOwn(record, "embeds");
  requireExactFields(record, path, ["idList", "value",
    ...(hasBoundaries ? ["surrogateBoundaries"] : []), ...(hasMarks ? ["marks"] : []), ...(hasBlocks ? ["blocks"] : []),
    ...(hasEmbeds ? ["embeds"] : [])]);
  const embeds = hasEmbeds ? Object.freeze(decodeDenseArray(record.embeds, [...path, "embeds"], "Text snapshot embeds")
    .map((entry, index) => {
      const embedPath = [...path, "embeds", index];
      const embed = decodeRecord(entry, embedPath, "Text snapshot embed");
      requireExactFields(embed, embedPath, ["id", "key", "value"]);
      return Object.freeze({
        id: decodeElementId(embed.id, [...embedPath, "id"]),
        key: decodeEmbedKey(embed.key, descriptor, [...embedPath, "key"]),
        value: decodeEmbedValue(embed.value, [...embedPath, "value"]),
      });
    })) : undefined;
  const blocks = hasBlocks ? Object.freeze(decodeDenseArray(record.blocks, [...path, "blocks"], "Text snapshot blocks")
    .map((entry, index) => {
      const blockPath = [...path, "blocks", index];
      const block = decodeRecord(entry, blockPath, "Text snapshot block");
      requireExactFields(block, blockPath, ["id", "attributes"]);
      const attributes = decodeRecord(block.attributes, [...blockPath, "attributes"], "Block attributes");
      const names = Object.keys(attributes);
      if (names.length === 0) fail([...blockPath, "attributes"], "Block attributes must not be empty");
      return Object.freeze({
        id: decodeOptionalElementId(block.id, [...blockPath, "id"]),
        attributes: Object.freeze(Object.fromEntries(names.map((name) => {
          decodeBlockKey(name, descriptor, [...blockPath, "attributes", name]);
          if (attributes[name] === null) fail([...blockPath, "attributes", name], "Block attribute values must not be null");
          return [name, decodeJsonValue(attributes[name], [...blockPath, "attributes", name])];
        }))),
      });
    })) : undefined;
  const marks = hasMarks ? Object.freeze(decodeDenseArray(record.marks, [...path, "marks"], "Text snapshot marks")
    .map((entry, index) => {
      const markPath = [...path, "marks", index];
      const mark = decodeRecord(entry, markPath, "Text snapshot mark");
      requireExactFields(mark, markPath, ["start", "end", "key", "value"]);
      return decodeMarkFields(mark, descriptor, markPath);
    })) : undefined;
  const boundaries = hasBoundaries ? Object.freeze(decodeDenseArray(record.surrogateBoundaries,
    [...path, "surrogateBoundaries"], "Text snapshot surrogateBoundaries").map((offset, index) =>
      decodeSafeInteger(offset, [...path, "surrogateBoundaries", index], "Surrogate boundary", 1))) : undefined;
  const snapshot: TextSnapshotData = Object.freeze({
    idList: decodeSavedIdList(record.idList, [...path, "idList"]),
    value: decodeString(
      record.value,
      [...path, "value"],
      "Text snapshot value"
    ),
    ...(boundaries === undefined ? {} : { surrogateBoundaries: boundaries }),
    ...(marks === undefined ? {} : { marks }),
    ...(blocks === undefined ? {} : { blocks }),
    ...(embeds === undefined ? {} : { embeds }),
  });
  validateSnapshotCollection(kind, snapshot, path);
  return snapshot;
}

/** Decodes a parsed Text or List cursor, such as one received over an application presence channel. */
export function decodeCursor(input: unknown): Cursor {
  return decodeCursorAt(input, []);
}

/** Decodes a parsed cursor range, such as one an application stored with a comment. */
export function decodeCursorRange(input: unknown): CursorRange {
  const record = decodeRecord(input, [], "Cursor range");
  requireExactFields(record, [], ["from", "to"]);
  return Object.freeze({ from: decodeCursorAt(record.from, ["from"]), to: decodeCursorAt(record.to, ["to"]) });
}

/** Decodes a parsed client batch before passing it to server.receive(). */
export function decodeClientBatch<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): ClientBatch<DocumentOperation<S>> {
  return decodeClientBatchAt(schema, input, [], true);
}

/** `withAction` where a batch may name one: as its writer sends and saves it, not in the server's saved data. */
function decodeClientBatchAt<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[],
  withAction = false
): ClientBatch<DocumentOperation<S>> {
  const record = decodeRecord(input, path, "Client batch");
  const hasVersion = Object.hasOwn(record, "version");
  requireFields(record, path, ["clientId", "seq", "operations", "baseSeq"], ["version", ...(withAction ? ["action"] : [])]);
  return Object.freeze({
    clientId: decodeString(
      record.clientId, [...path, "clientId"], "Client id", true
    ),
    seq: decodeSafeInteger(record.seq, [...path, "seq"], "Client sequence", 1),
    baseSeq: decodeSafeInteger(record.baseSeq, [...path, "baseSeq"], "Base server sequence", 0),
    operations: decodeOperations(
      schema, record.operations, [...path, "operations"], false
    ),
    ...(hasVersion ? { version: decodeSafeInteger(record.version, [...path, "version"], "Schema version", 1) } : {}),
    ...(Object.hasOwn(record, "action") ? { action: decodeBatchAction(record.action, [...path, "action"]) } : {}),
  });
}

function decodeBatchAction(input: unknown, path: readonly PathSegment[]): BatchAction {
  const record = decodeRecord(input, path, "Batch action");
  requireExactFields(record, path, ["name", "args"]);
  return Object.freeze({
    name: decodeString(record.name, [...path, "name"], "Action name", true),
    args: decodeJsonValue(record.args, [...path, "args"]),
  });
}

/** Decodes a parsed server commit before passing it to client.receive(). */
export function decodeServerCommit<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): ServerCommit<DocumentOperation<S>> {
  return decodeServerCommitAt(schema, input, []);
}

function decodeServerCommitAt<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[]
): ServerCommit<DocumentOperation<S>> {
  const record = decodeRecord(input, path, "Server commit");
  requireFields(record, path, ["serverSeq", "source", "operations"], ["reason"]);
  return Object.freeze({
    serverSeq: decodeSafeInteger(
      record.serverSeq,
      [...path, "serverSeq"],
      "Server sequence",
      1
    ),
    source: decodeBatchRef(record.source, [...path, "source"], "Commit source"),
    operations: decodeOperations(
      schema, record.operations, [...path, "operations"], true
    ),
    ...(record.reason === undefined ? {} : { reason: decodeCommitReason(record.reason, [...path, "reason"]) }),
  });
}

function decodeCommitReason(input: unknown, path: readonly PathSegment[]): CommitReason {
  const record = decodeRecord(input, path, "Commit reason");
  requireFields(record, path, ["code"], ["detail"]);
  return Object.freeze({
    code: decodeString(record.code, [...path, "code"], "Reason code", true),
    ...(record.detail === undefined ? {} : { detail: copyJsonValue(record.detail, [...path, "detail"], fail) }),
  });
}

/**
 * The document paths that saved snapshot data lacks: collections the schema gained since. Data with
 * none of the schema's paths is no older version of the document, so it fails instead.
 */
function addedPaths(schemaPaths: readonly string[], data: WireRecord, path: readonly PathSegment[]): readonly string[] {
  const added = schemaPaths.filter((documentPath) => !Object.hasOwn(data, documentPath));
  if (added.length > 0 && added.length === schemaPaths.length) fail([...path, added[0]!], "field is required");
  return added;
}

/** The collections of the schema that a decoded checkpoint's own snapshot lacked. */
function addedSince(schema: DocumentSchema<SchemaShape>, checkpoint: WireRecord): ReadonlySet<string> {
  const { data } = checkpoint.snapshot as { readonly data: object }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- decodeSnapshotAt accepted it.
  return new Set(Object.keys(schema.definition).filter((path) => !Object.hasOwn(data, path)));
}

/** A checkpoint whose snapshot lacks a collection holds no change to it, or the snapshot is incomplete. */
function requireUnchanged(added: ReadonlySet<string>, operations: readonly { readonly path: string }[], path: readonly PathSegment[]): void {
  if (added.size === 0) return;
  for (const [index, operation] of operations.entries()) {
    if (added.has(operation.path)) fail([...path, "operations", index, "path"], "names a collection that the snapshot lacks");
  }
}

function decodeSnapshotAt<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[]
): DocumentSnapshot<S> {
  const record = decodeRecord(input, path, "Document snapshot");
  // Only saved data names a format, at its top level: a snapshot inside a checkpoint has none.
  if (path.length === 0) checkFormat(record);
  requireFields(record, path, ["serverSeq", "data"], path.length === 0 ? ["format"] : []);
  const serverSeq = decodeSafeInteger(
    record.serverSeq,
    [...path, "serverSeq"],
    "Snapshot server sequence",
    0
  );
  const dataPath = [...path, "data"];
  const dataRecord = decodeRecord(record.data, dataPath, "Snapshot data");
  const schemaPaths = Object.keys(schema.definition);
  requireFields(dataRecord, dataPath, [], schemaPaths);
  // A collection the schema gained since the snapshot was saved starts as in a new document.
  const added = addedPaths(schemaPaths, dataRecord, dataPath);
  const source: WireRecord = added.length === 0 ? dataRecord : { ...saveSnapshot<S>(initialStates(schema, undefined), 0).data, ...dataRecord };

  const data = Object.freeze(
    Object.fromEntries(
      schemaPaths.map((documentPath) => [
        documentPath,
        decodeSnapshotCollection(
          schema.definition[documentPath]!,
          source[documentPath],
          [...dataPath, documentPath]
        ),
      ])
    )
  ) as DocumentSnapshotData<S>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- Every schema path and collection payload has been decoded before restoring the mapped type.

  return Object.freeze({
    serverSeq,
    data,
  });
}

/**
 * Decodes a parsed document snapshot before hydrating a client. A snapshot saved before the schema
 * gained a collection has that collection as in a new document.
 */
export function decodeSnapshot<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): DocumentSnapshot<S> {
  return decodeSnapshotAt(schema, input, []);
}

/**
 * The checkpoints each decoder returned, with the schema they were checked against. They are
 * deeply frozen, so they still hold: decoding one again for that schema returns it unchecked, which
 * spares `createClient` and `createServer` a second pass over a checkpoint the caller just decoded.
 */
const decodedClientCheckpoints = new WeakMap<object, object>();
const decodedServerCheckpoints = new WeakMap<object, object>();

/** Decodes and validates the pending replay needed to restore a client. */
export function decodeClientCheckpoint<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): ClientCheckpoint<S> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only this function's own results, for this schema, are remembered.
  if (typeof input === "object" && input !== null && decodedClientCheckpoints.get(input) === schema) return input as ClientCheckpoint<S>;
  const record = decodeRecord(input, [], "Client checkpoint");
  checkFormat(record);
  requireFields(record, [], [
    "clientId",
    "snapshot",
    "lastLocalSeq",
    "pendingBatches",
    "lastBunchSeqs",
  ], ["format"]);
  const clientId = decodeString(record.clientId, ["clientId"], "Client id", true);
  const snapshot = decodeSnapshotAt(schema, record.snapshot, ["snapshot"]);
  const lastLocalSeq = decodeSafeInteger(
    record.lastLocalSeq, ["lastLocalSeq"], "Last local sequence", 0
  );
  const inputPending = decodeDenseArray(
    record.pendingBatches, ["pendingBatches"], "Pending batches"
  );
  const pendingBatches = Object.freeze(
    inputPending.map((batch, index) =>
      decodeClientBatchAt(schema, batch, ["pendingBatches", index], true)
    )
  );
  if (pendingBatches.length > lastLocalSeq) {
    fail(["pendingBatches"], "pending count must not exceed lastLocalSeq");
  }
  const acknowledgedLocalSeq = lastLocalSeq - pendingBatches.length;
  if (acknowledgedLocalSeq > snapshot.serverSeq) {
    fail(
      ["snapshot", "serverSeq"],
      "watermark must include all acknowledged local batches"
    );
  }

  const allocationPaths = Object.keys(schema.definition).filter((path) => {
    const kind = schema.definition[path]!.kind;
    return kind === "list" || kind === "text";
  });
  const allocationRecord = decodeRecord(
    record.lastBunchSeqs, ["lastBunchSeqs"], "Bunch sequences"
  );
  const added = addedSince(schema, record);
  requireFields(allocationRecord, ["lastBunchSeqs"], allocationPaths.filter((path) => !added.has(path)), allocationPaths);
  for (const [index, batch] of pendingBatches.entries()) requireUnchanged(added, batch.operations, ["pendingBatches", index]);
  const allocations = Object.freeze(
    Object.fromEntries(
      allocationPaths.map((path) => [
        path,
        decodeSafeInteger(
          added.has(path) ? allocationRecord[path] ?? 0 : allocationRecord[path],
          ["lastBunchSeqs", path],
          "Last bunch sequence",
          0
        ),
      ])
    )
  );
  for (const path of allocationPaths) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Allocation paths contain only List/Text descriptors in this validated snapshot.
    const data = snapshot.data[path] as ListSnapshotData | TextSnapshotData;
    const localSeq = localBunchSeqReader(clientId, path);
    for (const range of data.idList) {
      const seq = localSeq(range.bunchId);
      if (seq !== undefined && seq > allocations[path]!) {
        fail(
          ["lastBunchSeqs", path],
          "bunch sequence must cover snapshot IDs, including tombstones"
        );
      }
    }
  }

  const insertedRanges = new Map<string, Array<{
    start: number; end: number; path: readonly PathSegment[];
  }>>();
  for (const [batchIndex, batch] of pendingBatches.entries()) {
    const batchPath = ["pendingBatches", batchIndex] as const;
    if (batch.clientId !== clientId) {
      fail(
        [...batchPath, "clientId"],
        "pending batch must belong to checkpoint client"
      );
    }
    if (batch.seq !== acknowledgedLocalSeq + batchIndex + 1) {
      fail(
        [...batchPath, "seq"],
        "pending sequences must be a consecutive suffix ending at lastLocalSeq"
      );
    }
    for (const [operationIndex, operation] of batch.operations.entries()) {
      const operationPath = [...batchPath, "operations", operationIndex];
      if (operation.type === "list/insert" || operation.type === "text/insert" || operation.type === "text/embed" ||
        operation.type === "list/move") {
        // A move allocates its new position ID the way an insertion allocates its element ID.
        const field = operation.type === "list/move" ? "position" : "id";
        const allocated = operation.type === "list/move" ? operation.position : operation.id;
        const seq = localBunchSeq(allocated.bunchId, clientId, operation.path);
        if (seq === undefined) {
          fail(
            [...operationPath, field, "bunchId"],
            "pending insert must use this client/path's canonical bunch ID"
          );
        }
        if (seq > allocations[operation.path]!) {
          fail(
            ["lastBunchSeqs", operation.path],
            "bunch sequence must cover pending insert IDs"
          );
        }
        const key = JSON.stringify([operation.path, allocated.bunchId]);
        const ranges = insertedRanges.get(key) ?? [];
        // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
        const count = operation.type === "text/insert" ? [...operation.value].length : 1;
        ranges.push({ start: allocated.counter,
          end: allocated.counter + count - 1, path: operationPath });
        insertedRanges.set(key, ranges);
      }
    }
  }

  // Validate all pending metadata, even after the first replay conflict.
  for (const ranges of insertedRanges.values()) {
    ranges.sort((left, right) => left.start - right.start);
    for (let index = 1; index < ranges.length; index++) {
      if (ranges[index]!.start <= ranges[index - 1]!.end) {
        fail(ranges[index]!.path, "pending insert ID ranges must not overlap");
      }
    }
  }
  try {
    replayPending(initialStates(schema, snapshot), pendingBatches);
  } catch (error) {
    if (!(error instanceof PendingReplayError)) throw error;
    fail(["pendingBatches", error.batchIndex, "operations", error.operationIndex],
      `invalid pending replay: ${error.message}`);
  }

  const decoded: ClientCheckpoint<S> = Object.freeze({
    clientId,
    snapshot,
    lastLocalSeq,
    pendingBatches,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The validated allocation paths and safe counters match the schema’s List/Text keys.
    lastBunchSeqs: allocations as ClientCheckpoint<S>["lastBunchSeqs"],
    ...pendingFormatField(pendingBatches),
  });
  decodedClientCheckpoints.set(decoded, schema);
  return decoded;
}

/**
 * What a commit's insertions copy: each names one insertion, at most once. With the commit, each
 * must name one of its Text insertions and fit its length.
 */
function decodeTextCopies<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown,
  path: readonly PathSegment[],
  commit: ServerCommit<DocumentOperation<S>> | null | undefined
): readonly TextCopy[] {
  const inputs = decodeDenseArray(input, path, "Text copies");
  if (inputs.length === 0) fail(path, "Text copies must not be empty");
  if (commit === null) fail(path, "Text copies need a commit");
  const named = new Set<string>();
  return Object.freeze(inputs.map((inputCopy, index) => {
    const copyPath = [...path, index];
    const record = decodeRecord(inputCopy, copyPath, "Text copy");
    requireExactFields(record, copyPath, ["path", "id", "copyOf"]);
    const descriptor = descriptorForPath(schema, record.path, [...copyPath, "path"]);
    requireKind(descriptor.kind, "text", [...copyPath, "path"]);
    const id = decodeElementId(record.id, [...copyPath, "id"]);
    const key = JSON.stringify([descriptor.path, id.bunchId, id.counter]);
    if (named.has(key)) fail([...copyPath, "id"], "Text copies must name each insertion once");
    named.add(key);
    let length = Number.MAX_SAFE_INTEGER;
    if (commit !== undefined) {
      const insertion = commit.operations.find((operation) =>
        (operation.type === "text/insert" || operation.type === "text/embed") && operation.path === descriptor.path &&
        operation.id.bunchId === id.bunchId && operation.id.counter === id.counter);
      if (insertion === undefined) fail([...copyPath, "id"], "must name an insertion of its commit");
      // oxlint-disable-next-line typescript/no-misused-spread -- Text deliberately uses Unicode code points, not grapheme clusters.
      length = insertion.type === "text/insert" ? [...insertion.value].length : 1;
    }
    const copyOf = decodeTextCopyOf(record.copyOf, [...copyPath, "copyOf"], length);
    return Object.freeze({ path: descriptor.path, id, copyOf });
  }));
}

/** `copies` as a field to spread, when present. */
function decodeOptionalTextCopies<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  record: WireRecord,
  commit: ServerCommit<DocumentOperation<S>> | null
): { readonly copies?: readonly TextCopy[] } {
  return record.copies === undefined ? {} : { copies: decodeTextCopies(schema, record.copies, ["copies"], commit) };
}

/** Decodes one parsed server log entry, as a server store saved it. */
export function decodeServerLogEntry<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): ServerLogEntry<S> {
  const record = decodeRecord(input, [], "Server log entry");
  checkFormat(record);
  const { type } = record;
  if (type === "open" || type === "close" || type === "write") {
    if (type === "write") requireFields(record, [], ["type", "clientId", "commit"], ["copies", "format"]);
    else requireFields(record, [], ["type", "clientId"], ["format"]);
    const clientId = decodeString(record.clientId, ["clientId"], "Client ID", true);
    if (clientNumber(clientId) === undefined) fail(["clientId"], "client ID must be an issued ID");
    if (type === "write") {
      const commit = record.commit === null ? null : decodeServerCommitAt(schema, record.commit, ["commit"]);
      if (commit !== null && (commit.source.clientId !== clientId || commit.source.seq !== 1)) {
        fail(["commit", "source"], "source must match the writer ID and have sequence 1");
      }
      return Object.freeze({ type, clientId, commit, ...decodeOptionalTextCopies(schema, record, commit) });
    }
    return Object.freeze({ type, clientId });
  }
  if (type !== "batch") fail(["type"], 'type must be "open", "close", "batch" or "write"');
  requireFields(record, [], ["type", "batch", "commit"], ["copies", "format"]);
  const batch = decodeClientBatchAt(schema, record.batch, ["batch"]);
  const commit = decodeServerCommitAt(schema, record.commit, ["commit"]);
  if (commit.source.clientId !== batch.clientId || commit.source.seq !== batch.seq) {
    fail(["commit", "source"], "source must match the batch");
  }
  return Object.freeze({ type, batch, commit, ...decodeOptionalTextCopies(schema, record, commit), ...formatField([commit]) });
}

/** Decodes parsed state used to restore an authoritative server. */
export function decodeServerCheckpoint<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  input: unknown
): ServerCheckpoint<S> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only this function's own results, for this schema, are remembered.
  if (typeof input === "object" && input !== null && decodedServerCheckpoints.get(input) === schema) return input as ServerCheckpoint<S>;
  const record = decodeRecord(input, [], "Server checkpoint");
  checkFormat(record);
  requireFields(record, [], ["snapshot", "lastClientNumber", "clients", "history"], ["format", "historyBaseSeqs", "historyCopies", "historyMapBefore"]);
  const snapshot = decodeSnapshotAt(schema, record.snapshot, ["snapshot"]);
  const lastClientNumber = decodeSafeInteger(
    record.lastClientNumber, ["lastClientNumber"], "Client allocation counter", 0
  );
  if (lastClientNumber === 0 && snapshot.serverSeq > 0) {
    fail(["lastClientNumber"], "commits require at least one allocated client");
  }
  function issuedId(inputId: unknown, path: readonly PathSegment[]): string {
    const id = decodeString(inputId, path, "Client ID", true);
    const number = clientNumber(id);
    if (number === undefined || number > lastClientNumber) {
      fail(path, "client ID must have been allocated");
    }
    return id;
  }
  const ids = new Set<string>();
  const serverSeqs = new Set<number>();
  const clients = Object.freeze(decodeDenseArray(record.clients, ["clients"], "Open clients").map((inputClient, index) => {
    const path = ["clients", index] as const;
    const entry = decodeRecord(inputClient, path, "Client entry");
    requireExactFields(entry, path, ["clientId", "replay"]);
    const clientId = issuedId(entry.clientId, [...path, "clientId"]);
    if (ids.has(clientId)) fail([...path, "clientId"], "clientId must not be duplicated");
    ids.add(clientId);
    if (entry.replay === null) return Object.freeze({ clientId, replay: null });
    const replayPath = [...path, "replay"];
    const replay = decodeRecord(entry.replay, replayPath, "Replay entry");
    requireExactFields(replay, replayPath, ["batch", "commit"]);
    const batch = decodeClientBatchAt(schema, replay.batch, [...replayPath, "batch"]);
    const commit = decodeServerCommitAt(schema, replay.commit, [...replayPath, "commit"]);
    if (batch.clientId !== clientId) fail([...replayPath, "batch", "clientId"], "batch must match client entry");
    if (commit.source.clientId !== clientId) fail([...replayPath, "commit", "source", "clientId"], "source must match client entry");
    if (commit.source.seq !== batch.seq) fail([...replayPath, "commit", "source", "seq"], "source must match replay batch");
    if (commit.serverSeq > snapshot.serverSeq) fail([...replayPath, "commit", "serverSeq"], "commit must not exceed snapshot serverSeq");
    if (serverSeqs.has(commit.serverSeq)) fail([...replayPath, "commit", "serverSeq"], "commit serverSeq must not be duplicated");
    serverSeqs.add(commit.serverSeq);
    return Object.freeze({ clientId, replay: Object.freeze({ batch, commit }) });
  }));

  // Open writers alone cannot account for more batches than actually existed.
  const ordered = clients.map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.replay !== null)
    .sort((left, right) => left.entry.replay!.commit.serverSeq - right.entry.replay!.commit.serverSeq);
  let completed = 0;
  for (const { entry, index } of ordered) {
    const replay = entry.replay!;
    if (completed > replay.commit.serverSeq - replay.batch.seq) {
      fail(["clients", index, "replay", "commit", "serverSeq"], "commit precedes the required client batches");
    }
    completed += replay.batch.seq;
  }

  const history = Object.freeze(decodeDenseArray(record.history, ["history"], "Commit history")
    .map((inputCommit, index) => decodeServerCommitAt(schema, inputCommit, ["history", index])));
  if (history.length > 0) {
    const firstSeq = history[0]!.serverSeq;
    if (history.length > snapshot.serverSeq || firstSeq !== snapshot.serverSeq - history.length + 1) {
      fail(["history", 0, "serverSeq"], "history must be a suffix ending at snapshot serverSeq");
    }
    const lastByClient = new Map<string, { commit: ServerCommit<DocumentOperation<S>>; index: number }>();
    const firstByClient = new Map<string, number>();
    for (const [index, commit] of history.entries()) {
      const path = ["history", index] as const;
      if (commit.serverSeq !== firstSeq + index) fail([...path, "serverSeq"], "history must be consecutive and ascending");
      issuedId(commit.source.clientId, [...path, "source", "clientId"]);
      if (commit.source.seq > commit.serverSeq) fail([...path, "source", "seq"], "client sequence cannot exceed server sequence");
      const previous = lastByClient.get(commit.source.clientId);
      if (previous !== undefined && commit.source.seq !== previous.commit.source.seq + 1) {
        fail([...path, "source", "seq"], "history client sequence must be consecutive");
      }
      if (previous === undefined) firstByClient.set(commit.source.clientId, commit.source.seq);
      lastByClient.set(commit.source.clientId, { commit, index });
    }
    for (const entry of clients) {
      const last = lastByClient.get(entry.clientId);
      if (last !== undefined && (entry.replay === null || !jsonEquals(last.commit, entry.replay.commit))) {
        fail(["history", last.index], "last open-client history commit must match replay commit");
      }
      if (last === undefined && entry.replay !== null && entry.replay.commit.serverSeq >= firstSeq) {
        fail(["history", entry.replay.commit.serverSeq - firstSeq], "history must include retained replay commit");
      }
    }
    // Lower bound, not an equality: closed writers may no longer have metadata.
    let before = 0;
    for (const seq of firstByClient.values()) {
      if (before > firstSeq - seq) fail(["history"], "client batches exceed starting watermark");
      before += seq - 1;
    }
    for (const entry of clients) {
      if (entry.replay !== null && !firstByClient.has(entry.clientId)) {
        if (before > firstSeq - 1 - entry.replay.batch.seq) fail(["history"], "client batches exceed starting watermark");
        before += entry.replay.batch.seq;
      }
    }
  }
  const added = addedSince(schema, record);
  for (const [index, commit] of history.entries()) requireUnchanged(added, commit.operations, ["history", index]);
  for (const [index, { replay }] of clients.entries()) {
    if (replay !== null) requireUnchanged(added, replay.commit.operations, ["clients", index, "replay", "commit"]);
  }
  const decoded: ServerCheckpoint<S> = Object.freeze({
    ...formatField(history, clients),
    snapshot, lastClientNumber, clients, history,
    ...decodeHistoryBaseSeqs(record),
    ...decodeHistoryCopies(schema, record, history),
    ...decodeHistoryMapBefore(schema, record, history),
  });
  decodedServerCheckpoints.set(decoded, schema);
  return decoded;
}

/** `[serverSeq, values]` in increasing order; the keys of a commit in `history` must be its Map keys. */
function decodeHistoryMapBefore<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  record: WireRecord,
  history: readonly ServerCommit<DocumentOperation<S>>[]
): Pick<ServerCheckpoint<S>, "historyMapBefore"> {
  if (record.historyMapBefore === undefined) return {};
  const firstSeq = history[0]?.serverSeq ?? 0;
  let previous = 0;
  const historyMapBefore = Object.freeze(decodeDenseArray(record.historyMapBefore, ["historyMapBefore"], "History Map values").map((entry, index) => {
    const path = ["historyMapBefore", index];
    const pair = decodeDenseArray(entry, path, "History Map values");
    if (pair.length !== 2) fail(path, "must be [serverSeq, values]");
    const serverSeq = decodeSafeInteger(pair[0], [...path, 0], "Server sequence", 1);
    if (serverSeq <= previous) fail([...path, 0], "must follow the previous pair's");
    previous = serverSeq;
    const commit = history[serverSeq - firstSeq];
    const inputs = decodeDenseArray(pair[1], [...path, 1], "Map values before");
    if (inputs.length === 0) fail([...path, 1], "Map values before must not be empty");
    const named = new Set<string>();
    const values = Object.freeze(inputs.map((input, valueIndex) => {
      const valuePath = [...path, 1, valueIndex];
      const value = decodeRecord(input, valuePath, "Map value before");
      requireFields(value, valuePath, ["path", "key"], ["value", "sent"]);
      const descriptor = descriptorForPath(schema, value.path, [...valuePath, "path"]);
      requireKind(descriptor.kind, "map", [...valuePath, "path"]);
      const key = decodeString(value.key, [...valuePath, "key"], "Map key");
      const id = JSON.stringify([descriptor.path, key]);
      if (named.has(id)) fail([...valuePath, "key"], "must name each Map key once");
      named.add(id);
      const onKey = (operation: DocumentOperation<S>): operation is DocumentOperation<S> & MapOperation =>
        (operation.type === "map/set" || operation.type === "map/update" || operation.type === "map/delete") &&
        operation.path === descriptor.path && operation.key === key;
      const sent = value.sent === undefined ? undefined
        : Object.freeze(decodeOperations(schema, value.sent, [...valuePath, "sent"], true).map((operation, operationIndex) => {
          if (!onKey(operation)) fail([...valuePath, "sent", operationIndex], "must be a Map operation on its key");
          return operation;
        }));
      if (sent === undefined && commit !== undefined && !commit.operations.some(onKey)) {
        fail([...valuePath, "key"], "must name a Map key its commit changes");
      }
      return Object.freeze({
        path: descriptor.path, key,
        ...(value.value === undefined ? {} : { value: decodeJsonValue(value.value, [...valuePath, "value"]) }),
        ...(sent === undefined ? {} : { sent }),
      });
    }));
    return Object.freeze([serverSeq, values] as const);
  }));
  return { historyMapBefore };
}

function decodeHistoryBaseSeqs(record: WireRecord): Pick<ServerCheckpoint, "historyBaseSeqs"> {
  if (record.historyBaseSeqs === undefined) return {};
  let previous = 0;
  const historyBaseSeqs = Object.freeze(decodeDenseArray(record.historyBaseSeqs, ["historyBaseSeqs"], "History base sequences").map((entry, index) => {
    const path = ["historyBaseSeqs", index];
    const pair = decodeDenseArray(entry, path, "History base sequence");
    if (pair.length !== 2) fail(path, "must be [serverSeq, baseSeq]");
    const serverSeq = decodeSafeInteger(pair[0], [...path, 0], "Server sequence", 1);
    const baseSeq = decodeSafeInteger(pair[1], [...path, 1], "Base server sequence", 0);
    if (serverSeq <= previous) fail([...path, 0], "must follow the previous pair's");
    if (baseSeq >= serverSeq) fail([...path, 1], "must be before its commit");
    previous = serverSeq;
    return Object.freeze([serverSeq, baseSeq] as const);
  }));
  return { historyBaseSeqs };
}

/** `[serverSeq, copies]` in increasing order; copies of a commit in `history` must fit it. */
function decodeHistoryCopies<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  record: WireRecord,
  history: readonly ServerCommit<DocumentOperation<S>>[]
): Pick<ServerCheckpoint<S>, "historyCopies"> {
  if (record.historyCopies === undefined) return {};
  const firstSeq = history[0]?.serverSeq ?? 0;
  let previous = 0;
  const historyCopies = Object.freeze(decodeDenseArray(record.historyCopies, ["historyCopies"], "History copies").map((entry, index) => {
    const path = ["historyCopies", index];
    const pair = decodeDenseArray(entry, path, "History copy");
    if (pair.length !== 2) fail(path, "must be [serverSeq, copies]");
    const serverSeq = decodeSafeInteger(pair[0], [...path, 0], "Server sequence", 1);
    if (serverSeq <= previous) fail([...path, 0], "must follow the previous pair's");
    previous = serverSeq;
    const copies = decodeTextCopies(schema, pair[1], [...path, 1], history[serverSeq - firstSeq]);
    return Object.freeze([serverSeq, copies] as const);
  }));
  return { historyCopies };
}
