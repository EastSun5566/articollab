// Every way two writers can make three or four edits of a small document, compared at each step with a
// simple model of the rules. Random tests reach further, but can miss a rare order; this cannot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CollectionConflictError, counter, counterMap, createClient, createServer, createUndoManager, decodeClientBatch, decodeClientCheckpoint, decodeServerCommit,
  defineDocument, list, map, text, value,
  type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentSchema, type SchemaShape, type ServerCommit, type UndoManager,
} from "@articollab/core";
import { defineTables, type Table } from "@articollab/core/tables";

import { everyRun } from "./every-run.ts";
import { Model, type Operation } from "./fixtures/model.ts";

const json = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

/** An edit, and what it makes of the parts of the view that it is easy to tell for. */
interface Edit<S extends SchemaShape, V> {
  readonly name: string;
  readonly run: (doc: ClientDocument<S>) => void;
  readonly result: (view: V) => Partial<V>;
  /** Whether it can change nothing. */
  readonly optional?: true;
  /** Whether it can move text, which the server follows: its commits can differ from what writers sent. */
  readonly copies?: boolean;
}

interface Scope<S extends SchemaShape, V extends object> {
  readonly schema: DocumentSchema<S>;
  readonly start: (doc: ClientDocument<S>) => void;
  /** The edits a writer who sees `view` can make; `label` differs for each edit of a run. */
  readonly edits: (view: V, label: string, doc: ClientDocument<S>) => readonly Edit<S, V>[];
  readonly read: (doc: ClientDocument<S>) => V;
  readonly expected: (model: Model) => { readonly [K in keyof V]: unknown };
  /** Keeps a copy up to date from `observe()` events alone, and returns what it reads as. */
  readonly mirror: (doc: ClientDocument<S>) => () => V;
  /** For edits that type characters which no other edit does: all of those there. */
  readonly typed?: (view: V) => readonly string[];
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

  let runs = 0;
  for (const choices of everyRun()) {
    runs++;
    const steps: string[] = [];
    try {
      const server = createServer(schema, { checkpoint, resolve });
      const commits: Commit[] = [];
      const typed = new Set<string>(), removed = new Set<string>();
      let moves = false;
      const parsed = !every || choices.choose(2) === 1;
      const writers = checkpoint.clients.slice(1).map(({ clientId }, index) => {
        const pending: Batch[] = [];
        let changes = 0;
        const doc = createClient(schema, { clientId, snapshot: checkpoint.snapshot, onBatch: (batch) => { pending.push(batch); } });
        doc.on("change", () => { changes++; });
        return { name: "AB"[index]!, clientId, doc, pending, seen: 0, mirror: scope.mirror(doc), get changes() { return changes; } };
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
        const { changes } = writer, before = choices.repeated ? undefined : read(writer.doc);
        if (commit.source.clientId === writer.clientId) writer.pending.shift();
        writer.doc.receive(parsed ? decodeServerCommit(schema, json(commit)) : commit);
        if (before === undefined) return;
        const view = compare(writer);
        if (JSON.stringify(view) !== JSON.stringify(before)) assert.ok(writer.changes > changes, `${writer.name} gets a change event`);
      }

      for (let edit = 1; edit <= edits; edit++) {
        // Writers are alike, so A makes the first edit.
        const writer = writers[edit === 1 ? 0 : choices.choose(2)]!;
        for (let count = choices.choose(commits.length - writer.seen + 1); count > 0; count--) receive(writer);
        if (writer.doc.replayConflict !== null) break; // It cannot edit.

        const before = read(writer.doc);
        const possible = scope.edits(before, String(edit), writer.doc);
        const { name, run, result, optional, copies } = possible[choices.choose(possible.length)]!;
        steps.push(`${writer.name} ${name}`);
        const sent = writer.pending.length;
        run(writer.doc);
        const view = compare(writer);
        assert.deepEqual(view, { ...view, ...result(before) }, `${writer.name}'s edit does what it says`);
        if (optional && writer.pending.length === sent) continue;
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
        if (copies) moves = true;
        if (outcome !== "applied" || !moves) assert.equal(commit.operations.length, outcome === "applied" ? batch.operations.length : 0);
        commits.push(commit);
        if (scope.typed !== undefined && commit.operations.length > 0) {
          const old = scope.typed(before), now = scope.typed(view);
          for (const character of now) if (!old.includes(character)) typed.add(character);
          for (const character of old) if (!now.includes(character)) removed.add(character);
        }
      }

      for (const writer of writers) {
        while (writer.seen < commits.length) receive(writer);
        assert.equal(writer.doc.replayConflict, null);
        assert.deepEqual(writer.doc.checkpoint().snapshot, server.snapshot(), `${writer.name} ends with the server's document`);
      }
      const left = scope.typed?.(read(writers[0]!.doc)) ?? [];
      for (const character of typed) assert.ok(left.includes(character) || removed.has(character), `nobody deleted ${character}, but it is gone`);
      assert.equal(new Set(left).size, left.length, "nothing is there twice");
    } catch (cause) {
      throw new Error(`After: ${steps.join("; ")}`, { cause });
    }
  }
  return runs;
}

const all = process.env.EXHAUSTIVE === "all";

/** Runs one edit, then two and so on up to `most`, with every check up to `every`: the first to fail is the shortest way to it. */
function explore<S extends SchemaShape, V extends object>(name: string, scope: Scope<S, V>, { most, every } = { most: 3, every: all ? 3 : 2 }): void {
  for (let edits = 1; edits <= most; edits++) {
    it(`${name}: ${edits} edit${edits === 1 ? "" : "s"}`, (t) => {
      const began = performance.now();
      const runs = check(scope, edits, edits <= every);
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

/** What the tests use of a Text, whatever its marks and paragraph attributes. */
interface AnyText {
  toDelta(): readonly { readonly insert: string; readonly attributes?: Attributes }[];
  blocks(): readonly { readonly attributes: Attributes }[];
  observe(listener: (event: {
    readonly changes: readonly { readonly index: number; readonly deleteCount: number; readonly insert: readonly string[] }[];
    readonly formats?: readonly { readonly index: number; readonly count: number; readonly attributes: Attributes }[];
    readonly blocks?: readonly { readonly index: number; readonly attributes: Attributes }[];
  }) => void): unknown;
}

const wholeText = {
  read(body: AnyText): TextView {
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
  mirror(body: AnyText): () => TextView {
    const { characters, marks, paragraphs } = wholeText.read(body);
    let start = paragraphs[0]!, breaks = 0;
    const elements = characters.map((character, index) => ({ character, marks: marks[index]!, paragraph: character === "\n" ? paragraphs[++breaks]! : {} }));
    body.observe(({ changes, formats, blocks }) => {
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
const wholeBody = {
  read: ({ state }: { readonly state: { readonly body: AnyText } }) => wholeText.read(state.body),
  expected: (model: Model) => wholeText.expected(model),
  mirror: ({ state }: { readonly state: { readonly body: AnyText } }) => wholeText.mirror(state.body),
};

const Keyed = defineDocument({ entries: map<Record<string, string>>(), counts: counterMap(), count: counter(), single: value("") });
interface KeyedView {
  readonly entries: readonly [string, Readonly<Record<string, string>>][];
  readonly counts: readonly [string, number][];
  readonly count: number;
  readonly single: unknown;
}
type KeyedEdit = Edit<typeof Keyed.definition, KeyedView>;

const tables = defineTables({ marks: { bold: { expand: "none" } }, blocks: { heading: {} } });
const Tabled = defineDocument({ ...tables.collections });
type Lines = readonly (readonly [string, { readonly rank: string; readonly header?: true }])[];
interface TableView {
  readonly rows: readonly string[];
  readonly columns: readonly string[];
  readonly headers: readonly string[];
  /** The text of each cell, by row and column. */
  readonly cells: Readonly<Record<string, string>>;
  /** The same with "*" before what is bold, "\n" before every paragraph, the first one too, and "#" before a heading. */
  readonly rich: Readonly<Record<string, string>>;
  /** What is stored. */
  readonly lines: Lines;
  readonly content: TextView;
}
type TableEdit = Edit<typeof Tabled.definition, TableView>;

/** Reads the table "t" as docs/tables.md tells, without code from the core. */
function layOut(lines: Lines, content: TextView): TableView {
  const inOrder = (kind: string) => lines.filter(([key]) => key.startsWith(`t/${kind}/`))
    .map(([key, line]) => ({ ...line, id: key.slice(4) }))
    .sort((a, b) => (a.rank === b.rank ? a.id < b.id : a.rank < b.rank) ? -1 : 1);
  const rows = inOrder("r"), columns = inOrder("c");
  // Paragraphs of one cell next to each other are a run. One that is only an empty paragraph shows if the cell has nothing else.
  const runs: { readonly cell: unknown; readonly paragraphs: { text: string; rich: string }[] }[] = [];
  let paragraph = 0;
  const start = () => {
    const { cell, heading } = content.paragraphs[paragraph++]!, added = { text: "", rich: heading === undefined ? "\n" : "\n#" };
    if (runs.length > 0 && runs.at(-1)!.cell === cell) runs.at(-1)!.paragraphs.push(added);
    else runs.push({ cell, paragraphs: [added] });
  };
  start();
  for (const [index, character] of content.characters.entries()) {
    if (character === "\n") { start(); continue; }
    const last = runs.at(-1)!.paragraphs.at(-1)!;
    last.text += character;
    last.rich += content.marks[index]!.bold === undefined ? character : `*${character}`;
  }
  const cells: Record<string, string> = {}, rich: Record<string, string> = {};
  for (const row of rows) for (const column of columns) {
    const own = runs.filter(({ cell }) => cell === `t/${row.id}/${column.id}`).map(({ paragraphs }) => paragraphs);
    const shown = own.filter((run) => run.length > 1 || run[0]!.text !== "");
    const paragraphs = (shown.length > 0 ? shown : own.slice(0, 1)).flat();
    cells[`${row.id}/${column.id}`] = paragraphs.map((each) => each.text).join("\n");
    rich[`${row.id}/${column.id}`] = paragraphs.map((each) => each.rich).join("") || "\n";
  }
  // Capitals are typed only in column a, small letters only in column b.
  for (const { cell, paragraphs } of runs) {
    const own = cell === "t/1/a" ? /^[A-Z]*$/ : cell === "t/1/b" ? /^[a-z]*$/ : /^$/;
    for (const each of paragraphs) assert.match(each.text, own, `the text of ${String(cell)} was typed there`);
  }
  return { rows: rows.map(({ id }) => id), columns: columns.map(({ id }) => id),
    headers: [...rows, ...columns].filter(({ header }) => header).map(({ id }) => id), cells, rich, lines, content };
}

const wholeTable = {
  read({ state }: ClientDocument<typeof Tabled.definition>): TableView {
    const { rows, columns, headerRows, headerColumns, ...table } = tables.read(state, "t");
    const cells = Object.fromEntries(rows.flatMap((row) => columns.map((column) => [`${row}/${column}`, table.text(row, column)])));
    return { ...layOut([...state.tables.entries()], wholeText.read(state.tableCells)), rows, columns, headers: [...headerRows, ...headerColumns], cells };
  },
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The Map holds nothing else.
  expected: (model: Model) => layOut(model.maps().entries as unknown as Lines, wholeText.expected(model)),
  mirror({ state }: ClientDocument<typeof Tabled.definition>): () => TableView {
    const lines = new Map(state.tables.entries()), content = wholeText.mirror(state.tableCells);
    state.tables.observe(({ changes }) => {
      for (const change of changes) if (change.type === "set") lines.set(change.key, change.value); else lines.delete(change.key);
    });
    return () => layOut([...lines].toSorted(([a], [b]) => (a < b ? -1 : 1)), content());
  },
  typed: ({ content }: TableView) => content.characters.filter((character) => character !== "\n"),
};
const inTable = (run: (table: Table) => void) => (doc: ClientDocument<typeof Tabled.definition>) => {
  doc.transact(() => { run(tables.open(doc.state, "t")); });
};
const histories = new WeakMap<object, UndoManager>();
/** The letter that an edit types in a column. */
const letter = (column: string, label: string) => String.fromCharCode((column === "a" ? 64 : 96) + Number(label));

/** Gives a cell the text it had, with `count` characters at `at` replaced by `insert`. The rest keeps its formatting. */
function changeCell({ cells, rich }: TableView, column: string, name: string, at: number, count: number, insert: string): TableEdit {
  const key = `1/${column}`, old = cells[key]!, changed = old.slice(0, at) + insert + old.slice(at + count);
  const formatted = rich[key]!.match(/\n#?|\*?[^\n]/g)!.toSpliced(at + 1, count, insert).join("");
  const isBreak = insert === "\n" || old.slice(at, at + count) === "\n";
  const startsLine = at === 0 || old[at - 1] === "\n", endsLine = old[at + count] === "\n";
  // Of two line breaks next to each other, the new text does not tell which one came or went. A
  // paragraph that is left empty may take the formatting of the next one.
  const unclear = isBreak ? startsLine || endsLine : insert === "" && startsLine && (endsLine || at + count === old.length);
  return { name: `${name} in ${column}`, copies: isBreak && insert === "", run: inTable((table) => { table.setText("1", column, changed); }),
    result: () => ({ cells: { ...cells, [key]: changed }, ...(unclear ? {} : { rich: { ...rich, [key]: formatted } }) }) };
}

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
    ...wholeBody,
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
    ...wholeBody,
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

  explore<typeof Tabled.definition, TableView>("Table", {
    schema: Tabled,
    ...wholeTable,
    start: inTable((table) => { table.addRow("1"); table.addColumn("a"); table.addColumn("b"); table.setText("1", "a", "X"); }),
    edits: (view, label) => {
      const { rows, columns, headers } = view;
      return [
        // Both writers may add the same one.
        ...(rows.includes("2") ? [] : [{ name: "adds row 2", run: inTable((table) => { table.addRow("2"); }), result: () => ({ rows: [...rows, "2"] }) }]),
        { name: "adds a column first", run: inTable((table) => { table.addColumn(label, { before: columns[0] ?? null }); }),
          result: () => ({ columns: [label, ...columns] }) },
        ...columns.flatMap((column, at): TableEdit[] => [
          { name: `deletes column ${column}`, run: inTable((table) => { table.deleteColumn(column); }), result: () => ({ columns: columns.toSpliced(at, 1) }) },
          ...(at === columns.length - 1 ? [] : [{ name: `moves column ${column} to the end`,
            run: inTable((table) => { table.moveColumn(column, null); }), result: () => ({ columns: [...columns.toSpliced(at, 1), column] }) }]),
        ]),
        ...rows.map((row, at): TableEdit => ({ name: `deletes row ${row}`,
          run: inTable((table) => { table.deleteRow(row); }), result: () => ({ rows: rows.toSpliced(at, 1) }) })),
        ...(rows.includes("1") ? [
          { name: "changes whether row 1 is a header", run: inTable((table) => { table.setRowHeader("1", !headers.includes("1")); }),
            result: () => ({ headers: headers.includes("1") ? headers.filter((id) => id !== "1") : ["1", ...headers] }) },
          ...columns.filter((column) => column === "a" || column === "b").map((column) =>
            changeCell(view, column, "types", view.cells[`1/${column}`]!.length, 0, letter(column, label))),
        ] satisfies TableEdit[] : []),
      ];
    },
  }, { most: all ? 3 : 2, every: all ? 3 : 2 });

  explore<typeof Tabled.definition, TableView>("Cell", {
    schema: Tabled,
    ...wholeTable,
    // As when two writers started cell a, and one of them cell b in between.
    start: (doc) => {
      inTable((table) => { table.addRow("1"); table.addColumn("a"); table.addColumn("b"); table.setText("1", "a", "Y\nZ"); })(doc);
      doc.state.tableCells.format(3, 1, "bold", true);
      doc.state.tableCells.formatBlocks(3, 0, "heading", 1);
      inTable((table) => { table.setText("1", "b", "z"); })(doc);
      doc.state.tableCells.insert(0, "\nX\n");
      doc.state.tableCells.formatBlocks(1, 0, "cell", "t/1/a");
    },
    edits: (view, label) => {
      const characters = Array.from(view.cells["1/a"]!);
      return [
        ...upTo(characters.length + 1).flatMap((at) => [
          changeCell(view, "a", `types at ${at}`, at, 0, letter("a", label)), changeCell(view, "a", `breaks the line at ${at}`, at, 0, "\n"),
        ]),
        ...characters.map((character, at) => changeCell(view, "a", character === "\n" ? `joins the lines at ${at}` : `deletes ${at}`, at, 1, "")),
        changeCell(view, "b", "types", 0, 0, letter("b", label)),
      ];
    },
  }, all ? { most: 3, every: 2 } : { most: 2, every: 1 });

  explore<typeof Tabled.definition, TableView>("Empty cells", {
    schema: Tabled,
    ...wholeTable,
    start: inTable((table) => { table.addRow("1"); table.addColumn("a"); table.addColumn("b"); }),
    edits: (view, label) => {
      const old = view.cells["1/a"]!;
      return [
        changeCell(view, "a", "types", 0, 0, letter("a", label)), changeCell(view, "b", "types", 0, 0, letter("b", label)),
        ...(old === "" ? [] : [changeCell(view, "a", "deletes the text", 0, old.length, "")]),
        ...(old.includes("\n") ? [changeCell(view, "a", "joins the first two lines", old.indexOf("\n"), 1, "")] : []),
      ];
    },
  }, all ? { most: 5, every: 3 } : { most: 4, every: 2 });

  explore<typeof Tabled.definition, TableView>("Undo in cells", {
    schema: Tabled,
    ...wholeTable,
    start: inTable((table) => { table.addRow("1"); table.addColumn("a"); table.addColumn("b"); }),
    edits: (view, label, doc) => {
      const old = view.cells["1/a"]!;
      let history = histories.get(doc);
      if (history === undefined) histories.set(doc, history = createUndoManager(doc, { captureTimeout: 0 }));
      const { canUndo, canRedo } = history, others = view.cells["1/b"]!;
      return [
        changeCell(view, "a", "types", old.length, 0, letter("a", label)),
        ...(others === "" ? [changeCell(view, "b", "types", 0, 0, letter("b", label))] : []),
        ...(old === "" ? [] : [changeCell(view, "a", "breaks the line at 1", 1, 0, "\n")]),
        ...(old.includes("\n") ? [changeCell(view, "a", "joins the first two lines", old.indexOf("\n"), 1, "")] : []),
        // What it restores, as a copy, depends on what the others did, but it must stay in its cell.
        ...(canUndo ? [{ name: "undoes", run: () => { history.undo(); }, result: () => ({}), optional: true, copies: true } satisfies TableEdit] : []),
        ...(canRedo ? [{ name: "redoes", run: () => { history.redo(); }, result: () => ({}), optional: true, copies: true } satisfies TableEdit] : []),
      ];
    },
  }, all ? { most: 5, every: 2 } : { most: 3, every: 1 });
});
