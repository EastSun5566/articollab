// @ts-check
// Two writers with tables and a server in one page, for tables.test.ts.
import { baseKeymap } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { EditorState, TextSelection } from "prosemirror-state";
import { addRowBefore, deleteRow, goToNextCell, tableEditing, tableNodes } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { createClient, createServer, createUndoManager, defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { basicMapping, isComposing, remoteSelections, selectionCursors, setRemoteSelections, textSync, textToDoc, withTableIds } from "@articollab/prosemirror";

/** @type {{ expand: "after" }} */
const after = { expand: "after" };
const tables = defineTables({ marks: { bold: after } });
const Note = defineDocument({
  body: text({
    marks: { bold: after, italic: after, code: after, link: { expand: "none" } },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} }, embeds: { table: {} },
  }),
  ...tables.collections,
});
const schema = new Schema({
  nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block")
    .append(withTableIds(tableNodes({ tableGroup: "block", cellContent: "paragraph+", cellAttributes: {} }))),
  marks: basic.spec.marks,
});
const server = createServer(Note, {});

/** @param {string} label */
function createWriter(label) {
  /** @type {Parameters<typeof server.receive>[0][]} */
  const outbox = [];
  let seen = 0;
  const doc = createClient(Note, { clientId: server.openClient(), onBatch(batch) { outbox.push(batch); setTimeout(sync, 0); } });
  const box = document.createElement("section");
  box.id = label;
  document.body.append(box);
  const view = new EditorView(box, {
    state: EditorState.create({ schema, plugins: [
      textSync(doc, "body", { tables, history: createUndoManager(doc), onError(error) { page.problems.push(String(error)); }, onUnsentComposition(value) { page.unsent.push(value); } }),
      remoteSelections(), keymap({ Tab: goToNextCell(1) }), keymap(baseKeymap), tableEditing(),
    ] }),
  });
  return {
    label, view,
    send() { for (const batch of outbox.splice(0)) server.receive(batch); },
    receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } },
  };
}

function sync() {
  for (const writer of [ann, bob]) writer.send();
  for (const writer of [ann, bob]) writer.receive();
}

/** The position in a cell of Bob's table, after `offset` characters.
 * @param {number} row @param {number} column @param {number} offset */
function bobsCell(row, column, offset) {
  const paragraph = bob.view.dom.querySelectorAll("tr")[row]?.children[column]?.firstElementChild;
  if (paragraph == null) throw new Error("No such cell");
  return bob.view.posAtDOM(paragraph, 0) + offset;
}

/** What the test calls. Bob's edits do not take the focus from Ann. */
const page = {
  /** @type {string[]} */ problems: [],
  /** @type {string[]} */ unsent: [],
  /** Gives the document a table with these cells. @param {string[][]} rows */
  insertTable(rows) {
    const { table, table_row: row, table_cell: cell, paragraph } = schema.nodes;
    if (table === undefined || row === undefined || cell === undefined || paragraph === undefined) throw new Error("No tables");
    bob.view.dispatch(bob.view.state.tr.insert(0, table.create(null, rows.map((cells) =>
      row.create(null, cells.map((content) => cell.create(null, paragraph.create(null, content === "" ? null : schema.text(content)))))))));
    sync();
  },
  /** @param {number} row @param {number} column @param {number} offset @param {string} value */
  bobTypes(row, column, offset, value) { bob.view.dispatch(bob.view.state.tr.insertText(value, bobsCell(row, column, offset))); sync(); },
  /** Puts Bob's caret in a cell and shows it to Ann. @param {number} row @param {number} column @param {number} offset */
  bobSelects(row, column, offset) {
    bob.view.dispatch(bob.view.state.tr.setSelection(TextSelection.create(bob.view.state.doc, bobsCell(row, column, offset))));
    const selection = selectionCursors(bob.view.state);
    if (selection !== undefined) setRemoteSelections(ann.view, [{ label: "bob", selection }]);
  },
  /** Adds a row above Bob's caret, or deletes its row. @param {"add" | "delete"} change */
  bobChangesRow(change) { (change === "add" ? addRowBefore : deleteRow)(bob.view.state, (tr) => { bob.view.dispatch(tr); }); sync(); },
  /** The text of each cell, for both writers as the page shows it. Fails if an editor differs from the server. */
  shown() {
    sync();
    const reader = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    const stored = textToDoc(reader.state.body, schema, basicMapping, { tables, document: reader });
    for (const { label, view } of [ann, bob]) if (!isComposing(view) && !view.state.doc.eq(stored)) page.problems.push(`${label} differs from the server`);
    const [mine, theirs] = [ann, bob].map(({ view }) => [...view.dom.querySelectorAll("tr")].map((row) => [...row.children].map((cell) =>
      [...cell.children].map((paragraph) => paragraph.textContent).join("\n"))));
    return { ann: mine, bob: theirs, problems: page.problems, unsent: page.unsent };
  },
};

const ann = createWriter("ann"), bob = createWriter("bob");
Object.assign(window, { page });

/** @typedef {typeof page} TablesPage */
