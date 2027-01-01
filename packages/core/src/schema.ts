import type { ListSnapshotData } from "./list.ts";
import type { MapSnapshotData } from "./map.ts";
import type { TextSnapshotData } from "./text.ts";
import type { CounterMapSnapshotData } from "./counter.ts";
import { validateJsonValue } from "./json.ts";
import { checkPayload, type PayloadOf, type PayloadSchema, type StandardSchemaV1 } from "./payload.ts";

export type JsonPrimitive = null | boolean | number | string;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ValueSchema<T extends JsonValue = JsonValue> {
  readonly kind: "value";
  readonly initialValue: T;
  /** Validates every value written, locally and on the server. */
  readonly payload?: PayloadSchema<T>;
}

declare const listValueType: unique symbol;

export interface ListSchema<T extends JsonValue = JsonValue> {
  readonly kind: "list";
  readonly [listValueType]?: T;
  /** Validates every element value inserted or set, locally and on the server. */
  readonly payload?: PayloadSchema<T>;
}

/** Whether text typed at a mark's start ("before"), end ("after"), both or neither takes the mark. */
export type MarkExpand = "none" | "before" | "after" | "both";

export interface MarkConfig<T extends JsonValue = JsonValue> {
  readonly expand: MarkExpand;
  /** Validates every value set, locally and on the server; `null` removes the mark and is never validated. */
  readonly payload?: PayloadSchema<T>;
}

export type MarkShape = Readonly<Record<string, MarkConfig>>;

/** The value type of one mark: its payload schema's type, or any JSON value. */
export type MarkValue<C> = C extends { readonly payload: infer P } ? PayloadOf<P> : JsonValue;

export interface BlockConfig<T extends JsonValue = JsonValue> {
  /** Validates every value set, locally and on the server; `null` removes the attribute and is never validated. */
  readonly payload?: PayloadSchema<T>;
}

export type BlockShape = Readonly<Record<string, BlockConfig>>;

export interface EmbedConfig<T extends JsonValue = JsonValue> {
  /** Validates every embedded value, locally and on the server. */
  readonly payload?: PayloadSchema<T>;
}

export type EmbedShape = Readonly<Record<string, EmbedConfig>>;

declare const textMarkType: unique symbol;
declare const textBlockType: unique symbol;
declare const textEmbedType: unique symbol;

export interface TextSchema<M extends MarkShape = {}, B extends BlockShape = {}, E extends EmbedShape = {}> {
  readonly kind: "text";
  readonly [textMarkType]?: M;
  readonly [textBlockType]?: B;
  readonly [textEmbedType]?: E;
  /** The formatting marks this Text accepts, by key. */
  readonly marks?: M;
  /** The paragraph attributes this Text accepts, by key. */
  readonly blocks?: B;
  /** The kinds of object this Text can hold as one element, such as an image, by key. */
  readonly embeds?: E;
}

declare const mapValueType: unique symbol;

export interface MapSchema<T extends JsonValue = JsonValue> {
  readonly kind: "map";
  readonly [mapValueType]?: T;
  /** Validates every value set, locally and on the server. */
  readonly payload?: PayloadSchema<T>;
}

export interface CounterSchema {
  readonly kind: "counter";
  /** A safe integer. */
  readonly initialValue: number;
}

export interface CounterMapSchema {
  readonly kind: "counterMap";
}

/** The paragraph attribute that names the table cell a paragraph belongs to. */
export const CELL = "cell";
/** Internal: the Texts from `defineTables()`, whose paragraphs belong to cells. Undo keeps cells apart in them. */
export const cellTexts = new WeakSet<CollectionSchema>();

export type CollectionSchema = ValueSchema | ListSchema | TextSchema<MarkShape, BlockShape, EmbedShape> | MapSchema | CounterSchema | CounterMapSchema;

export type SchemaShape = Record<string, CollectionSchema>;

export class DocumentSchema<S extends SchemaShape, U = unknown> {
  readonly definition: Readonly<S>;
  /** The version `defineDocument()` was given: writers' batches must carry it. Undefined when none. */
  readonly version: number | undefined;
  /** Validates who writes, for the server's rules and for actions. Undefined when the document declares no user. */
  readonly user: StandardSchemaV1<U, unknown> | undefined;
  /** The collections that saved data may lack, as `defineDocument()` was given them. */
  readonly added: readonly string[];

  constructor(definition: S, version?: number, user?: StandardSchemaV1<U, unknown>, added: readonly string[] = []) {
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
      throw new TypeError(`A schema version must be a positive safe integer: ${String(version)}`);
    }
    this.definition = Object.freeze({ ...definition });
    this.version = version;
    this.user = user;
    this.added = Object.freeze([...added]);
  }
}

/**
 * The schema that `snapshot` was saved under: without the collections that `added` names and its data
 * lacks. Decoding with it refuses any edit saved beside the snapshot that names one of them.
 */
export function savedSchema<S extends SchemaShape, U>(schema: DocumentSchema<S, U>, snapshot: unknown): DocumentSchema<S, U> {
  const data = typeof snapshot === "object" && snapshot !== null && "data" in snapshot ? snapshot.data : undefined;
  if (typeof data !== "object" || data === null || schema.added.every((path) => Object.hasOwn(data, path))) return schema;
  const kept = Object.entries(schema.definition).filter(([path]) => !schema.added.includes(path) || Object.hasOwn(data, path));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- What is decoded with it gets the missing collections before it is returned as S.
  return new DocumentSchema(Object.fromEntries(kept) as S, schema.version, schema.user);
}

/** Options for `defineDocument()`. */
export interface DocumentOptions<U = undefined> {
  /**
   * The schema's version, a positive integer. Raise it when a change makes older writers' edits
   * unsafe: the server refuses batches made under another version.
   */
  readonly version?: number;
  /**
   * What a user is, as a Standard Schema. The server's `resolve`, its checks and the actions then get
   * the `user` who sent a batch, and a batch without one the schema accepts is not processed. Like a
   * payload schema, it only checks. The user is never sent or saved.
   */
  readonly user?: StandardSchemaV1<U, unknown>;
  /**
   * The collections added after documents were stored. A saved checkpoint may lack them: they then
   * start as in a new document. Restoring a snapshot that lacks one leaves it as it is.
   */
  readonly added?: readonly string[];
}

/** Throws unless `user` is what the document declares: nothing, when it declares no user. */
export function checkUser(schema: DocumentSchema<SchemaShape>, user: unknown): void {
  if (schema.user !== undefined) checkPayload(schema.user, user, ["user"]);
  else if (user !== undefined) throw new TypeError("The document declares no user: pass a schema for it as `user` to defineDocument()");
}

/** A batch made under another schema version than the server's. */
export class SchemaVersionError extends TypeError {
  /** The server's schema version; undefined when it has none. */
  readonly expected: number | undefined;
  /** The batch's schema version; undefined when it carries none. */
  readonly received: number | undefined;

  constructor(expected: number | undefined, received: number | undefined) {
    super(`The batch was made under schema version ${String(received ?? "none")}, but the server's is ${String(expected ?? "none")}`);
    this.name = "SchemaVersionError";
    this.expected = expected;
    this.received = received;
  }
}

/**
 * Defines an immutable JSON-compatible value in a document schema. With a Standard Schema, the
 * initial value and every value written are validated, locally and on the server.
 */
export function value(initialValue: string): ValueSchema<string>;
export function value(initialValue: number): ValueSchema<number>;
export function value(initialValue: boolean): ValueSchema<boolean>;
export function value(initialValue: null): ValueSchema<null>;
export function value<T extends JsonValue>(initialValue: T): ValueSchema<T>;
export function value<S extends PayloadSchema>(initialValue: PayloadOf<S>, schema: S): ValueSchema<PayloadOf<S>>;
export function value<T extends JsonValue>(initialValue: T, schema?: PayloadSchema<T>): ValueSchema<T> {
  validateJsonValue(initialValue, ["initialValue"]);
  if (schema === undefined) return Object.freeze({ kind: "value", initialValue });
  requirePayloadSchema(schema);
  checkPayload(schema, initialValue, ["initialValue"]);
  return Object.freeze({ kind: "value", initialValue, payload: schema });
}

/**
 * Defines an initially empty list of immutable JSON-compatible values. With a Standard Schema,
 * every value inserted or set is validated, locally and on the server.
 */
export function list<T extends JsonValue>(): ListSchema<T>;
export function list<S extends PayloadSchema>(schema: S): ListSchema<PayloadOf<S>>;
export function list<T extends JsonValue>(schema?: PayloadSchema<T>): ListSchema<T> {
  if (schema === undefined) return Object.freeze({ kind: "list" });
  requirePayloadSchema(schema);
  return Object.freeze({ kind: "list", payload: schema });
}

/**
 * Defines an initially empty map from string keys to immutable JSON-compatible values. With a
 * Standard Schema, every value set is validated, locally and on the server.
 */
export function map<T extends JsonValue>(): MapSchema<T>;
export function map<S extends PayloadSchema>(schema: S): MapSchema<PayloadOf<S>>;
export function map<T extends JsonValue>(schema?: PayloadSchema<T>): MapSchema<T> {
  if (schema === undefined) return Object.freeze({ kind: "map" });
  requirePayloadSchema(schema);
  return Object.freeze({ kind: "map", payload: schema });
}

function requirePayloadSchema(schema: unknown): void {
  const props = (typeof schema === "object" || typeof schema === "function") && schema !== null &&
    "~standard" in schema ? schema["~standard"] : undefined;
  if (typeof props !== "object" || props === null || !("version" in props) || props.version !== 1 ||
    !("validate" in props) || typeof props.validate !== "function") {
    throw new TypeError("A payload schema must implement Standard Schema v1");
  }
}

/**
 * Defines an integer that writers add to rather than set, so concurrent additions all count.
 * `initialValue` and every total must be safe integers.
 */
export function counter(initialValue = 0): CounterSchema {
  if (typeof initialValue !== "number") throw new TypeError(`A counter's initial value must be a number: ${String(initialValue)}`);
  if (!Number.isSafeInteger(initialValue)) {
    throw new RangeError(`A counter's initial value must be a safe integer: ${String(initialValue)}`);
  }
  return Object.freeze({ kind: "counter", initialValue });
}

/** Defines an initially empty set of counters by string key; an absent key counts as 0. */
export function counterMap(): CounterMapSchema {
  return Object.freeze({ kind: "counterMap" });
}

const EXPANDS: readonly string[] = ["none", "before", "after", "both"];

function requireConfigs(input: unknown, name: string): Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError(`Text ${name} must be an object`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A non-null, non-array object; entries are checked one by one.
  return input as Readonly<Record<string, unknown>>;
}

function markConfigs(marks: unknown): MarkShape {
  const configs = requireConfigs(marks, "marks");
  const entries = Object.keys(configs).map((key) => {
    if (key.length === 0) throw new Error("Mark keys must not be empty");
    const config: unknown = configs[key];
    if (typeof config !== "object" || config === null) throw new TypeError(`Mark ${key} must be an object`);
    const { expand, payload } = config as Partial<MarkConfig>;
    if (typeof expand !== "string" || !EXPANDS.includes(expand)) {
      throw new TypeError(`Mark ${key} expand must be "none", "before", "after" or "both"`);
    }
    if (payload === undefined) return [key, Object.freeze({ expand })] as const;
    requirePayloadSchema(payload);
    return [key, Object.freeze({ expand, payload })] as const;
  });
  return Object.freeze(Object.fromEntries(entries));
}

function blockConfigs(blocks: unknown): BlockShape {
  return payloadConfigs(blocks, "blocks", "Block attribute");
}

/** Configs that are each `{ payload? }`: paragraph attributes and embeds. */
function payloadConfigs(input: unknown, option: string, name: string): Readonly<Record<string, BlockConfig>> {
  const configs = requireConfigs(input, option);
  const entries = Object.keys(configs).map((key) => {
    if (key.length === 0) throw new Error(`${name} keys must not be empty`);
    const config: unknown = configs[key];
    if (typeof config !== "object" || config === null) throw new TypeError(`${name} ${key} must be an object`);
    const { payload } = config as Partial<BlockConfig>;
    if (payload === undefined) return [key, Object.freeze({})] as const;
    requirePayloadSchema(payload);
    return [key, Object.freeze({ payload })] as const;
  });
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Defines an initially empty collaborative string. With `marks`, ranges of it can be formatted:
 * each mark key has an `expand` rule and an optional Standard Schema for its values. With
 * `blocks`, its paragraphs, separated by "\n", can have attributes such as a heading level. With
 * `embeds`, one element can hold an object, such as an image, instead of a character.
 */
export function text(): TextSchema;
export function text<const M extends MarkShape = {}, const B extends BlockShape = {}, const E extends EmbedShape = {}>(
  options: { readonly marks?: M; readonly blocks?: B; readonly embeds?: E }
): TextSchema<M, B, NoInfer<E>>; // Not from the context: a Text without embeds would take every kind.
export function text(
  options?: { readonly marks?: MarkShape; readonly blocks?: BlockShape; readonly embeds?: EmbedShape }
): TextSchema<MarkShape, BlockShape, EmbedShape> {
  if (options === undefined) return Object.freeze({ kind: "text" });
  if (typeof options !== "object" || options === null) throw new TypeError("Text options must be an object");
  return Object.freeze({ kind: "text",
    ...(options.marks === undefined ? {} : { marks: markConfigs(options.marks) }),
    ...(options.blocks === undefined ? {} : { blocks: blockConfigs(options.blocks) }),
    ...(options.embeds === undefined ? {} : { embeds: payloadConfigs(options.embeds, "embeds", "Embed") }),
  });
}

/** Defines the fixed schema shared by every copy of a document. */
export function defineDocument<const S extends SchemaShape, U = undefined>(
  definition: S,
  options: DocumentOptions<U> = {}
): DocumentSchema<S, U> {
  for (const key of Object.keys(definition)) {
    if (key.length === 0) {
      throw new Error("Document schema keys must not be empty");
    }
  }

  const { version, user, added = [] } = options;
  if (user !== undefined && ((typeof user !== "object" && typeof user !== "function") || user === null || !("~standard" in user))) {
    throw new TypeError("user must be a Standard Schema");
  }
  const unknown = added.find((path) => !Object.hasOwn(definition, path));
  if (unknown !== undefined) throw new TypeError(`added names a collection the document does not have: ${JSON.stringify(unknown)}`);
  return new DocumentSchema(definition, version, user, added);
}

export type ValueType<D> = D extends ValueSchema<infer T> ? T : never;

export type ListType<D> = D extends ListSchema<infer T> ? T : never;

export type MapType<D> = D extends MapSchema<infer T> ? T : never;

/** The JSON data saved for one collection descriptor. */
export type SnapshotType<D> = D extends ValueSchema<infer T>
  ? T
  : D extends ListSchema<infer T>
    ? ListSnapshotData<T>
    : D extends TextSchema
      ? TextSnapshotData
      : D extends MapSchema<infer T>
        ? MapSnapshotData<T>
        : D extends CounterSchema
          ? number
          : D extends CounterMapSchema
            ? CounterMapSnapshotData
            : never;
