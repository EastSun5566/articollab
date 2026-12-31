# CodeMirror

Connect [CodeMirror 6](https://codemirror.net) to a shared [Text](collections.md#text-unicode-code-points). The `textSync` extension syncs edits for plain text, code and Markdown.

## Install

```sh
pnpm add --save-exact @articollab/core@0.26.1 @articollab/sync@0.26.1 @articollab/codemirror@0.26.1 @codemirror/state @codemirror/view
```

The extension works with or without Text marks.

## Create the editor

```ts
import { createUndoManager, defineDocument, text } from "@articollab/core";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { redo, textSync, undo } from "@articollab/codemirror";
import { EditorView, keymap } from "@codemirror/view";

const Note = defineDocument({ body: text() });
const sync = await connectSync(Note, { transport: createWebSocketTransport({ url: "wss://example.com/sync/socket" }) });
const history = createUndoManager(sync.doc);

const view = new EditorView({
  parent: document.querySelector("#editor")!,
  doc: sync.doc.state.body.toString(),
  extensions: [
    textSync(sync.doc, "body", { history }),
    keymap.of([{ key: "Mod-z", run: undo(history) }, { key: "Mod-Shift-z", run: redo(history) }, { key: "Mod-y", run: redo(history) }]),
  ],
});
```

- Start the editor with the Text's string. If it starts with something else, the extension replaces it with the Text.
- Each transaction that changes the document is written as one batch. The Text counts code points and CodeMirror counts UTF-16 units: the extension converts between them, and a change that splits an emoji's surrogate pair replaces the whole emoji.
- One `textSync()` serves one editor at a time. It follows `view.setState()` with a state that has the same extension.

Do not add CodeMirror's `history()` extension: undo and redo go through the Text, so that they undo only this writer's changes.

## Undo and redo

`undo(history)` and `redo(history)` are CodeMirror commands for an [undo manager](transactions.md#undo-and-redo). They return `false` when there is nothing to undo, while an input method is composing, and when undo throws, for example while this writer's edits are blocked.

Pass the same undo manager as `history` to `textSync`. Then text confirmed from an input method is its own undo step.

## Move lines

When a transaction only reorders whole lines, as dropping dragged lines or the move-line commands of `@codemirror/commands` (<kbd>Alt</kbd>+<kbd>↑</kbd> and <kbd>Alt</kbd>+<kbd>↓</kbd>) do, the extension writes it as [`moveBlocks()`](collections.md#move-paragraphs) instead of a deletion and an insertion. The lines keep their marks, embeds and line attributes, which writing their text again would lose. Undo moves them back in one step. With [`followMoves`](concurrency.md#keep-typing-in-a-moved-paragraph) on the server, what other writers type in them meanwhile follows them.

Of the lines that changed places, the ones the selection is in afterwards are the ones moved; without a selection in them, the shorter part. Writers need a 0.17 server: see [Upgrading](upgrading.md#moving-paragraphs).

Text dragged within lines, or across them but not as whole lines, is written as a deletion and the same text inserted where it was dropped, with the marks, embeds and line attributes it had, and no marks from the text around it, which typing there would take. Unlike a line move, what other writers type in it meanwhile stays at the old place.

## Input methods

While an input method such as Zhuyin or Pinyin is composing, its candidates stay in the editor and are not sent. Changes from other writers wait until the composition ends, so the input method's text is left alone.

- When the composition is confirmed, its text is written as one batch, with the changes that arrived meanwhile placed before it.
- When <kbd>Esc</kbd> cancels it, nothing is written.
- If the writer cannot edit when it ends, nothing is written, and the text goes to `onUnsentComposition(text)`, so you can show it for the user to copy.

`isComposing(view)` tells whether a composition is open. Do not run toolbar commands while it is.

## Show other writers' selections

Share this writer's selection through [presence](sync.md#share-presence), and draw the others' with `remoteSelections()`:

```ts
import { remoteSelections, selectionCursors, setRemoteSelections } from "@articollab/codemirror";

// Add remoteSelections() to the extensions, with textSync.
function share() {
  const selection = selectionCursors(view.state);
  if (selection !== undefined) sync.presence.set({ selection });
}

sync.presence.on("change", () => {
  setRemoteSelections(view, [...sync.presence.peers].flatMap(([clientId, state]) =>
    state.selection === undefined ? [] : [{ label: clientId, selection: state.selection }]));
});
```

- `selectionCursors(state)` returns the selection as two [cursors](collections.md#stable-positions-with-cursors), or `undefined` while composing. Share it again when a composition ends. Validate cursors from other writers with `decodeCursor()` before you draw them.
- `setRemoteSelections(view, selections)` returns `{ label, resolved }` for each one. `resolved` is `false` while its text has not reached this writer; it is drawn once it has.
- Selections are drawn as a `span` with the class `articollab-selection` and a caret `span.articollab-caret` with `data-label`. Pass `selectionClass` or a `caret(label)` function to change them. They are hidden while this writer composes.

## Show formatting

A Text can have [marks, paragraph attributes and embeds](collections.md#format-text). The extension keeps them in the editor's state, in UTF-16 offsets, as `textFormatting(state)`: `marks` as `{ from, to, attributes }`, `lines` as `{ from, attributes }` for each line that starts at `from`, and `embeds` as `{ from, embed }` for the `"￼"` that stands for each embed.

Pass `decorate` to draw them. Return a CodeMirror `Decoration`, or `null` for nothing:

```ts
import { Decoration } from "@codemirror/view";

// ImageWidget is your own WidgetType that draws an image.

textSync(sync.doc, "body", {
  decorate: {
    mark: (attributes) => attributes.bold === true ? Decoration.mark({ class: "bold" }) : null,
    line: (attributes) => attributes.heading === 1 ? Decoration.line({ class: "heading-1" }) : null,
    embed: (embed) => "image" in embed ? Decoration.replace({ widget: new ImageWidget(embed.image) }) : null,
  },
});
```

Text typed next to a mark takes it as the mark's `expand` rule says, once the Text has applied it.

## Format the selection

Change formatting through the Text. `selectionIndices(state)` gives the selection as Text indices, or `undefined` while composing:

```ts
import { selectionIndices } from "@articollab/codemirror";

const selection = selectionIndices(view.state);
if (selection !== undefined && selection.end > selection.start) {
  sync.doc.state.body.format(selection.start, selection.end - selection.start, "bold", true);
}
```

The change is written as a batch like any other, and the editor shows it through `textFormatting`.

## When the writer cannot edit

- `canEdit()` is checked before each local change. While it returns `false`, the change is refused and the editor stays as it was. Changes are also refused while the document has a [blocked replay](recovery.md#blocked-pending), and while the server lets this writer [only read](sync.md#let-some-people-only-read) (`doc.readOnly`).
- To show this, make the editor read-only with `EditorState.readOnly` and `EditorView.editable` as well.
- An error while writing or showing a change stops the extension. It calls `onError(error)` and refuses local changes from then on. Changes it already wrote stay. Show the error and offer to reload.

## Limits

- One editor shows one Text, the whole of it.
- An embed shows as `"￼"` unless `decorate.embed` draws it. Deleting that character deletes the embed. Typing `"￼"` inserts a character, not an embed.
- The extension writes text, [line moves](#move-lines) and the formatting of text dragged within the editor. Otherwise marks, paragraph attributes and embeds change through the Text.

The [text editor example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#text-editor) uses every part of the extension, with a toolbar for marks and paragraphs. See the [reference](reference.md#codemirror) for the exact rules.

[Previous: Tiptap](tiptap.md) · [Next: Comments](comments.md)
