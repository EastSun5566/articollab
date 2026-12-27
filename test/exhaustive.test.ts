// Every way two writers can make three edits of a small document, compared at each step with a
// simple model of the rules. Random tests reach further, but can miss a rare order; this cannot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CollectionConflictError, counter, counterMap, createClient, createServer, decodeClientBatch, decodeClientCheckpoint, decodeServerCommit,
  defineDocument, list, map, text, value,
  type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentSchema, type SchemaShape, type ServerCommit,
} from "@articollab/core";

import { Model, type Operation } from "./fixtures/model.ts";

const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

interface Choices {
  /** A whole number below `count`: a different one in another run. */
  choose(count: number): number;
  /** Whether an earlier run already came this far with the same choices. */
  readonly repeated: boolean;
}

/** Runs `run` once for each way to answer its `choose()` calls, and returns how many there were. */
function everyChoice(run: (choices: Choices) => void): number {
  const path: { choice: number; readonly count: number }[] = [];
  let depth = 0;
  for (let runs = 1, changed = 0; ; runs++, changed = path.length) {
    depth = 0;
    run({
      choose(count) {
        if (depth === path.length) path.push({ choice: 0, count });
        const step = path[depth++]!;
        assert.equal(step.count, count, "a run must depend only on its choices");
        return step.choice;
      },
      get repeated() { return depth < changed; },
    });
    while (path.length > 0 && path.at(-1)!.choice === path.at(-1)!.count - 1) path.pop();
    if (path.length === 0) return runs;
    path.at(-1)!.choice++;
  }
}

/** An edit, and what it makes of the parts of the view that it is easy to tell for. */
interface Edit<S extends SchemaShape, V> {
  readonly name: string;
  readonly run: (doc: ClientDocument<S>) => void;
  readonly result: (view: V) => Partial<V>;
}

interface Scope<S extends SchemaShape, V extends object> {
  readonly schema: DocumentSchema<S>;
  readonly start: (doc: ClientDocument<S>) => void;
  /** The edits a writer who sees `view` can make; `label` differs for each edit of a run. */
  readonly edits: (view: V, label: string) => readonly Edit<S, V>[];
  readonly read: (doc: ClientDocument<S>) => V;
  readonly expected: (model: Model) => { readonly [K in keyof V]: unknown };
  /** Keeps a copy up to date from `observe()` events alone, and returns what it reads as. */
  readonly mirror: (doc: ClientDocument<S>) => () => V;
}

/**
 * Which edits, by whom, and which commits each writer had received when making them: the order of
 * the edits is the order in which the server gets them, and all that a writer sees follows from
 * when it receives commits. With `every`, the server may also refuse edits, commits may arrive as the
 * server's own objects instead of JSON, which take other paths through the core, and each view is
 * compared with that of a copy restored from the writer's checkpoint.
 */
function check<S extends SchemaShape, V extends object>(scope: Scope<S, V>, edits: number, every: boolean): number {
  type Batch = ClientBatch<DocumentOperation<S>>;
  type Commit = ServerCommit<DocumentOperation<S>>;
  const { schema, read, expected } = scope;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The operations of one schema are among those of all.
  const plain = (batch: { readonly operations: readonly DocumentOperation<S>[] }) => batch.operations as readonly unknown[] as readonly Operation[];

  let refuse = false;
  const resolve = ({ batch }: { readonly batch: Batch }) => (refuse ? [] : batch.operations);
  const origin = createServer(schema);
  const author = createClient(schema, { clientId: origin.openClient(), onBatch: (batch) => { origin.receive(batch); } });
  scope.start(author);
  const start = origin.commitsSince(0)!.map(plain);
  for (const _ of "AB") origin.openClient();
  const checkpoint = origin.checkpoint();

  return everyChoice((choices) => {
    const steps: string[] = [];
    try {
      const server = createServer(schema, { checkpoint, resolve });
      const commits: Commit[] = [];
      const parsed = !every || choices.choose(2) === 1;
      const writers = checkpoint.clients.slice(1).map(({ clientId }, index) => {
        const pending: Batch[] = [];
        let changes = 0;
        const doc = createClient(schema, { clientId, snapshot: checkpoint.snapshot, onBatch: (batch) => { pending.push(batch); } });
        doc.on("change", () => { changes++; });
        return { name: "AB"[index]!, doc, pending, seen: 0, mirror: scope.mirror(doc), get changes() { return changes; } };
      });
      type Writer = typeof writers[number];

      /** Compares what the writer sees with the model, a restored copy and its own mirror. */
      function compare(writer: Writer): V {
        const view = read(writer.doc);
        if (choices.repeated) return view;
        const { model, outcomes } = Model.replay([...start, ...commits.slice(0, writer.seen).map(plain), ...writer.pending.map(plain)]);
        assert.deepEqual(view, expected(model), `${writer.name} sees what the model does`);
        const conflict = outcomes.at(-1) === "conflict" ? writer.pending[outcomes.length - 1 - start.length - writer.seen] : undefined;
        assert.equal(writer.doc.replayConflict?.batch, conflict, `${writer.name} is blocked where the model is`);
        if (every) {
          const saved = writer.doc.checkpoint();
          const copy = createClient(schema, { clientId: saved.clientId, checkpoint: decodeClientCheckpoint(schema, json(saved)), onBatch() {} });
          assert.deepEqual(read(copy), view, `${writer.name} restored sees the same`);
        }
        assert.deepEqual(writer.mirror(), view, `${writer.name}'s observers were told of every change`);
        return view;
      }

      function receive(writer: Writer): void {
        const commit = commits[writer.seen++]!;
        steps.push(`${writer.name} receives ${writer.seen}`);
        const before = read(writer.doc), { changes } = writer;
        if (commit.source.clientId === writer.doc.checkpoint().clientId) writer.pending.shift();
        writer.doc.receive(parsed ? decodeServerCommit(schema, json(commit)) : commit);
        const view = compare(writer);
        if (JSON.stringify(view) !== JSON.stringify(before)) assert.ok(writer.changes > changes, `${writer.name} gets a change event`);
      }

      for (let edit = 1; edit <= edits; edit++) {
        // Writers are alike, so A makes the first edit.
        const writer = writers[edit === 1 ? 0 : choices.choose(2)]!;
        for (let count = choices.choose(commits.length - writer.seen + 1); count > 0; count--) receive(writer);
        if (writer.doc.replayConflict !== null) break; // It cannot edit.

        const before = read(writer.doc);
        const possible = scope.edits(before, String(edit));
        const { name, run, result } = possible[choices.choose(possible.length)]!;
        steps.push(`${writer.name} ${name}`);
        const sent = writer.pending.length;
        run(writer.doc);
        const view = compare(writer);
        assert.deepEqual(view, { ...view, ...result(before) }, `${writer.name}'s edit does what it says`);
        assert.equal(writer.pending.length, sent + 1);

        const batch = writer.pending.at(-1)!;
        const input = parsed ? decodeClientBatch(schema, json(batch)) : batch;
        // Runs of two edits show what refusing the last one does; with three it would only double the runs.
        refuse = every && (edit < edits || edits < 3) && choices.choose(2) === 1;
        const outcome = refuse ? "refused" : Model.replay([...start, ...commits.map(plain), plain(batch)]).outcomes.at(-1)!;
        steps.push(`the server gets it${outcome === "applied" ? "" : `: ${outcome}`}`);
        if (outcome === "conflict") {
          const saved = JSON.stringify(server.checkpoint());
          assert.throws(() => server.receive(input), CollectionConflictError);
          assert.equal(JSON.stringify(server.checkpoint()), saved, "a conflict changes nothing on the server");
        }
        const { commit } = outcome === "conflict" ? server.reject(input) : server.receive(input);
        assert.equal(commit.operations.length, outcome === "applied" ? batch.operations.length : 0);
        commits.push(commit);
      }

      for (const writer of writers) {
        while (writer.seen < commits.length) receive(writer);
        assert.equal(writer.doc.replayConflict, null);
        assert.deepEqual(writer.doc.checkpoint().snapshot, server.snapshot(), `${writer.name} ends with the server's document`);
      }
    } catch (cause) {
      throw new Error(`After: ${steps.join("; ")}`, { cause });
    }
  });
}

const all = process.env.EXHAUSTIVE === "all";

/** Runs one edit, then two and three: the first to fail is the shortest way to it. */
function explore<S extends SchemaShape, V extends object>(name: string, scope: Scope<S, V>): void {
  for (const edits of [1, 2, 3]) {
    it(`${name}: ${edits} edit${edits === 1 ? "" : "s"}`, (t) => {
      const began = performance.now();
      const runs = check(scope, edits, all || edits < 3);
      t.diagnostic(`${runs} runs in ${Math.round(performance.now() - began)} ms`);
    });
  }
}

const upTo = (count: number) => Array.from({ length: count }, (_, index) => index);

const Items = defineDocument({ items: list<string>() });
interface ListView { readonly items: readonly unknown[] }
type ListEdit = Edit<typeof Items.definition, ListView>;

type Attributes = Readonly<Record<string, unknown>>;
/** A Text's elements, the marks of each, and the attributes of each paragraph. */
interface TextView {
  readonly characters: readonly string[];
  readonly marks: readonly Attributes[];
  readonly paragraphs: readonly Attributes[];
}
const Marked = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });
const Paragraphs = defineDocument({ body: text({ blocks: { heading: {} } }) });
type MarkEdit = Edit<typeof Marked.definition, TextView>;
type ParagraphEdit = Edit<typeof Paragraphs.definition, TextView>;
type TextDocument = ClientDocument<typeof Marked.definition> | ClientDocument<typeof Paragraphs.definition>;

const wholeText = {
  read({ state: { body } }: TextDocument): TextView {
    const runs = body.toDelta();
    return {
      characters: runs.flatMap(({ insert }) => Array.from(insert)),
      marks: runs.flatMap(({ insert, attributes }) => Array.from(insert, () => ({ ...attributes }))),
      paragraphs: body.blocks().map(({ attributes }) => ({ ...attributes })),
    };
  },
  expected(model: Model): TextView {
    const characters = model.text.characters();
    return { characters: characters.map(([character]) => character), marks: characters.map(([, marks]) => marks), paragraphs: model.text.paragraphs() };
  },
  mirror(doc: TextDocument): () => TextView {
    const { characters, marks, paragraphs: [first] } = wholeText.read(doc);
    const elements = characters.map((character, index) => ({ character, marks: marks[index]!, paragraph: {} as Attributes }));
    let start = first!;
    doc.state.body.observe(({ changes, formats, blocks }) => {
      for (const { index, deleteCount, insert } of changes) {
        elements.splice(index, deleteCount, ...insert.map((character) => ({ character, marks: {}, paragraph: {} })));
      }
      for (const { index, count, attributes } of formats ?? []) for (const at of upTo(count)) elements[index + at]!.marks = { ...attributes };
      for (const { index, attributes } of blocks ?? []) {
        if (index === 0) start = { ...attributes };
        else elements[index - 1]!.paragraph = { ...attributes };
      }
    });
    return () => ({ characters: elements.map(({ character }) => character), marks: elements.map((element) => element.marks),
      paragraphs: [start, ...elements.filter(({ character }) => character === "\n").map(({ paragraph }) => paragraph)] });
  },
};

const Keyed = defineDocument({ entries: map<Record<string, string>>(), counts: counterMap(), count: counter(), single: value("") });
interface KeyedView {
  readonly entries: readonly [string, Readonly<Record<string, string>>][];
  readonly counts: readonly [string, number][];
  readonly count: number;
  readonly single: unknown;
}
type KeyedEdit = Edit<typeof Keyed.definition, KeyedView>;

describe("every small run of two writers", () => {
  explore<typeof Items.definition, ListView>("List", {
    schema: Items,
    start: ({ state: { items } }) => { items.push("a"); items.push("b"); },
    read: ({ state: { items } }) => ({ items: items.toArray() }),
    expected: (model) => ({ items: model.list.values() }),
    edits: ({ items }, label) => [
      ...upTo(items.length + 1).map((at): ListEdit => ({ name: `inserts at ${at}`,
        run: ({ state }) => { state.items.insert(at, label); }, result: () => ({ items: items.toSpliced(at, 0, label) }) })),
      ...upTo(items.length).flatMap((at): ListEdit[] => [
        { name: `deletes ${at}`, run: ({ state }) => { state.items.delete(at); }, result: () => ({ items: items.toSpliced(at, 1) }) },
        { name: `sets ${at}`, run: ({ state }) => { state.items.set(at, label); }, result: () => ({ items: items.with(at, label) }) },
        ...upTo(items.length).filter((to) => to !== at).map((to): ListEdit => ({ name: `moves ${at} to ${to}`,
          run: ({ state }) => { state.items.move(at, to); }, result: () => ({ items: items.toSpliced(at, 1).toSpliced(to, 0, items[at]) }) })),
      ]),
    ],
    mirror: ({ state }) => {
      const items: unknown[] = state.items.toArray();
      state.items.observe(({ changes }) => {
        for (const change of changes) {
          if (change.type === "splice") items.splice(change.index, change.deleteCount, ...change.insert);
          else if (change.type === "set") items[change.index] = change.value;
          else items.splice(change.to, 0, ...items.splice(change.from, 1));
        }
      });
      return () => ({ items });
    },
  });

  explore<typeof Marked.definition, TextView>("Text with marks", {
    schema: Marked,
    ...wholeText,
    start: ({ state }) => { state.body.insert(0, "ab"); },
    edits: ({ characters, marks }, label) => [
      // What is typed next to a mark has it or not, which only the model tells.
      ...upTo(characters.length + 1).map((at): MarkEdit => ({ name: `types at ${at}`,
        run: ({ state }) => { state.body.insert(at, label); }, result: () => ({ characters: characters.toSpliced(at, 0, label) }) })),
      ...upTo(characters.length).flatMap((from): MarkEdit[] => [
        { name: `deletes ${from}`, run: ({ state }) => { state.body.delete(from, 1); },
          result: () => ({ characters: characters.toSpliced(from, 1), marks: marks.toSpliced(from, 1) }) },
        { name: `clears ${from}`, run: ({ state }) => { state.body.format(from, 1, "bold", null); }, result: () => ({ characters, marks: marks.with(from, {}) }) },
        ...upTo(characters.length - from).map((more): MarkEdit => ({ name: `marks ${from} to ${from + more}`,
          run: ({ state }) => { state.body.format(from, more + 1, "bold", label); },
          result: () => ({ characters, marks: marks.map((old, at) => (from <= at && at <= from + more ? { bold: label } : old)) }) })),
      ]),
    ],
  });

  explore<typeof Paragraphs.definition, TextView>("Text with paragraphs", {
    schema: Paragraphs,
    ...wholeText,
    start: ({ state }) => { state.body.insert(0, "a\nb"); },
    edits: ({ characters, paragraphs }, label) => {
      const lines = characters.join("").split("\n");
      return [
        ...upTo(characters.length + 1).map((at): ParagraphEdit => ({ name: `breaks the line at ${at}`,
          run: ({ state }) => { state.body.insert(at, "\n"); }, result: () => ({ characters: characters.toSpliced(at, 0, "\n") }) })),
        ...upTo(characters.length).map((at): ParagraphEdit => ({ name: `deletes ${at}`,
          run: ({ state }) => { state.body.delete(at, 1); }, result: () => ({ characters: characters.toSpliced(at, 1) }) })),
        ...lines.flatMap((_, line): ParagraphEdit[] => {
          const end = lines.slice(0, line + 1).join("\n").length;
          return [
            { name: `types at the end of line ${line}`, run: ({ state }) => { state.body.insert(end, label); },
              result: () => ({ characters: characters.toSpliced(end, 0, label), paragraphs }) },
            { name: `makes line ${line} a heading`, run: ({ state }) => { state.body.formatBlocks(end, 0, "heading", label); },
              result: () => ({ characters, paragraphs: paragraphs.with(line, { heading: label }) }) },
            // Moving to right before the line itself or the next one moves nothing.
            ...upTo(lines.length + 1).filter((to) => to !== line && to !== line + 1).map((to): ParagraphEdit => {
              const place = to > line ? to - 1 : to;
              return { name: `moves line ${line} before ${to}`, run: ({ state }) => { state.body.moveBlocks(line, 1, to); },
                result: () => ({ characters: Array.from(lines.toSpliced(line, 1).toSpliced(place, 0, lines[line]!).join("\n")),
                  paragraphs: paragraphs.toSpliced(line, 1).toSpliced(place, 0, paragraphs[line]!) }) };
            }),
          ];
        }),
      ];
    },
  });

  explore<typeof Keyed.definition, KeyedView>("Map, Counter and Value", {
    schema: Keyed,
    start: ({ state }) => { state.entries.set("x", { a: "0" }); state.counts.add("x", 1); },
    read: ({ state }) => ({ entries: [...state.entries.entries()], counts: [...state.counts.entries()], count: state.count.value, single: state.single.value }),
    expected: (model) => ({ ...model.maps(), count: model.count, single: model.value ?? "" }),
    edits: ({ entries, counts, count }, label) => {
      const x = entries.find(([key]) => key === "x")?.[1];
      const others = entries.filter(([key]) => key !== "x");
      return [
        { name: "sets x", run: ({ state }) => { state.entries.set("x", { a: label }); }, result: () => ({ entries: [["x", { a: label }], ...others] }) },
        { name: "sets y", run: ({ state }) => { state.entries.set("y", { a: label }); },
          result: () => ({ entries: [...entries.filter(([key]) => key !== "y"), ["y", { a: label }]] }) },
        { name: "deletes x", run: ({ state }) => { state.entries.delete("x"); }, result: () => ({ entries: others }) },
        ...(x === undefined ? [] : [
          { name: "updates b in x", run: ({ state }) => { state.entries.update("x", { b: label }); },
            result: () => ({ entries: [["x", { ...x, b: label }], ...others] }) },
          { name: "updates a in x if unchanged", run: ({ state }) => { state.entries.update("x", { a: label }, { expect: { a: x.a! } }); },
            result: () => ({ entries: [["x", { ...x, a: label }], ...others] }) },
          // Where the update no longer applies, neither may the addition.
          { name: "updates c in x and adds to its count",
            run: (doc) => { doc.transact(() => { doc.state.entries.update("x", { c: label }); doc.state.counts.add("x", 1); }); },
            result: () => ({ entries: [["x", { ...x, c: label }], ...others], counts: [["x", (counts[0]?.[1] ?? 0) + 1]] }) },
        ] satisfies KeyedEdit[]),
        { name: "adds to the count of x", run: ({ state }) => { state.counts.add("x", 2); },
          result: () => ({ counts: [["x", (counts[0]?.[1] ?? 0) + 2]] }) },
        { name: "resets the count of x", run: ({ state }) => { state.counts.delete("x"); }, result: () => ({ counts: [] }) },
        { name: "adds to the count", run: ({ state }) => { state.count.add(1); }, result: () => ({ count: count + 1 }) },
        { name: "sets the value", run: ({ state }) => { state.single.value = label; }, result: () => ({ single: label }) },
      ];
    },
    mirror: ({ state }) => {
      const entries = new Map(state.entries.entries()), counts = new Map(state.counts.entries());
      state.entries.observe(({ changes }) => {
        for (const change of changes) if (change.type === "set") entries.set(change.key, change.value); else entries.delete(change.key);
      });
      state.counts.observe(({ changes }) => {
        for (const change of changes) if (change.value === 0) counts.delete(change.key); else counts.set(change.key, change.value);
      });
      const byKey = <V>(items: Map<string, V>) => [...items].toSorted(([a], [b]) => (a < b ? -1 : 1));
      return () => ({ entries: byKey(entries), counts: byKey(counts), count: state.count.value, single: state.single.value });
    },
  });
});
