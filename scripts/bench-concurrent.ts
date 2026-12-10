// What the resolver's `concurrent` helpers cost on long text with long histories. Two writers make
// `commits` commits in the middle of a fragmented Text while a third, the one measured, has seen
// none of them: every retained commit is concurrent with its batch, the worst case.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import type { ClientBatch, ClientDocument, DocumentOperation, ServerResolver, TextSchema } from "@articollab/core";

import { fragmentedEdits, inGroups } from "./fragmented-text.ts";

type Api = typeof import("@articollab/core");
type Shape = { body: TextSchema };
type Batch = ClientBatch<DocumentOperation<Shape>>;

export const concurrentScenarios = ["receive-baseline", "inside-typing", "inside-deletion", "lost-replacement", "follow-moves"] as const;
export type ConcurrentScenario = typeof concurrentScenarios[number];

export interface ConcurrentResult {
  readonly size: number;
  readonly commits: number;
  readonly scenario: ConcurrentScenario;
  readonly unit: "ms/op";
  readonly samples: readonly number[];
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** What the helper found in the measured batch: element IDs, runs or operations added; 0 for the baseline. */
  readonly found: number;
  readonly checkpointBytes: number;
}

export function concurrentSettings(smoke: boolean) {
  return smoke
    ? { sizes: [256], commits: [2, 8], samples: 2, warmups: 1 }
    : { sizes: [10_000, 100_000], commits: [10, 100, 1_000], samples: 5, warmups: 1 };
}

/** Where the writers edit, in code points of the original text. */
function regions(size: number) {
  const middle = Math.floor(size / 2);
  return { replaced: middle - 10, pair: middle, edited: middle + 20 };
}

function fixture(api: Api, size: number, commits: number) {
  const schema = api.defineDocument({ body: api.text() });
  const seed = api.createServer(schema, { maxHistory: 0 });
  const author = api.createClient(schema, { clientId: seed.openClient(),
    onBatch(batch) { author.receive(seed.receive(batch).commit); } });
  const { inserts, deletes, value } = fragmentedEdits(size);
  inGroups(inserts, inserts.length, (group) => author.transact(() => {
    for (const insert of group) author.state.body.insert(insert.position, insert.value);
  }));
  inGroups(deletes, deletes.length, (group) => author.transact(() => {
    for (const position of group) author.state.body.delete(position);
  }));
  assert.equal(author.state.body.toString(), value);
  // The edited region is a paragraph of its own, for a move to take along what is typed in it.
  const { edited: start } = regions(size);
  author.state.body.insert(Math.min(start + 150, author.state.body.length), "\n");
  author.state.body.insert(start, "\n");

  const server = api.createServer(schema, { maxHistory: commits + 1, checkpoint: seed.checkpoint() });
  const original = server.snapshot();
  const open = (clientId = server.openClient()) => {
    const outbox: Batch[] = [];
    const doc = api.createClient(schema, { clientId, snapshot: original, onBatch(batch) { outbox.push(batch); } });
    return { doc, outbox, seen: original.serverSeq };
  };
  const [first, second] = [open(), open()];
  const measuredId = server.openClient();
  const catchUp = (writer: { doc: ClientDocument<Shape>; seen: number }) => {
    for (const commit of server.commitsSince(writer.seen)!) {
      writer.doc.receive(commit);
      writer.seen = commit.serverSeq;
    }
  };
  const { replaced, pair } = regions(size), edited = start + 1;
  // The setup commit: replace a word, and delete two neighbouring characters.
  first.doc.transact(() => {
    first.doc.state.body.delete(replaced, 5);
    first.doc.state.body.insert(replaced, "ABCDE");
    first.doc.state.body.delete(pair, 2);
  });
  server.receive(first.outbox.shift()!);
  catchUp(first);
  // Then the writers take turns, each editing before it catches up, so neighbouring commits are
  // concurrent with each other too: two turns of typing, then two of deleting, and so on.
  let state = 7;
  const choose = (bound: number) => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) % bound;
  };
  for (let turn = 0; turn < commits - 1; turn++) {
    const writer = turn % 2 === 0 ? second : first;
    const body = writer.doc.state.body;
    const at = Math.min(edited + choose(90), body.length - 3);
    if (turn % 4 < 2) body.insert(at, "y".repeat(1 + choose(3)));
    else body.delete(at, 1 + choose(3));
    server.receive(writer.outbox.shift()!);
    catchUp(writer);
  }

  // Each batch is the measured writer's first, made on the original text.
  const batch = (edit: (body: ClientDocument<Shape>["state"]["body"]) => void) => {
    const measured = open(measuredId);
    measured.doc.transact(() => { edit(measured.doc.state.body); });
    assert.equal(measured.outbox.length, 1);
    return measured.outbox[0]!;
  };
  const deletion = batch((body) => { body.delete(edited, 100); });
  const batches: Record<ConcurrentScenario, Batch> = {
    "receive-baseline": deletion,
    "inside-deletion": deletion,
    "inside-typing": batch((body) => { body.insert(pair + 1, "u"); }),
    "lost-replacement": batch((body) => { body.delete(replaced, 5); body.insert(replaced, "VWXYZ"); }),
    // The edited paragraph to the top: what the other writers typed in it is typed again in its copy.
    "follow-moves": batch((body) => { body.moveBlocks(1, 1, 0); }),
  };
  assert.equal(server.checkpoint().history.length, commits);
  return { schema, checkpointJson: JSON.stringify(server.checkpoint()), batches };
}

function resolver(scenario: ConcurrentScenario, commits: number, found: { count: number }): ServerResolver<Shape> {
  return ({ batch, concurrent }) => {
    if (scenario === "receive-baseline") return batch.operations;
    // The whole retained history is concurrent with the batch, or the numbers measure less than they claim.
    assert.equal(concurrent?.commits.length, commits);
    found.count = scenario === "lost-replacement"
      ? concurrent.lostReplacements("body", batch.operations).length
      : scenario === "follow-moves"
        ? concurrent.followMoves("body", batch.operations).length - batch.operations.length
        : concurrent.textInsideDeletions("body", batch.operations).length;
    return batch.operations;
  };
}

export async function concurrentWorker(size: number, commits: number, scenario: ConcurrentScenario, smoke: boolean): Promise<ConcurrentResult> {
  const loaded: unknown = await import(import.meta.resolve("@articollab/core"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The built self-package has the API checked against source types.
  const api = loaded as Api;
  const config = concurrentSettings(smoke);
  const { schema, checkpointJson, batches } = fixture(api, size, commits);
  const found = { count: 0 };
  const trial = () => {
    // Restoring the server is outside the timing; only receiving the batch is timed.
    const checkpoint = api.decodeServerCheckpoint(schema, JSON.parse(checkpointJson));
    const server = api.createServer(schema, { maxHistory: commits + 1, checkpoint, resolve: resolver(scenario, commits, found) });
    found.count = 0;
    const start = performance.now();
    server.receive(batches[scenario]);
    return performance.now() - start;
  };
  for (let index = 0; index < config.warmups; index++) trial();
  const samples = Array.from({ length: config.samples }, trial), sorted = samples.toSorted((a, b) => a - b);
  // Each workload must exercise what it names.
  if (scenario === "receive-baseline") assert.equal(found.count, 0);
  else if (scenario === "inside-typing" || scenario === "lost-replacement") assert.equal(found.count, 1, scenario);
  else assert.ok(found.count > 0, scenario);
  const midpoint = Math.floor(sorted.length / 2);
  return { size, commits, scenario, unit: "ms/op", samples, min: sorted[0]!, max: sorted.at(-1)!,
    median: sorted.length % 2 === 0 ? (sorted[midpoint - 1]! + sorted[midpoint]!) / 2 : sorted[midpoint]!,
    found: found.count, checkpointBytes: Buffer.byteLength(checkpointJson, "utf8") };
}
