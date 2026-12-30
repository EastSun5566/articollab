// Looks for gaps in an app's rules: random writers edit a real server, and the caller's rules must
// hold for everything it is about to commit. Import it from "@articollab/core/testing", in tests only.
import type { Action } from "./actions.ts";
import type { Counter, CounterMap } from "./counter.ts";
import type { List } from "./list.ts";
import type { MapCollection } from "./map.ts";
import { integerOption } from "./options.ts";
import { checkPayload, type PayloadOf, type PayloadSchema, type StandardSchemaV1 } from "./payload.ts";
import {
  createClient, createServer, type ClientBatch, type ClientDocument, type CreateServerOptions, type DocumentOperation,
  type DocumentState, type ServerCheck, type ServerCheckContext, type Value,
} from "./runtime.ts";
import type {
  BlockShape, CollectionSchema, CounterMapSchema, CounterSchema, DocumentSchema, EmbedShape, JsonValue, ListSchema, MapSchema, MarkShape,
  MarkValue, SchemaShape, TextSchema, ValueSchema,
} from "./schema.ts";
import type { Text } from "./text.ts";

/** Values for one collection, next to those `start` writes. */
export type RuleSamplesOf<D> =
  D extends MapSchema<infer T extends JsonValue> ? Readonly<Record<string, T>>
  : D extends ListSchema<infer T extends JsonValue> | ValueSchema<infer T extends JsonValue> ? readonly T[]
  : D extends CounterMapSchema ? Readonly<Record<string, number>>
  : D extends CounterSchema ? readonly number[]
  : D extends TextSchema<infer M, infer B, infer E> ? {
    readonly text?: readonly string[];
    readonly marks?: { readonly [K in keyof M]?: readonly MarkValue<M[K]>[] };
    readonly blocks?: { readonly [K in keyof B]?: readonly MarkValue<B[K]>[] };
    readonly embeds?: { readonly [K in keyof E]?: readonly MarkValue<E[K]>[] };
  }
  : never;

type Actions<S extends SchemaShape, U> = Readonly<Record<string, Action<S, PayloadSchema, U>>>;

export interface TestRulesOptions<S extends SchemaShape, U = unknown, A extends Actions<S, U> = Actions<S, U>> {
  /** The app's rules, as `createServer()` gets them. */
  readonly server?: Pick<CreateServerOptions<S, U>, "resolve" | "checks"> & { readonly actions?: A };
  /** Writes the document each run starts from. Its keys and values are used in the edits. */
  readonly start?: (state: DocumentState<S>) => undefined;
  /**
   * What must hold for every commit, by name. Each gets what a check gets, and throws, or calls
   * `reject()`, when it does not hold. It returns nothing.
   */
  readonly rules: Readonly<Record<string, (context: ServerCheckContext<S, U>) => undefined>>;
  /** Examples of arguments, for each action to run. Actions without any do not run. */
  readonly args?: { readonly [K in keyof A]?: readonly PayloadOf<A[K]["args"]>[] };
  /** More values for the edits, by path. */
  readonly samples?: { readonly [K in keyof S]?: RuleSamplesOf<S[K]> };
  /** Who writes: one writer for each, and two for one user. Needed when the document declares a `user`. */
  readonly users?: readonly U[];
  /** How many times to start again with other edits; 300 by default. */
  readonly runs?: number;
  /** How many steps each run has; 12 by default. A step is an action, or up to three plain edits at once. */
  readonly steps?: number;
  /** Another number makes other edits; 1 by default. */
  readonly seed?: number;
}

/** What `testRules()` did, to see that the edits reached the rules. */
export interface TestRulesResult {
  /** Batches that changed the document. */
  readonly commits: number;
  /** How many of those each action made, for the actions with `args`. */
  readonly actions: Readonly<Record<string, number>>;
  /** How often the server gave each reason, by code: a check's name, or what `refuse()` or `explain()` was called with. */
  readonly reasons: Readonly<Record<string, number>>;
}

/** A number from 0 up to, not including, `n`. */
type Picker = (n: number) => number;
/** An edit as it was made, for the message. */
type Call = readonly [method: string, ...args: unknown[]];
interface Edit {
  readonly path: string;
  /** Makes the edit on the collection as it is now, or returns undefined if there is nothing to edit. */
  readonly make: (collection: unknown) => Call | undefined;
}
interface Step {
  readonly writer: number;
  /** The writer neither receives nor sends in this step. */
  readonly offline: boolean;
  readonly edits: readonly Edit[];
  readonly action?: { readonly name: string; readonly args: JsonValue };
}
interface Failure { readonly kind: string; readonly message: string; readonly cause: unknown }
interface Run { readonly failure: Failure | undefined; readonly log: readonly string[] }

/** The candidates for the edits, collected from the start, `samples` and `args`. */
interface Pool {
  readonly values: ReadonlyMap<string, readonly JsonValue[]>;
  /** The values of each field name, in any object. */
  readonly fields: ReadonlyMap<string, readonly JsonValue[]>;
  /** Every key, and every string in a List: a field with one of them probably names an element. */
  readonly ids: readonly string[];
  readonly texts: ReadonlyMap<string, TextPool>;
}
interface TextPool {
  readonly text: readonly string[];
  readonly marks: readonly (readonly [string, readonly JsonValue[]])[];
  readonly blocks: readonly (readonly [string, readonly JsonValue[]])[];
  readonly embeds: readonly (readonly [string, readonly JsonValue[]])[];
}

/** Keys that the start does not have. */
const NEW_IDS = ["new-1", "new-2"];

/**
 * Looks for edits that the server commits although they break a rule. Writers make random edits,
 * sometimes offline: actions, and plain edits, which a modified page can send. Throws an error with
 * the shortest steps it found, also when an action, `resolve` or a check throws on the server.
 * Finding nothing proves nothing, so look at the result, and raise `runs` for a longer search.
 */
export function testRules<S extends SchemaShape, U = unknown, A extends Actions<S, U> = Actions<S, U>>(
  schema: DocumentSchema<S, U>, options: TestRulesOptions<S, U, A>
): TestRulesResult {
  const runs = integerOption(options.runs ?? 300, "runs", 1), length = integerOption(options.steps ?? 12, "steps", 1);
  const seed = integerOption(options.seed ?? 1, "seed", 0);
  if (Object.keys(options.rules).length === 0) throw new TypeError("testRules() needs at least one rule");
  const users = writersOf(schema, options.users);
  const examples = Object.entries<readonly JsonValue[] | undefined>(options.args ?? {})
    .flatMap(([name, args]) => args === undefined || args.length === 0 ? [] : [{ name, args }]);
  for (const { name, args } of examples) {
    const action = options.server?.actions?.[name];
    if (action === undefined) throw new TypeError(`args has examples for ${name}, which is not in server.actions`);
    for (const [index, value] of args.entries()) checkPayload(action.args, value, ["args", name, index]);
  }
  const runner = new Runner(schema, options, users, examples.map(({ name }) => name));
  runner.checkStart();
  const pool = collect(schema, runner.start(), options.samples ?? {}, examples.flatMap(({ args }) => args));
  const paths = Object.keys(schema.definition);

  function makeStep(pick: Picker): Step {
    const writer = pick(users.length), offline = pick(3) === 0;
    if (examples.length > 0 && pick(2) === 0) {
      const { name, args } = oneOf(pick, examples)!;
      return { writer, offline, edits: [], action: { name, args: vary(pick, pool, oneOf(pick, args)!) } };
    }
    const edits = Array.from({ length: 1 + pick(3) }, () => {
      const path = oneOf(pick, paths)!;
      return { path, make: editOf(pick, pool, path, schema.definition[path]!) };
    });
    return { writer, offline, edits };
  }

  for (let run = 0; run < runs; run++) {
    const pick = random(seed, run);
    const steps = Array.from({ length }, () => makeStep(pick));
    const found = runner.run(steps, true);
    if (found.failure === undefined) continue;
    const { failure, log } = shorten(steps, found, (next) => runner.run(next, false));
    throw new Error([
      `${failure!.message} after:`, ...log.map((line) => `  ${line}`), "",
      describe(failure!.cause),
      `(seed ${seed}, run ${run + 1} of ${runs}, shortened from ${length} steps to ${log.length})`,
    ].join("\n"), { cause: failure!.cause });
  }
  if (runner.commits === 0) {
    throw new Error("testRules() tested nothing: the server committed no edit. Write some values in start(), or pass samples or args");
  }
  return Object.freeze({
    commits: runner.commits,
    actions: Object.freeze(Object.fromEntries(runner.actions)), reasons: Object.freeze(Object.fromEntries(runner.reasons)),
  });
}

function writersOf<U>(schema: DocumentSchema<SchemaShape, U>, users: readonly U[] | undefined): readonly (U | undefined)[] {
  if (schema.user === undefined) {
    if (users !== undefined) throw new TypeError("The document declares no user: pass a schema for it as `user` to defineDocument()");
    return [undefined, undefined];
  }
  if (users === undefined || users.length === 0) throw new TypeError("The document declares a user: pass at least one in `users`");
  for (const [index, user] of users.entries()) checkPayload(schema.user, user, ["users", index]);
  return users.length === 1 ? [users[0], users[0]] : users;
}

/** Runs lists of steps, each on a new server. */
class Runner<S extends SchemaShape, U, A extends Actions<S, U>> {
  commits = 0;
  readonly actions: Map<string, number>;
  readonly reasons = new Map<string, number>();
  private readonly schema: DocumentSchema<S, U>;
  private readonly options: TestRulesOptions<S, U, A>;
  private readonly users: readonly (U | undefined)[];
  private failure: Failure | undefined;
  /** Whether the last batch the rules saw changed a key: deleting one that is not there changes nothing. */
  private keysChanged = false;
  /** The app's function that is running, to name it if it throws. */
  private running: string | undefined;

  constructor(schema: DocumentSchema<S, U>, options: TestRulesOptions<S, U, A>, users: readonly (U | undefined)[], actions: readonly string[]) {
    this.schema = schema;
    this.options = options;
    this.users = users;
    this.actions = new Map(actions.map((name) => [name, 0]));
  }

  /** A server with the app's rules, then the caller's: these see exactly what is about to be committed. */
  private open() {
    const { server = {}, rules } = this.options;
    const { resolve, checks = {}, actions } = server;
    const paths = Object.keys(this.schema.definition), keyed = paths.filter((path) => this.isKeyed(path));
    const watched = Object.entries<ServerCheck<S, U>>(checks).map(([name, check]) => [name, {
      paths: check.paths,
      test: (context: ServerCheckContext<S, U>) => {
        this.running = `The check ${name}`;
        const result = check.test(context);
        this.running = undefined;
        return result;
      },
    }] as const);
    const tested = Object.entries(rules).map(([name, rule]) => [`rule ${name}`, {
      paths, test: (context: ServerCheckContext<S, U>): undefined => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The paths of Maps and counterMap()s.
        this.keysChanged = keyed.some((path) => context.changedKeys(path as Parameters<typeof context.changedKeys>[0]).size > 0);
        this.failure ??= broken(name, rule, context);
      },
    }] as const);
    return createServer(this.schema, {
      ...(actions === undefined ? {} : { actions }),
      ...(resolve === undefined ? {} : {
        resolve: (context) => {
          this.running = "resolve";
          const operations = resolve(context);
          this.running = undefined;
          return operations;
        },
      }),
      checks: Object.fromEntries<ServerCheck<S, U>>([...watched, ...tested]),
      onActionError: (cause, batch) => {
        this.failure ??= { kind: `action ${batch.action?.name}`, message: `The action ${batch.action?.name} throws on the server`, cause };
      },
    });
  }

  private isKeyed(path: string): boolean {
    const kind = this.schema.definition[path]?.kind;
    return kind === "map" || kind === "counterMap";
  }

  private begin() {
    const server = this.open(), { start } = this.options;
    if (start !== undefined) server.write(start);
    return server;
  }

  /** The document each run starts from. */
  start(): DocumentState<S> {
    return createClient(this.schema, { clientId: "start", snapshot: this.begin().snapshot(), onBatch() {} }).state;
  }

  /** A rule that the start breaks would be blamed on the first edit. */
  checkStart(): void {
    const state = this.start(), batch: ClientBatch<DocumentOperation<S>> = { clientId: "start", seq: 1, baseSeq: 0, operations: [] };
    for (const [name, rule] of Object.entries(this.options.rules)) {
      const failure = broken<S, U>(name, rule, {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Undefined only when the document declares no user.
        user: this.users[0] as U, batch, before: state, after: state, changedKeys: () => new Set(),
      });
      if (failure !== undefined) throw new Error(`${name} does not hold for the document that start() writes\n\n${describe(failure.cause)}`, { cause: failure.cause });
    }
  }

  run(steps: readonly Step[], count: boolean): Run {
    this.failure = undefined;
    const server = this.begin(), log: string[] = [];
    const writers = this.users.map((user, index) => {
      const outbox: ClientBatch<DocumentOperation<S>>[] = [];
      const doc = createClient(this.schema, {
        clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { outbox.push(batch); },
        ...(user === undefined ? {} : { user }),
      });
      return { user, doc, outbox, name: nameOf(user, index), seen: doc.checkpoint().snapshot.serverSeq };
    });
    type Writer = (typeof writers)[number];

    const receive = (writer: Writer) => {
      for (const commit of server.commitsSince(writer.seen)!) {
        writer.doc.receive(commit);
        writer.seen = commit.serverSeq;
      }
    };
    const send = (writer: Writer) => {
      for (const batch of writer.outbox.splice(0)) {
        receive(writer);
        // Another edit made it impossible, such as an update of a key that is gone: the page drops it.
        if (writer.doc.replayConflict?.batch.seq === batch.seq) {
          server.reject(batch);
          continue;
        }
        try {
          const { commit } = server.receive(batch, writer.user === undefined ? {} : { user: writer.user });
          if (count) this.count(batch, commit.operations.some(({ path }) => this.keysChanged || !this.isKeyed(path)), commit.reason?.code);
        } catch (cause) {
          const what = this.running ?? "The server";
          this.failure ??= { kind: what, message: `${what} throws`, cause };
        } finally {
          this.running = undefined;
        }
        if (this.failure !== undefined) return;
      }
      receive(writer);
    };

    for (const step of steps) {
      const writer = writers[step.writer]!;
      if (!step.offline) receive(writer);
      const calls = this.edit(writer.doc, step);
      if (calls.length > 0) log.push(`${writer.name}${step.offline ? ", offline" : ""}: ${calls.join("; ")}`);
      if (!step.offline) send(writer);
      if (this.failure !== undefined) return { failure: this.failure, log };
    }
    for (const writer of writers) {
      if (writer.outbox.length > 0) log.push(`${writer.name} is online again`);
      send(writer);
      if (this.failure !== undefined) return { failure: this.failure, log };
    }
    return { failure: undefined, log };
  }

  /** Makes a step's edits on the page, and returns them as code. */
  private edit(doc: ClientDocument<S>, { edits, action }: Step): string[] {
    if (doc.replayConflict !== null) return []; // The page cannot be edited until that batch is dropped.
    try {
      if (action !== undefined) {
        const { batch } = doc.act(this.options.server!.actions![action.name]!, action.args);
        return batch === undefined ? [] : [`act(${action.name}, ${JSON.stringify(action.args)})`];
      }
      return doc.transact(() => edits.flatMap(({ path, make }) => {
        const call = make(doc.state[path]);
        return call === undefined ? [] : [`${path}.${call[0]}(${call.slice(1).map((value) => JSON.stringify(value)).join(", ")})`];
      }));
    } catch {
      return []; // A value the schema refuses, or an action that cannot run on what the page shows. Nothing was sent.
    }
  }

  private count({ action }: ClientBatch, changed: boolean, code: string | undefined): void {
    if (changed) this.commits++;
    if (changed && action !== undefined) this.actions.set(action.name, (this.actions.get(action.name) ?? 0) + 1);
    if (code !== undefined) this.reasons.set(code, (this.reasons.get(code) ?? 0) + 1);
  }
}

/** Runs a rule; returns the failure if it does not hold. */
function broken<S extends SchemaShape, U>(
  name: string, rule: (context: ServerCheckContext<S, U>) => undefined, context: Omit<ServerCheckContext<S, U>, "reject">
): Failure | undefined {
  let result: unknown;
  try {
    result = rule({ ...context, reject(detail) { throw new Error(detail === undefined ? "reject()" : `reject(${JSON.stringify(detail)})`); } });
  } catch (cause) {
    return { kind: `rule ${name}`, message: `${name} does not hold`, cause };
  }
  if (result === undefined) return undefined;
  // A boolean or a promise would let everything through.
  void Promise.resolve(result).catch(() => {});
  return { kind: `rule ${name}`, message: `${name} returned a value`, cause: new TypeError("A rule must be synchronous and return nothing; throw when it does not hold") };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? String(cause) : `Thrown: ${JSON.stringify(cause)}`;
}

function nameOf(user: unknown, index: number): string {
  if (typeof user === "object" && user !== null && "id" in user && typeof user.id === "string") return user.id;
  return user === undefined ? `writer ${index + 1}` : JSON.stringify(user);
}

/** Leaves out steps and edits, and takes writers online, for as long as the same thing goes wrong. */
function shorten(steps: readonly Step[], found: Run, run: (steps: readonly Step[]) => Run): Run {
  const kind = found.failure!.kind;
  const accept = (next: readonly Step[]): boolean => {
    const result = run(next);
    if (result.failure?.kind !== kind) return false;
    [steps, found] = [next, result];
    return true;
  };
  for (let again = true; again;) {
    again = false;
    for (let at = steps.length - 1; at >= 0; at--) if (accept(steps.toSpliced(at, 1))) again = true;
    for (let at = 0; at < steps.length; at++) {
      if (steps[at]!.offline && accept(steps.with(at, { ...steps[at]!, offline: false }))) again = true;
      for (let edit = steps[at]!.edits.length - 1; edit >= 0 && steps[at]!.edits.length > 1; edit--) {
        if (accept(steps.with(at, { ...steps[at]!, edits: steps[at]!.edits.toSpliced(edit, 1) }))) again = true;
      }
    }
  }
  return found;
}

/** Numbers that are the same for the same seed and run, on any machine. */
function random(seed: number, run: number): Picker {
  let state = (Math.imul(seed, 0x9e3779b1) ^ Math.imul(run + 1, 0x85ebca6b)) >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

function oneOf<T>(pick: Picker, values: readonly T[]): T | undefined {
  return values[pick(values.length)];
}

function isObject(value: unknown): value is Readonly<Record<string, JsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value`, or half of the time one like it. The schemas refuse what is not valid. */
function vary(pick: Picker, pool: Pool, value: JsonValue): JsonValue {
  if (pick(2) === 0) return value;
  if (!isObject(value)) return varyField(pick, pool, value, undefined);
  return Object.fromEntries(Object.entries(value).map(([name, field]) =>
    [name, pick(2) === 0 ? field : varyField(pick, pool, field, pool.fields.get(name))]));
}

function varyField(pick: Picker, pool: Pool, value: JsonValue, others: readonly JsonValue[] | undefined): JsonValue {
  if (typeof value === "string" && pool.ids.includes(value) && pick(4) > 0) return oneOf(pick, pool.ids)!;
  if (others !== undefined && pick(4) > 0) return oneOf(pick, others)!;
  if (typeof value === "number") return [0, 1, -value, value + 1, value * 10][pick(5)]!;
  return typeof value === "boolean" ? !value : value;
}

/** An edit of one collection. What depends on its state, such as an index, is worked out when it is made. */
function editOf(pick: Picker, pool: Pool, path: string, { kind }: CollectionSchema): Edit["make"] {
  const at = pick(2 ** 30), to = pick(2 ** 30), key = oneOf(pick, pool.ids)!;
  const values = pool.values.get(path) ?? [], sample = oneOf(pick, values);
  const value = sample === undefined ? undefined : vary(pick, pool, sample);
  const step = typeof sample === "number" && pick(2) === 0 ? sample + 1 : [1, 1, 5][pick(3)]!, amount = pick(2) === 0 ? step : -step;
  switch (kind) {
    case "value": return on<Value<JsonValue>>((collection) => {
      if (value === undefined) return undefined;
      collection.set(value);
      return ["set", value];
    });
    case "list": {
      const method = oneOf(pick, ["insert", "set", "delete", "move"] as const)!;
      return on<List<JsonValue>>((list) => {
        const index = at % (method === "insert" ? list.length + 1 : Math.max(1, list.length));
        if (method === "insert" || method === "set") {
          if (value === undefined || (method === "set" && list.length === 0)) return undefined;
          list[method](index, value);
          return [method, index, value];
        }
        if (list.length === 0) return undefined;
        if (method === "delete") {
          list.delete(index);
          return [method, index];
        }
        list.move(index, to % list.length);
        return [method, index, to % list.length];
      });
    }
    case "map": {
      const method = oneOf(pick, ["set", "update", "delete"] as const)!;
      const field = isObject(value) ? oneOf(pick, Object.keys(value)) : undefined;
      return on<MapCollection<JsonValue>>((map) => {
        if (method === "delete") {
          map.delete(key); // Recorded even when the key is not here: another writer may have added it.
          return [method, key];
        }
        if (value === undefined) return undefined;
        if (method === "set") {
          map.set(key, value);
          return [method, key, value];
        }
        if (!isObject(value) || field === undefined) return undefined;
        const fields = { [field]: value[field]! };
        return map.update(key, fields) ? [method, key, fields] : undefined;
      });
    }
    case "counter": return on<Counter>((counter) => {
      counter.add(amount);
      return ["add", amount];
    });
    case "counterMap": {
      const reset = pick(4) === 0;
      return on<CounterMap>((counters) => {
        if (reset) counters.delete(key);
        else counters.add(key, amount);
        return reset ? ["delete", key] : ["add", key, amount];
      });
    }
    case "text": return on(textEdit(pick, pool.texts.get(path)!, at, to));
    default: throw new TypeError(`Unknown kind of collection: ${String(kind satisfies never)}`);
  }
}

function textEdit(pick: Picker, { text, marks, blocks, embeds }: TextPool, at: number, to: number) {
  const method = oneOf(pick, [
    "insert", "insert", "delete", ...(marks.length > 0 ? ["format"] as const : []),
    ...(blocks.length > 0 ? ["formatBlocks", "moveBlocks"] as const : []), ...(embeds.length > 0 ? ["insertEmbed"] as const : []),
  ] as const)!;
  const typed = oneOf(pick, text)!, remove = pick(4) === 0;
  const [name, values] = oneOf(pick, method === "format" ? marks : method === "insertEmbed" ? embeds : blocks) ?? ["", []];
  const value = oneOf(pick, values) ?? null;
  return (doc: Text<MarkShape, BlockShape, EmbedShape>): Call | undefined => {
    if (method === "insert" || method === "insertEmbed") {
      const index = at % (doc.length + 1);
      if (method === "insert") {
        doc.insert(index, typed);
        return [method, index, typed];
      }
      doc.insertEmbed(index, name, value ?? {});
      return [method, index, name, value];
    }
    if (method === "moveBlocks") {
      const { length } = doc.blocks(), index = at % length, target = to % (length + 1);
      if (target === index || target === index + 1) return undefined;
      doc.moveBlocks(index, 1, target);
      return [method, index, 1, target];
    }
    if (doc.length === 0) return undefined;
    const index = at % doc.length, count = 1 + to % (doc.length - index);
    if (method === "delete") {
      doc.delete(index, count);
      return [method, index, count];
    }
    const given = remove ? null : value;
    doc[method](index, count, name, given);
    return [method, index, count, name, given];
  };
}

/** Says which collection an edit is for: the schema's kind tells. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- It types the edit's parameter where it is written.
function on<T>(edit: (collection: T) => Call | undefined): Edit["make"] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- editOf() chooses the edit by the kind of the collection's schema.
  return (collection) => edit(collection as T);
}

/** Collects the candidates. Samples that a schema refuses throw: they are a mistake in the test. */
function collect<S extends SchemaShape>(
  { definition }: DocumentSchema<S>, start: DocumentState<S>, samples: object, args: readonly JsonValue[]
): Pool {
  const values = new Map<string, JsonValue[]>(), texts = new Map<string, TextPool>();
  const ids = new Set<string>(NEW_IDS), given = new Map<string, unknown>(Object.entries(samples));
  for (const path of given.keys()) if (!Object.hasOwn(definition, path)) throw new Error(`Unknown document path: ${path}`);
  for (const [path, schema] of Object.entries<CollectionSchema>(definition)) {
    const collection: unknown = start[path], sample = given.get(path);
    if (schema.kind === "text") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The schema's kind tells the collection and the samples.
      texts.set(path, collectText(path, schema, collection as Text<MarkShape, BlockShape, EmbedShape>, sample ?? {}));
      continue;
    }
    const isMap = schema.kind === "map" || schema.kind === "counterMap";
    const own: JsonValue[] = [];
    if (isMap) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- As above.
      for (const [key, value] of [...collection as Iterable<[string, JsonValue]>, ...Object.entries((sample ?? {}) as Record<string, JsonValue>)]) {
        ids.add(key);
        own.push(value);
      }
    } else {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- As above.
      own.push(...(schema.kind === "list" ? collection as Iterable<JsonValue> : [(collection as { readonly value: JsonValue }).value]), ...(sample ?? []) as readonly JsonValue[]);
      if (schema.kind === "list") for (const value of own) if (typeof value === "string") ids.add(value);
    }
    if ("payload" in schema) for (const value of own) checkPayload(schema.payload, value, ["samples", path]);
    values.set(path, unique(own));
  }
  const fields = new Map<string, JsonValue[]>();
  for (const value of [...args, ...[...values.values()].flat()]) {
    if (!isObject(value)) continue;
    for (const [name, field] of Object.entries(value)) fields.set(name, unique([...fields.get(name) ?? [], field]));
  }
  // A List of IDs takes any of them.
  for (const [path, own] of values) {
    if (definition[path]?.kind === "list" && own.some((value) => typeof value === "string")) values.set(path, unique([...own, ...ids]));
  }
  return { values, fields, ids: [...ids], texts };
}

interface TextSamples {
  readonly text?: readonly string[];
  readonly marks?: Readonly<Record<string, readonly JsonValue[]>>;
  readonly blocks?: Readonly<Record<string, readonly JsonValue[]>>;
  readonly embeds?: Readonly<Record<string, readonly JsonValue[]>>;
}

function collectText(
  path: string, schema: TextSchema<MarkShape, BlockShape, EmbedShape>, start: Text<MarkShape, BlockShape, EmbedShape>, samples: TextSamples
): TextPool {
  const delta = start.toDelta();
  /** For each key: the samples, what the start uses, and simple values that its schema accepts. */
  const valuesOf = (
    shape: Readonly<Record<string, { readonly payload?: StandardSchemaV1 }>> | undefined, given: TextSamples["marks"],
    used: readonly Readonly<Record<string, JsonValue | undefined>>[], simple: readonly JsonValue[]
  ) => Object.entries(shape ?? {}).flatMap(([key, { payload }]) => {
    const own = given?.[key] ?? [];
    for (const value of own) checkPayload(payload, value, ["samples", path, key]);
    const accepted = simple.filter((value) => accepts(payload, value));
    const all = unique([...own, ...used.flatMap(({ [key]: value }) => value === undefined ? [] : [value]), ...accepted]);
    return all.length === 0 ? [] : [[key, all] as const];
  });
  return {
    text: ["a", "b", " ", "\n", ...samples.text ?? []],
    marks: valuesOf(schema.marks, samples.marks, delta.map(({ attributes }) => attributes ?? {}), [true, 1, "a"]),
    blocks: valuesOf(schema.blocks, samples.blocks, start.blocks().map(({ attributes }) => attributes), [true, 1, "a"]),
    embeds: valuesOf(schema.embeds, samples.embeds, delta.flatMap(({ insert }) => typeof insert === "string" ? [] : [insert]), []),
  };
}

function accepts(payload: StandardSchemaV1 | undefined, value: JsonValue): boolean {
  try {
    checkPayload(payload, value, []);
    return true;
  } catch {
    return false;
  }
}

function unique(values: readonly JsonValue[]): JsonValue[] {
  return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}
