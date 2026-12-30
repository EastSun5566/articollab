# Tiptap

Add the `ArticollabText` extension to [Tiptap](https://tiptap.dev) to edit shared text. The extension also adds Tiptap commands for collaborative undo and redo.

## Install

Use Tiptap 3.

```sh
pnpm add @articollab/core @articollab/sync @articollab/tiptap @tiptap/core @tiptap/pm @tiptap/starter-kit
```

For a complete app, copy the [Tiptap and React starter](https://github.com/EastSun5566/articollab/tree/main/templates/tiptap-react#readme).

Tiptap and the extension must use the same copies of `prosemirror-model`, `prosemirror-state` and `prosemirror-view`. If creating the editor throws a duplicate-copy `TypeError`, match those dependencies to the versions `@tiptap/pm` uses.

## Define the Text

`starterKitMapping` stores StarterKit's marks and blocks with these keys:

| Tiptap | Text |
| --- | --- |
| `bold`, `italic`, `strike`, `underline`, `code` marks | marks with the same names and the value `true` |
| `link` mark | `link` mark with the `href` as its value |
| `heading` with `level` 1 to 6 | `heading` attribute with the level |
| `codeBlock` | `code` on each of its lines: its `language`, or `true` without one |
| `blockquote` | `quote: true` on each paragraph inside it |
| `bulletList`, `orderedList` | `list: "bullet"` or `"ordered"` on each item, and `indent` from 1 for nested items |
| `hardBreak` | a line break: the text after it is a new paragraph |
| `taskList`, `taskItem`, once you add [task lists](#task-lists) | `list: "task"` on each item, and `checked: true` while it is checked |

So the Text lists those keys:

```ts
import { defineDocument, text } from "@articollab/core";

export const Note = defineDocument({
  body: text({
    marks: {
      bold: { expand: "after" }, italic: { expand: "after" }, strike: { expand: "after" }, underline: { expand: "after" },
      code: { expand: "after" }, link: { expand: "none" },
    },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} },
  }),
});
```

A Text written by the [ProseMirror plugin](prosemirror.md) with `basicMapping` uses the same keys, so Tiptap and ProseMirror editors can share it. Give the keys [payload schemas](collections.md#validate-payloads) to limit their values, and keep the mapping inside them. For example, if `heading` accepts only levels 1 to 3, pass a mapping with `heading: { node: "heading", levels: [1, 2, 3] }`.

## Create the editor

```ts
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { createUndoManager } from "@articollab/core";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { ArticollabText } from "@articollab/tiptap";

const sync = await connectSync(Note, { transport: createWebSocketTransport({ url: "wss://example.com/sync/socket" }) });
const history = createUndoManager(sync.doc);

const editor = new Editor({
  element: document.querySelector("#editor"),
  extensions: [
    StarterKit.configure({ undoRedo: false, trailingNode: false }),
    ArticollabText.configure({ document: sync.doc, path: "body", history }),
  ],
});
```

Leave out `content`: the editor shows the Text. Turn off two StarterKit extensions, or creating the editor throws `TypeError`:

- `undoRedo` would undo other writers' changes too. `ArticollabText` provides `undo` and `redo` instead.
- `trailingNode` adds an empty paragraph after a final list or code block. Every writer would add its own.

| Option | Meaning |
| --- | --- |
| `document`, `path` | The writer's document and the path of its Text; required. |
| `history` | This writer's [undo manager](transactions.md#undo-and-redo), for `undo`, `redo` and their keys. Text confirmed from an input method is its own step. |
| `mapping` | Which nodes and marks stand for the Text; `starterKitMapping` by default. A mapping you pass is used whole, not merged with it: spread `starterKitMapping` to change part of it. See [Map your own schema](prosemirror.md#map-your-own-schema). |
| `tables` | What `defineTables()` returned for the document, to edit [tables](#tables) with TableKit. |
| `canEdit` | While it returns `false`, local changes are refused and the editor stays as it was. They are also refused while the server lets this writer [only read](sync.md#let-some-people-only-read); call `editor.setEditable(false)` as well to show it. |
| `onError` | Called once with an error that stopped the extension, such as a value a payload schema refuses. Local changes are refused from then on. |
| `onUnsentComposition` | Called with input method text that could not be written, for the user to copy. See [Input methods](prosemirror.md#input-methods). |
| `remoteSelections` | How to draw other writers' selections, or `false` to leave them out. |

## Use it in React

Create the sync client and undo manager outside React, as for the [hooks](react.md#create-the-writer-outside-react), and pass them to `useEditor`:

```tsx
import { EditorContent, useEditor } from "@tiptap/react";
import { useUndoState } from "@articollab/react";

function NoteEditor({ sync, history }) {
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      ArticollabText.configure({ document: sync.doc, path: "body", history }),
    ],
  }, [sync, history]);
  const { canUndo } = useUndoState(history);
  return (
    <>
      <button disabled={!canUndo} onClick={() => editor.commands.undo()}>Undo</button>
      <EditorContent editor={editor} />
    </>
  );
}
```

The extension makes new plugins for each editor, so StrictMode and a new editor after a dependency change work as usual.

## Undo and redo

`editor.commands.undo()` and `redo()` undo this writer's own changes through the undo manager. <kbd>Mod</kbd>+<kbd>Z</kbd>, <kbd>Mod</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> and <kbd>Mod</kbd>+<kbd>Y</kbd> run them. They return `false` when there is nothing to undo or an input method is composing.

The change reaches the editor as a transaction of its own, so other commands in the same `chain()` are not applied with it.

## Move paragraphs

A paragraph dragged to another place, with Tiptap's drag and drop or a drag handle extension, is written as a move, as in [ProseMirror](prosemirror.md#move-paragraphs).

## Show other writers' selections

Share the selection through [presence](sync.md#share-presence) after each transaction, and draw the others' with `setRemoteSelections`:

```ts
import { isComposing, selectionCursors, setRemoteSelections } from "@articollab/tiptap";

editor.on("transaction", () => {
  if (!isComposing(editor.view)) sync.presence.set({ selection: selectionCursors(editor.state) ?? null });
});
sync.presence.on("change", () => {
  setRemoteSelections(editor.view, [...sync.presence.peers].flatMap(([clientId, state]) =>
    state.selection === null ? [] : [{ label: clientId, selection: state.selection }]));
});
```

Share it on every transaction, not only when the selection moves: after a composition, the caret moves to the confirmed text in a transaction that can leave the selection's positions unchanged. See [ProseMirror](prosemirror.md#show-other-writers-selections) for how selections are drawn.

## Task lists

StarterKit has no task lists. Add the TaskList and TaskItem extensions from `@tiptap/extension-list`, a `checked` key to the Text, and `taskListMapping` to the mapping:

```ts
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { starterKitMapping, taskListMapping } from "@articollab/tiptap";

export const Note = defineDocument({
  body: text({ marks: { /* … */ }, blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {}, checked: {} } }),
});

const mapping = { ...starterKitMapping, lists: { ...starterKitMapping.lists, task: taskListMapping } };
const editor = new Editor({
  extensions: [
    StarterKit.configure({ undoRedo: false, trailingNode: false }),
    TaskList,
    TaskItem.configure({ nested: true }),
    ArticollabText.configure({ document: doc, path: "body", history, mapping }),
  ],
});
```

Configure TaskItem with `nested: true`, or creating the editor throws `TypeError`: every list item holds a paragraph, then nested lists. Clicking a box writes only that line's `checked`. See [ProseMirror](prosemirror.md#task-lists) for how it merges.

## Images and mentions

Tiptap's inline nodes can be [Text embeds](collections.md#embed-objects-in-text): one element of a line each. Configure the Image extension as inline, list the kinds among the Text's embeds, and add them to the mapping:

```ts
import { Image } from "@tiptap/extension-image";
import { Mention } from "@tiptap/extension-mention";

export const Note = defineDocument({
  body: text({ marks: { /* … */ }, blocks: { /* … */ }, embeds: { image: {}, mention: {} } }),
});

const mapping = { ...starterKitMapping, embeds: { image: { node: "image" }, mention: { node: "mention" } } };
const editor = new Editor({
  extensions: [
    StarterKit.configure({ undoRedo: false, trailingNode: false }),
    Image.configure({ inline: true }),
    Mention.configure({ suggestion }),
    ArticollabText.configure({ document: doc, path: "body", history, mapping }),
  ],
});
```

An embed's value is its node's attributes without those that are `null`, such as `{ src, alt }` for an image or `{ id, label, mentionSuggestionChar }` for a mention. `updateAttributes("image", { alt })` writes a new value of the same element.

Block leaf nodes are embeds too, each on a line of its own. StarterKit's horizontal rule, which `setHorizontalRule()` or typing `---` inserts, takes one entry, and the Image extension without `inline: true` makes block images:

```ts
const Note = defineDocument({ body: text({ /* … */ embeds: { image: {}, rule: {} } }) });
const mapping = { ...starterKitMapping, embeds: { image: { node: "image" }, rule: { node: "horizontalRule" } } };
```

See [ProseMirror](prosemirror.md#images-rules-and-other-leaf-nodes) for how such a line shows.

## Tables

For tables, [build from source](quick-start.md#run-the-development-build) so the editor binding and `@articollab/core/tables` come from the same checkout. The npm packages at 0.25.0 lack table support.

Tiptap's TableKit edits the [tables](tables.md) of `defineTables()`. Declare them in the document, with a `table` embed in the Text, and pass the same `tables` to the extension:

```ts
import { defineTables } from "@articollab/core/tables";
import { TableKit } from "@tiptap/extension-table";

export const tables = defineTables({ marks: { bold: { expand: "after" }, italic: { expand: "after" } } });
export const Note = defineDocument({
  body: text({ marks: { /* … */ }, blocks: { /* … */ }, embeds: { table: {} } }),
  ...tables.collections,
});

const editor = new Editor({
  extensions: [
    StarterKit.configure({ undoRedo: false, trailingNode: false }),
    TableKit,
    ArticollabText.configure({ document: doc, path: "body", history, tables }),
  ],
});
```

TableKit's commands work as usual, such as `insertTable()`, `addRowAfter()` and `toggleHeaderRow()`. Merging cells does nothing, a single header cell is not kept, and column widths are not stored, so leave TableKit's `resizable` off. A cell holds only the marks and blocks you pass to `defineTables()`. See [ProseMirror](prosemirror.md#tables) for the details, and [Tables](tables.md) for how to change one from your code.

## Limits

- An ordered list's `start` number and block nodes that hold content are not stored, except [tables](#tables). Leaf nodes, inline or block, are stored as [embeds](#images-and-mentions) once you map them.
- A link stores only its `href`. Its `target` and `rel` come from the link extension's defaults.
- Tiptap's link commands refuse addresses such as `javascript:`, but a writer can still send any mark. Check links on the [server](server-wire.md).

The [Tiptap in React example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#tiptap-in-react) uses every part of the extension. See the [reference](reference.md#tiptap) for the exact rules.

[Previous: ProseMirror](prosemirror.md) · [Next: CodeMirror](codemirror.md)
