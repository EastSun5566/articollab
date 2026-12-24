// Edits with a name, which the page runs at once and the server runs again on its own state.
import { copyJsonValue, jsonPointer } from "./json.ts";
import { checkPayload, type PayloadOf, type PayloadSchema } from "./payload.ts";
import type { CommitReason, DocumentState } from "./runtime.ts";
import { DocumentSchema, type JsonValue, type SchemaShape } from "./schema.ts";

/** An action as a batch carries it, next to the operations its writer's run made. */
export interface BatchAction {
  readonly name: string;
  readonly args: JsonValue;
}

export interface ActionContext<U = unknown> {
  /**
   * Who runs the action, as the document declares it: on the server, whom it authenticated; on the
   * page, what the page says.
   */
  readonly user: U;
  /**
   * Refuses the action and undoes its edits. The writer receives `code` and `detail` as the reason;
   * when the server's run refuses, every writer can read it.
   */
  readonly refuse: (code: string, detail?: JsonValue) => never;
}

/** What an action does: `defineActions()` gives it a name. */
export interface ActionDefinition<S extends SchemaShape, A extends PayloadSchema, U = unknown> {
  /** Validates the arguments, on the page and on the server. */
  readonly args: A;
  /**
   * Edits the document. It runs on the page and again on the server, whose state can differ, so read
   * what you need from `state`, and pass random values and the time as arguments. Synchronous.
   */
  run(state: DocumentState<S>, args: PayloadOf<A>, context: ActionContext<U>): undefined;
}

/** An action for `doc.act()`. Make it with `defineActions()`. */
export interface Action<S extends SchemaShape, A extends PayloadSchema = PayloadSchema, U = unknown> extends ActionDefinition<S, A, U> {
  readonly name: string;
}

/**
 * Names the actions of a document. Share the result between the page, which passes one to
 * `doc.act()`, and the server, which gets them all: `createServer(schema, { actions })`.
 */
export function defineActions<S extends SchemaShape, U, const A extends Readonly<Record<string, PayloadSchema>>>(
  schema: DocumentSchema<S, U>, definitions: { readonly [K in keyof A]: ActionDefinition<S, A[K], U> }
): { readonly [K in keyof A]: Action<S, A[K], U> } {
  if (!(schema instanceof DocumentSchema)) throw new TypeError("defineActions() needs the document's schema");
  if (typeof definitions !== "object" || definitions === null) throw new TypeError("Actions must be an object of named actions");
  const actions = Object.entries<ActionDefinition<S, PayloadSchema>>(definitions).map(([name, definition]) => {
    requireAction(name, definition);
    return [name, Object.freeze({
      name, args: definition.args,
      run: (state: DocumentState<S>, args: JsonValue, context: ActionContext) => definition.run(state, args, context),
    })] as const;
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each action keeps its definition's name and argument schema.
  return Object.freeze(Object.fromEntries(actions)) as unknown as { readonly [K in keyof A]: Action<S, A[K], U> };
}

function requireAction(name: string, action: unknown): void {
  if (name === "") throw new TypeError("An action needs a name");
  if (typeof action !== "object" || action === null || !("run" in action) || typeof action.run !== "function" ||
    !("args" in action) || (typeof action.args !== "object" && typeof action.args !== "function") || action.args === null ||
    !("~standard" in action.args)) {
    throw new TypeError(`Action ${name} needs a run function and a Standard Schema for its args`);
  }
}

/** The server's actions by name, validated when it is created rather than at the first batch. */
export function actionEntries<S extends SchemaShape>(
  actions: Readonly<Record<string, Action<S>>> | undefined
): ReadonlyMap<string, Action<S>> {
  if (actions === undefined) return new Map();
  if (typeof actions !== "object" || actions === null || Array.isArray(actions)) {
    throw new TypeError("actions must be an object of named actions");
  }
  const entries = Object.entries(actions);
  for (const [name, action] of entries) requireAction(name, action);
  return new Map(entries);
}

/** The arguments as the batch carries them: a frozen copy the action's schema accepts. */
export function actionArgs(name: string, schema: PayloadSchema, args: unknown): JsonValue {
  const copy = copyJsonValue(args, [], (path, message) => {
    throw new TypeError(`Invalid arguments of action ${name} at ${jsonPointer(path)}: ${message}`);
  });
  checkPayload(schema, copy, [name]);
  return copy;
}

/** Thrown out of the transaction of an action that refused, to undo its edits. */
export class ActionRefusal extends Error {
  readonly reason: CommitReason;

  constructor(name: string, reason: CommitReason) {
    super(`Action ${name} refused: ${reason.code}`);
    this.reason = reason;
  }
}

/** Runs an action inside a transaction; throws `ActionRefusal` if it refuses, also when it caught that itself. */
export function runAction<S extends SchemaShape>(
  name: string, action: Action<S>, state: DocumentState<S>, args: JsonValue, user: unknown,
  makeReason: (code: string, detail: JsonValue | undefined) => CommitReason
): void {
  let refusal: ActionRefusal | undefined, running = true;
  const refuse = (code: string, detail?: JsonValue): never => {
    if (!running) throw new Error(`Action ${name} called refuse() after it returned`);
    if (typeof code !== "string" || code === "") throw new TypeError("refuse() needs a non-empty code");
    refusal ??= new ActionRefusal(name, makeReason(code, detail));
    throw refusal;
  };
  let result: unknown;
  try {
    result = action.run(state, args, Object.freeze({ refuse, user }));
  } catch (error) {
    if (refusal === undefined) throw error;
  } finally {
    running = false;
  }
  if (refusal !== undefined) throw refusal;
  // What a promise does later would be lost.
  if (result !== undefined) {
    void Promise.resolve(result).catch(() => {});
    throw new TypeError(`Action ${name} must be synchronous and return nothing`);
  }
}
