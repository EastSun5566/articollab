# ProseMirror

Connect a [ProseMirror](https://prosemirror.net) editor to a shared [Text](collections.md#format-text). The `textSync` plugin applies local edits to the Text and updates the editor when other writers edit it.

## Install

```sh
pnpm add @articollab/core @articollab/sync @articollab/prosemirror \
  prosemirror-commands prosemirror-keymap prosemirror-model prosemirror-schema-basic \
  prosemirror-schema-list prosemirror-state prosemirror-view
```

Use the example schema below or [map your own](#map-your-own-schema). For Tiptap, use the [Tiptap extension](tiptap.md).

## Define the Text

`basicMapping` stores ProseMirror's marks and blocks as Text marks and paragraph attributes with these keys:

| ProseMirror | Text |
| --- | --- |
| `strong`, `em`, `code` marks | `bold`, `italic`, `code` marks with the value `true` |
| `link` mark | `link` mark with the `href` as its value |
| `heading` with `level` 1 to 6 | `heading` attribute with the level |
| `code_block` | `code: true` on each of its lines |
| `blockquote` | `quote: true` on each paragraph inside it |
| `bullet_list`, `ordered_list` | `list: "bullet"` or `"ordered"` on each item, and `indent` from 1 for nested items |
| `hard_break` | a line break: the text after it is a new paragraph |

So the Text lists those keys:

```ts
import { defineDocument, text } from "@articollab/core";

export const Note = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, code: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} },
  }),
});
```

Give the keys [payload schemas](collections.md#validate-payloads) to limit their values, for example to keep only `http:` and `https:` links. Keep the mapping inside them: a heading level or an indent the Text refuses stops the plugin. See [Map your own schema](#map-your-own-schema) for `levels` and `maxIndent`.

## Create the editor

```ts
import { createUndoManager } from "@articollab/core";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { basicMapping, redo, textSync, textToDoc, undo } from "@articollab/prosemirror";
import { baseKeymap } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";

const schema = new Schema({ nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block"), marks: basic.spec.marks });
const sync = await connectSync(Note, { transport: createWebSocketTransport({ url: "wss://example.com/sync/socket" }) });
const history = createUndoManager(sync.doc);

const view = new EditorView(document.querySelector("#editor"), {
  state: EditorState.create({
    schema,
    doc: textToDoc(sync.doc.state.body, schema, basicMapping),
    plugins: [
      textSync(sync.doc, "body", { mapping: basicMapping, history }),
      keymap({ "Mod-z": undo(history), "Mod-Shift-z": redo(history) }),
      keymap(baseKeymap),
    ],
  }),
});
```

- `textToDoc()` builds the editor's first document. If the editor starts with something else, the plugin replaces it with the Text.
- Each transaction that changes the document is written as one batch.
- The editor always shows one standard shape of the Text. For example, a list item holds one paragraph: pressing Enter in a list item's paragraph without `splitListItem` makes two items.
- Use ProseMirror's own commands, such as `toggleMark`, `setBlockType`, `wrapInList` and `sinkListItem`.

Do not add ProseMirror's `history` plugin: undo and redo go through the Text, so that they undo only this writer's changes.

## Undo and redo

`undo(history)` and `redo(history)` are ProseMirror commands for an [undo manager](transactions.md#undo-and-redo). They return `false` when there is nothing to undo, while an input method is composing, and when undo throws, for example while this writer's edits are blocked.

Pass the same undo manager as `history` to `textSync`. Then text confirmed from an input method is its own undo step.

## Move paragraphs

When a transaction only reorders whole paragraphs, as dropping a dragged paragraph or list item does, the plugin writes it as [`moveBlocks()`](collections.md#move-paragraphs) instead of a deletion and an insertion. In the same batch it writes what else changed, such as the list attribute of a paragraph dropped into a list. Undo moves the paragraphs back in one step. With [`followMoves`](concurrency.md#keep-typing-in-a-moved-paragraph) on the server, what other writers type in them meanwhile follows them.

Of the paragraphs that changed places, the ones the selection is in afterwards are the ones moved, as after a drop; without a selection in them, the shorter part. Writers need a 0.17 server: see [Upgrading](upgrading.md#moving-paragraphs).

## Input methods

While an input method such as Zhuyin or Pinyin is composing, its candidates stay in the editor and are not sent. Changes from other writers wait until the composition ends, so the input method's text is left alone.

- When the composition is confirmed, its text is written as one batch, merged with the changes that arrived meanwhile.
- When <kbd>Esc</kbd> cancels it, nothing is written.
- If the writer cannot edit when it ends, nothing is written. Nor is it when changes arrived meanwhile and the composition replaced text across paragraphs or changed formatting outside its own text. The text goes to `onUnsentComposition(text)`, so you can show it for the user to copy.

`isComposing(view)` tells whether a composition is open. Do not run toolbar commands while it is.

## Show other writers' selections

Share this writer's selection through [presence](sync.md#share-presence), and draw the others' with `remoteSelections()`:

```ts
import { remoteSelections, selectionCursors, setRemoteSelections } from "@articollab/prosemirror";

// Add remoteSelections() to the plugins, after textSync.
function share() {
  const selection = selectionCursors(view.state);
  if (selection !== undefined) sync.presence.set({ selection });
}

sync.presence.on("change", () => {
  setRemoteSelections(view, [...sync.presence.peers].flatMap(([clientId, state]) =>
    state.selection === undefined ? [] : [{ label: clientId, selection: state.selection }]));
});
```

- `selectionCursors(state)` returns the selection as two [cursors](collections.md#stable-positions-with-cursors), or `undefined` while composing. Share it again when a composition ends: the caret moves to the confirmed text even when the editor's selection looks unchanged. Validate cursors from other writers with `decodeCursor()` before you draw them.
- `setRemoteSelections(view, selections)` returns `{ label, resolved }` for each one. `resolved` is `false` while its text has not reached this writer; it is drawn once it has.
- Selections are drawn as a `span` with the class `articollab-selection` and a caret `span.articollab-caret` with `data-label`. Pass `selectionClass` or a `caret(label)` function to change them.
- While this writer composes with an input method, the others' selections are hidden, and they come back once the composition is written. A caret drawn right where the composition is would otherwise make Chrome keep the first candidate.

## When the writer cannot edit

- `canEdit()` is checked before each local change. While it returns `false`, the change is refused and the editor stays as it was. Changes are also refused while the document has a [blocked replay](recovery.md#blocked-pending), and while the server lets this writer [only read](sync.md#let-some-people-only-read) (`doc.readOnly`).
- To show this, make the editor read-only with ProseMirror's `editable` prop as well.
- An error while writing or showing a change, such as a value a payload schema refuses, stops the plugin. It calls `onError(error)` and refuses local changes from then on. Changes it already wrote stay. Show the error and offer to reload.

## Map your own schema

For other node and mark names, pass a `TextMapping`:

```ts
import type { TextMapping } from "@articollab/prosemirror";

const mapping: TextMapping = {
  doc: "root",
  paragraph: "para",
  marks: {
    bold: { mark: "heavy" },
    link: { mark: "ref", value: (mark) => String(mark.attrs.to), attrs: (value) => ({ to: value }) },
  },
  heading: { node: "title", levels: [1, 2] },
  blockquote: { node: "aside" },
};
```

| Field | Meaning |
| --- | --- |
| `doc` | The top node; `"doc"` by default. |
| `paragraph` | The textblock for a plain paragraph. |
| `marks` | One entry per Text mark key: the ProseMirror mark, and for a mark with attributes, `value(mark)` to read the Text value and `attrs(value)` to build the attributes. Without them the value is `true`. |
| `heading` | A node with a `level` attribute. A level outside `levels` is stored as the nearest one. |
| `codeBlock` | A code block. Each of its lines is a paragraph with `code: true`; its text has no marks. With `language`, the name of its language attribute, a block with a language stores it as the value of `code`. Without it, every `code` value shows as a code block and is kept when written. |
| `blockquote` | A node around paragraphs, for `quote: true`. |
| `lists` | `item`, `bullet` and `ordered` nodes, for `list` and `indent`. Each item holds one paragraph and its nested lists. `maxIndent` flattens deeper nesting. With `task`, [task lists](#task-lists) too. |
| `lineBreak` | An inline node, such as a hard break, that ends a line: the text after it is a new paragraph with the same attributes. So <kbd>Shift</kbd>+<kbd>Enter</kbd> works like <kbd>Enter</kbd>. |
| `embeds` | One entry per [Text embed](collections.md#embed-objects-in-text) key: an inline leaf node, such as an inline image or a mention, and optionally `value(node)` and `attrs(value)`. By default the value is the node's attributes without those that are `null`. |

Leave out what your schema does not have. Creating the editor state throws `TypeError` if the schema lacks a node or mark the mapping names. Nodes and marks the mapping does not name are not stored: an image or a horizontal rule disappears from the editor.

### Task lists

`prosemirror-schema-list` has no task lists, so `basicMapping` maps none. Add a list node and an item node with a boolean attribute, and name them in `lists.task`:

```ts
import { Schema } from "prosemirror-model";

const schema = new Schema({
  nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block").append({
    task_list: { content: "task_item+", group: "block", toDOM: () => ["ul", { "data-type": "tasks" }, 0] },
    task_item: { attrs: { checked: { default: false } }, content: "paragraph block*", toDOM: () => ["li", 0] },
  }),
  marks: basic.spec.marks,
});

const Note = defineDocument({ body: text({ /* … */ blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {}, checked: {} } }) });
const mapping: TextMapping = { ...basicMapping, lists: { ...basicMapping.lists!, task: { list: "task_list", item: "task_item" } } };
```

- Each item's line has `list: "task"`, and `checked: true` while the item is checked. `task.checked` names another attribute than `checked`.
- Task lists nest in other lists and the other way round, with `indent` as usual. So both the task item and the list item must take a paragraph, then any of the three lists, or the mapping throws `TypeError`.
- Checking an item is a change of its attributes, as `setNodeAttribute(pos, "checked", true)` makes. It writes only `checked`, so a writer who checks an item and another who changes its list to bullets at the same time both keep their change. A line keeps `checked` while it is in another kind of list, and the editor shows no box for it. The editor removes it the next time it writes that line.
- An editor whose mapping has no `lists.task` shows such lines as paragraphs.

Draw the box with a node view that dispatches that change. The [rich editor example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#rich-text-editor) has one.

### Images, rules and other leaf nodes

`basicMapping` maps no embeds, so a Text without them keeps working as before. To store the basic schema's inline images, list `image` among the Text's embeds and in the mapping:

```ts
const Note = defineDocument({
  body: text({
    marks: { /* … */ },
    blocks: { /* … */ },
    embeds: { image: { payload: z.object({ src: z.string(), alt: z.string().optional(), title: z.string().optional() }) } },
  }),
});

const mapping: TextMapping = { ...basicMapping, embeds: { image: { node: "image" } } };
const plugin = textSync(doc, "body", { mapping });
```

An image is one element of its line: it can carry marks, such as a link, and the caret moves over it like over a character. Changing a node in place, as `setNodeMarkup` does for an image's `alt`, writes one `text/set`, so the element, its marks and other writers' cursors around it stay.

A node must be a leaf, and the mapping throws `TypeError` otherwise. An embed of a kind the mapping lacks, or on a line of a code block, shows as the character `"\uFFFC"`; editing around it keeps it, and deleting that character deletes it.

A block leaf node, such as a horizontal rule or a block image, is an embed alone on its line:

```ts
const Note = defineDocument({ body: text({ /* … */ embeds: { image: {}, rule: {} } }) });
const mapping: TextMapping = { ...basicMapping, embeds: { image: { node: "image" }, rule: { node: "horizontal_rule" } } };
```

- Inserting a rule in the middle of a paragraph splits it, so the Text reads `"above\n\uFFFC\nbelow"`. Selecting the rule and deleting it removes the embed and one line break.
- Whether an embed is a block is up to the mapping: the Text holds an embed like any other, and an editor without the rule in its mapping shows it as `"\uFFFC"`.
- The node stands at the top level or in a quote; a list ends before it. Its line has no other paragraph attributes in the editor, and it shows no marks.
- When a writer's text joins the embed's line, the line shows as a paragraph with the embed as `"\uFFFC"`, until that text is deleted.
- The node must be allowed in the document node, or the mapping throws `TypeError`.

## Tables

A table is a set of rows and columns outside the Text, so that two people can add a row and a column at the same time. `defineTables()` returns the collections that hold them, and the Text holds a `table` embed where the table stands:

```ts
import { defineDocument, text } from "@articollab/core";
import { defineTables } from "@articollab/core/tables";

export const tables = defineTables({ marks: { bold: { expand: "after" }, italic: { expand: "after" } } });
export const Note = defineDocument({
  body: text({ marks: { /* … */ }, blocks: { /* … */ }, embeds: { table: {} } }),
  ...tables.collections,
});
```

Install `prosemirror-tables`, add its nodes to the schema through `withTableIds()`, and pass the same `tables` to the plugin:

```ts
import { textSync, withTableIds } from "@articollab/prosemirror";
import { tableEditing, tableNodes } from "prosemirror-tables";

const schema = new Schema({
  nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block")
    .append(withTableIds(tableNodes({ tableGroup: "block", cellContent: "paragraph+", cellAttributes: {} }))),
  marks: basic.spec.marks,
});
const plugins = [textSync(sync.doc, "body", { tables, history }), tableEditing()];
```

- Use the commands of `prosemirror-tables`, such as `addRowAfter`, `deleteColumn`, `moveTableRow` and `toggleHeader("row")`. Insert a table as you would without the plugin; it gives the table its IDs.
- While one writer moves a row, what another types in it goes with it. A row and a column added at the same time have their cell.
- A cell holds what you pass to `defineTables()`: above, bold and italic, but no headings. To allow lists or headings in cells, declare their `blocks` there and use `cellContent: "block+"`.
- Cells cannot be merged: `mergeCells` does nothing. A pasted table with merged cells is split into plain ones.
- A header is a whole row or column; a single header cell is not kept. Use `toggleHeader("column")` rather than the older `toggleHeaderColumn`, which cannot add a header column to a table with a header row.
- Column widths and other attributes of cells are not stored.
- A copy of a table is a table of its own. Deleting a table leaves its text in the document, so that undo brings it back.
- [Selections](#show-other-writers-selections) and [highlights](comments.md#highlight-threads-in-an-editor) work in cells. If you validate them, let their optional `cell` and `cells` through.

To read or change a table without an editor, for example in an action, use [`tables.open()`](reference.md#tables).

## Limits

- One editor shows one Text, the whole of it.
- Paragraph attributes the mapping does not use stay in the Text, but the editor cannot show or change them.
- A line break in a paragraph's text, as `insertText("a\nb")` makes, starts a new paragraph.
- Only leaf nodes can be embeds. A block that holds content, such as a figure with a caption, is not stored. [Tables](#tables) are the exception.

The [rich text editor example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#rich-text-editor) uses every part of the plugin. See the [reference](reference.md#prosemirror) for the exact rules.

[Previous: React](react.md) · [Next: Tiptap](tiptap.md)
