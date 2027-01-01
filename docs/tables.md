# Tables

Import `defineTables()` from `@articollab/core/tables`, available since 0.26.0. Use 0.26.1 or later on all writers to keep text in the right cell when people join paragraphs during concurrent edits.

A table in a document is edited in two ways at once: Ann adds a column while Bob types in a cell and Cy moves a row. `defineTables()` stores the rows, the columns and the text of the cells separately, so all three edits hold.

The simpler ways to store a table lose some of them:

| Stored as | What goes wrong |
| --- | --- |
| One JSON value | Two people who edit different cells overwrite each other. |
| A row as a list of cells | A row and a column added at the same time leave a cell missing. |
| Rows of text in the document | Moving a row deletes it and puts in a copy, without what others type in it meanwhile. |

You can edit a table in [ProseMirror or Tiptap](#in-an-editor), from [your own code](#from-your-code), or both.

## Declare the tables

```ts
import { defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";

export const tables = defineTables({ marks: { bold: { expand: "after" } } });
export const Note = defineDocument({
  body: text({ marks: { bold: { expand: "after" } }, embeds: { table: {} } }),
  ...tables.collections,
});
```

- `defineTables()` takes the marks, blocks and embeds that the text **in cells** can have.
- A `table` [embed](collections.md#embed-objects-in-text) in the Text marks where a table stands, and holds its ID: `{ id: "prices" }`. A page that shows a table on its own needs no Text and no embed.
- A document can hold any number of tables. They share the two collections that `...tables.collections` adds. Change those only through an editor or `tables.open()`.

If your app already has documents, name both in the options: `defineDocument({ … }, { added: ["tables", "tableCells"] })`. A stored document then opens without tables. Deploy the server first, as for any [added collection](recovery.md#add-a-collection).

## In an editor

Pass the same `tables` to the plugin, and use the table commands you know from `prosemirror-tables` or TableKit:

```ts
textSync(doc, "body", { tables, history }); // ProseMirror
ArticollabText.configure({ document: doc, path: "body", tables, history }); // Tiptap
```

The setup for each is in [ProseMirror](prosemirror.md#tables) and [Tiptap](tiptap.md#tables). To try it, run the [rich text example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#rich-text-editor), which has buttons for rows, columns and a header row.

## From your code

`tables.open(state, id)` returns a table to change, and `tables.read(state, id)` one to read. Here the server makes a price list, a page adds items to it, and a job on the server updates a price. The last two are [actions](actions.md):

```ts
import { createClient, createServer, defineActions, defineDocument } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";
import { z } from "zod";

const tables = defineTables();
const Shop = defineDocument({ ...tables.collections });

const actions = defineActions(Shop, {
  addItem: {
    args: z.object({ id: z.string().regex(/^[^/]+$/), name: z.string(), price: z.string() }),
    run(state, { id, name, price }, { refuse }) {
      const prices = tables.open(state, "prices");
      if (prices.rows.includes(id)) refuse("itemExists");
      if (!prices.columns.includes("item") || !prices.columns.includes("price")) refuse("columnGone");
      prices.addRow(id);
      prices.setText(id, "item", name);
      prices.setText(id, "price", price);
    },
  },
  setPrice: {
    args: z.object({ id: z.string(), price: z.string() }),
    run(state, { id, price }, { refuse }) {
      const prices = tables.open(state, "prices");
      if (!prices.rows.includes(id) || !prices.columns.includes("price")) refuse("itemGone");
      prices.setText(id, "price", price);
    },
  },
});

const server = createServer(Shop, { actions, onActionError: console.error });
server.write((state) => {
  const prices = tables.open(state, "prices");
  prices.addColumn("item");
  prices.addColumn("price");
  prices.addRow("head", { header: true });
  prices.setText("head", "item", "Item");
  prices.setText("head", "price", "Price");
});

const doc = createClient(Shop, {
  clientId: server.openClient(),
  snapshot: server.snapshot(),
  onBatch(batch) { doc.receive(server.receive(batch).commit); },
});
doc.act(actions.addItem, { id: "tea", name: "Tea", price: "3" });
doc.act(actions.addItem, { id: "bread", name: "Bread", price: "5" });

const result = server.act(actions.setPrice, { id: "tea", price: "4" });
if (result.commit !== undefined) doc.receive(result.commit);

console.log(tables.read(doc.state, "prices").toArray());
// [ [ 'Item', 'Price' ], [ 'Tea', '4' ], [ 'Bread', '5' ] ]
```

- **Name rows and columns by ID**, not by position. `"tea"` is the same row wherever people move it. An editor gives new rows and columns random IDs.
- **Pass new IDs in as arguments.** An action runs on the page and again on the server, so an ID made up in `run` would differ.
- **Check that a row and column are still there** before `setText()`, which throws if one is not.
- **Clear a cell** with `setText(row, column, "")`. A cell always exists, so there is nothing to create or delete.

To list the tables in a Text, read its embeds:

```ts
const ids = doc.state.body.toDelta().flatMap(({ insert }) =>
  typeof insert === "object" && "table" in insert ? [insert.table.id] : []);
```

Give the `table` embed a [payload schema](collections.md#embed-objects-in-text) to have `insert.table` typed, and checked on the server.

## When edits meet

| At the same time | Result |
| --- | --- |
| One adds a row, another a column | Both are there, and so is their cell |
| One moves a row, another types in it | The text moves with the row |
| Two type in the same cell | Both texts, as anywhere in a Text |
| Two start the same empty cell | Both texts, each a paragraph of its own |
| Two join those paragraphs | They are joined once |
| One joins them, another types in the second | The typing stays in that text, where it was typed |
| Two move the same row | The later move wins |
| One deletes a row, another types in it | The row is gone. Undoing the deletion brings it back with that text |
| Two actions `setText()` the same cell | The later one wins |

## Set rules

The rules of the server cover tables like the rest of the document:

- **Check links and images in cells too.** A [`resolve`](server-wire.md#accept-transform-or-reject) that looks at every `text/mark` and `text/embed` operation covers cells. One that looks only at the path `"body"` does not: their path is `"tableCells"`. Where others joined paragraphs meanwhile, or the batch joins some, it sees the operations as they apply to the text now, not as the writer sent them.
- **Limit the size** in a [check](server-wire.md#check-the-result), so that a pasted spreadsheet cannot slow down everyone's page:

```ts
const server = createServer(Shop, {
  checks: {
    size: {
      paths: ["tables"],
      test({ after, reject }) {
        const { rows, columns } = tables.read(after, "prices");
        if (rows.length > 500 || columns.length > 20) reject({ rows: rows.length, columns: columns.length });
      },
    },
  },
});
```

## Undo and carets

- An [undo manager](transactions.md#undo-and-redo) with `paths` needs both collections: `createUndoManager(doc, { paths: ["body", "tables", "tableCells"] })`.
- A selection in a table has a `cell`, or `cells` for several. If you validate [presence](sync.md#share-presence) or the ranges of comments, let these two through, or the caret of someone in a table does not show.

## Know the limits

- **Cells cannot be merged.** An editor splits the merged cells of a pasted table.
- **A header is a whole row or column.** A single header cell is not kept.
- **No tables in cells**, and no column widths or cell colors.
- **Deleted rows, columns and tables leave their text in the document**, so that undo can bring it back. People no longer see it, but it is in snapshots and checkpoints, and nothing removes it yet.

The [reference](reference.md#tables) has every method and the exact rules.

[Previous: Boards and file trees](boards-and-trees.md) · [Next: Recovery](recovery.md)
