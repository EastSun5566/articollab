import { Schema, type Node } from "prosemirror-model";
import { TextSelection, EditorState, type Command } from "prosemirror-state";

import { CollectionConflictError, createClient, createServer, createUndoManager, defineDocument, text, type ClientBatch, type DocumentOperation } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { basicMapping, remoteSelections, highlights, textSync, withTableIds, type TextMapping } from "@articollab/prosemirror";
import { editorSchema } from "./prosemirror-helpers.ts";

// Loaded after the helpers set up a DOM.
const { EditorView } = await import("prosemirror-view");
export const PT = await import("prosemirror-tables");

const marks = { bold: { expand: "after" }, italic: { expand: "after" }, code: { expand: "after" }, link: { expand: "none" } } as const;
/** Cells take headings and lists, but no quotes and code blocks. */
export const tables = defineTables({ marks, embeds: { image: {} }, blocks: { heading: {}, list: {}, indent: {} } });
export const Tabled = defineDocument({
  body: text({ marks, blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} }, embeds: { table: {}, image: {} } }), ...tables.collections,
});
type Batch = ClientBatch<DocumentOperation<typeof Tabled.definition>>;

const withTables = (cellContent: string) => new Schema({
  nodes: editorSchema.spec.nodes.append(withTableIds(PT.tableNodes({ tableGroup: "block", cellContent, cellAttributes: {} }))), marks: editorSchema.spec.marks,
});
/** `editorSchema` with tables, whose cells take any block. */
export const tableSchema = withTables("block+");
/** The same with cells of paragraphs only. */
export const plainTableSchema = withTables("paragraph+");

/** A cell for `makeTable`: its paragraphs, separated by "¶". */
export function makeCell(content: string, schema = tableSchema, role: "table_cell" | "table_header" = "table_cell", attrs: object = {}): Node {
  const { paragraph } = schema.nodes;
  return schema.nodes[role]!.create(attrs, content.split("¶").map((line) => paragraph!.create(null, line === "" ? null : schema.text(line))));
}

/** A table as a paste makes it: without IDs. */
export function makeTable(rows: readonly (readonly (string | Node)[])[], schema = tableSchema): Node {
  const { table, table_row: row } = schema.nodes;
  return table!.create(null, rows.map((cells) => row!.create(null, cells.map((cell) => (typeof cell === "string" ? makeCell(cell, schema) : cell)))));
}

/** A document in short: paragraphs as their text, "∅" for an empty one, and tables as `[a b | c d]`, with "#" before a header and "·" for no text. */
export function show(doc: Node): string {
  const cells = (row: Node): string => {
    const shown: string[] = [];
    row.forEach((cell) => {
      const lines: string[] = [];
      cell.forEach((block) => { lines.push(block.textContent); });
      shown.push((cell.type.name === "table_header" ? "#" : "") + (lines.join("¶") || "·"));
    });
    return shown.join(" ");
  };
  const blocks: string[] = [];
  doc.forEach((block) => {
    if (block.type.name !== "table") { blocks.push(block.textContent || "∅"); return; }
    const rows: string[] = [];
    block.forEach((row) => { rows.push(cells(row)); });
    blocks.push(`[${rows.join(" | ")}]`);
  });
  return blocks.join(" ");
}

/** The position right before a cell of the `nth` table. */
export function cellBefore(doc: Node, row: number, column: number, nth = 0): number {
  const found: { table: Node; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "table") found.push({ table: node, pos });
    return node.type.name !== "table" && !node.isTextblock;
  });
  const { table, pos } = found[nth]!;
  let at = pos + 1;
  for (let index = 0; index < row; index++) at += table.child(index).nodeSize;
  at++;
  for (let index = 0; index < column; index++) at += table.child(row).child(index).nodeSize;
  return at;
}

type Server = ReturnType<typeof newServer>;
const newServer = () => createServer(Tabled, {});
export type Writer = ReturnType<typeof writerOf>;

function writerOf(server: Server, schema: Schema, mapping: TextMapping) {
  const outbox: Batch[] = [], errors: unknown[] = [], unsent: string[] = [];
  const snapshot = server.snapshot(), doc = createClient(Tabled, { clientId: server.openClient(), snapshot, onBatch: (batch) => outbox.push(batch) });
  const history = createUndoManager(doc, { captureTimeout: 0 });
  let seen = snapshot.serverSeq;
  const sync = textSync(doc, "body", { mapping, tables, history, onError: (error) => { errors.push(error); }, onUnsentComposition: (value) => { unsent.push(value); } });
  const view = new EditorView(document.createElement("div"), {
    state: EditorState.create({ schema, plugins: [sync, remoteSelections(), highlights(), PT.tableEditing()] }),
  });
  const binding = sync.getState(view.state)!.binding;
  let composed: number | undefined;
  const entry = {
    doc, view, history, outbox, errors, unsent, binding,
    /** For a test: the cell a composition started in. */
    composedIn: undefined as string | undefined,
    get state() { return view.state; },
    get shown() { return show(view.state.doc); },
    run(command: Command) { return command(view.state, (tr) => { view.dispatch(tr); }, view); },
    type(value: string) { view.dispatch(view.state.tr.insertText(value)); },
    /** Puts the caret in the first paragraph of a cell. */
    at(row: number, column: number, offset = Infinity, nth = 0) {
      const before = cellBefore(view.state.doc, row, column, nth), size = view.state.doc.nodeAt(before)!.firstChild!.content.size;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, before + 2 + Math.min(offset, size))));
      return entry;
    },
    selectCells(from: readonly [number, number], to: readonly [number, number]) {
      const { doc: shown, tr } = view.state;
      view.dispatch(tr.setSelection(PT.CellSelection.create(shown, cellBefore(shown, ...from), cellBefore(shown, ...to))));
    },
    /** Starts a composition at the selection and shows `candidates`, each replacing the one before. */
    compose(candidates: readonly string[]) {
      if (!binding.composing) binding.startComposition(view.state);
      for (const candidate of candidates) {
        const { from, to } = view.state.selection, start = composed ?? from;
        const tr = view.state.tr.insertText(candidate, start, to);
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + candidate.length)));
        composed = start;
      }
    },
    finish(cancelled = false) {
      if (cancelled) binding.cancelComposition();
      binding.finishComposition(view);
      composed = undefined;
    },
    /** Sends what is waiting. Once the server refused a batch, those that build on it are cancelled, as `rejectConflicting()` does. */
    send() {
      let refused = false;
      for (const batch of outbox.splice(0)) {
        try {
          const { commit } = server.receive(batch);
          refused ||= batch.operations.length > 0 && commit.operations.length === 0;
        } catch (error) {
          if (!refused || !(error instanceof CollectionConflictError)) throw error;
          server.reject(batch);
        }
      }
    },
    receive(each?: () => void) {
      for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; each?.(); }
    },
    destroy() { view.destroy(); },
  };
  return entry;
}

/** A server, and writers with editors whose batches and commits move only when a test says so. */
export function network(schema: Schema = tableSchema, mapping: TextMapping = basicMapping) {
  const server = newServer(), writers: Writer[] = [];
  const writer = () => {
    const entry = writerOf(server, schema, mapping);
    writers.push(entry);
    return entry;
  };
  /** Sends everything, then delivers every commit to every writer. */
  const sync = () => { for (const each of writers) each.send(); for (const each of writers) each.receive(); };
  const destroy = () => { for (const each of writers) each.destroy(); };
  return { server, writer, sync, destroy };
}
