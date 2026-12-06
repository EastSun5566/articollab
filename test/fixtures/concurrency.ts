// Runs two writers' concurrent edits through one server in both arrival orders, and checks that
// everyone ends with the same document. The scenarios in concurrency-scenarios.test.ts use it.
import assert from "node:assert/strict";

import {
  createClient, createServer,
  type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentSchema, type SchemaShape, type ServerResolver,
} from "@articollab/core";

type Edit<S extends SchemaShape> = (doc: ClientDocument<S>) => void;

export interface Scenario<S extends SchemaShape, V> {
  /** Edits made and committed before A and B start; both start from the result. */
  readonly setup?: Edit<S>;
  /** Writer A's edits. Each edit made outside a transaction is its own batch. */
  readonly a: Edit<S>;
  /** Writer B's edits, made from the same starting document as A's. */
  readonly b: Edit<S>;
  /** What to compare and return: a JSON value read from a document. */
  readonly view: (doc: ClientDocument<S>) => V;
  readonly resolve?: ServerResolver<S>;
  /**
   * "grouped" (the default): one writer's batches all arrive before the other's, as when a writer
   * was offline. "interleaved": they alternate, one batch each, as when both type online.
   */
  readonly arrival?: "grouped" | "interleaved";
}

export interface Outcome<V> {
  /** The document every writer and the server agree on. */
  readonly view: V;
  /** How many of each writer's batches the server rejected. */
  readonly rejected: { readonly a: number; readonly b: number };
}

/** The result when A's batches reach the server first (`ab`) and when B's do (`ba`). */
export function concurrent<S extends SchemaShape, V>(schema: DocumentSchema<S>, scenario: Scenario<S, V>): { ab: Outcome<V>; ba: Outcome<V> } {
  return { ab: run(schema, scenario, "ab"), ba: run(schema, scenario, "ba") };
}

function run<S extends SchemaShape, V>(schema: DocumentSchema<S>, scenario: Scenario<S, V>, order: "ab" | "ba"): Outcome<V> {
  type Batch = ClientBatch<DocumentOperation<S>>;
  const server = createServer(schema, scenario.resolve === undefined ? {} : { resolve: scenario.resolve });
  const writer = () => {
    const outbox: Batch[] = [];
    const doc = createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return { doc, outbox };
  };

  if (scenario.setup !== undefined) {
    const seed = writer();
    scenario.setup(seed.doc);
    for (const batch of seed.outbox) server.receive(batch);
  }
  const a = writer(), b = writer();
  scenario.a(a.doc);
  scenario.b(b.doc);

  const [first, second] = order === "ab" ? [a, b] : [b, a];
  const arrivals: { from: "a" | "b"; batch: Batch }[] = [];
  const tagged = (from: typeof a) => from.outbox.map((batch) => ({ from: from === a ? "a" as const : "b" as const, batch }));
  const [one, two] = [tagged(first), tagged(second)];
  if (scenario.arrival === "interleaved") {
    for (let index = 0; index < Math.max(one.length, two.length); index++) arrivals.push(...one.slice(index, index + 1), ...two.slice(index, index + 1));
  } else {
    arrivals.push(...one, ...two);
  }

  const rejected = { a: 0, b: 0 };
  for (const { from, batch } of arrivals) {
    const { commit } = server.receive(batch);
    if (commit.operations.length === 0 && batch.operations.length > 0) rejected[from]++;
    a.doc.receive(commit);
    b.doc.receive(commit);
  }

  const reader = createClient(schema, { clientId: "reader", snapshot: server.snapshot(), onBatch() { throw new Error("The reader does not edit"); } });
  const view = scenario.view(reader);
  assert.deepEqual(scenario.view(a.doc), view, `${order}: writer A converges with the server`);
  assert.deepEqual(scenario.view(b.doc), view, `${order}: writer B converges with the server`);
  return { view, rejected };
}
