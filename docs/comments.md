# Comments

Attach a comment thread to a [Text](collections.md#text-unicode-code-points) range. The highlight follows that text as writers edit the document.

## Store threads and comments

Store threads and replies in separate Maps. Give each reply its own key so two people can reply at the same time.

```ts
import { defineDocument, map, text, type CursorRange } from "@articollab/core";

type Thread = { range: CursorRange; quote: string; author: string; createdAt: number; resolved: boolean };
type Comment = { thread: string; author: string; body: string; createdAt: number };

export const Doc = defineDocument({
  body: text(),
  threads: map<Thread>(),
  comments: map<Comment>(),
});
```

- `range` is where the thread's text is. `quote` is what that text read when the thread began, to show once it is deleted.
- Declare these with `type`, not `interface`. TypeScript accepts an object type as a JSON value, but not an interface.
- To check them on every writer and on the server, pass a [payload schema](collections.md#validate-payloads) to `map()`. Check a stored range with `decodeCursorRange()`.

## Start a thread

`text.rangeAt(index, count)` returns a range for `count` elements from `index`:

```ts
const body = doc.state.body; // "The meeting is on Friday."
const range = body.rangeAt(18, 6); // "Friday"
const thread = crypto.randomUUID(), createdAt = Date.now();
doc.transact(() => {
  doc.state.threads.set(thread, { range, quote: "Friday", author: me, createdAt, resolved: false });
  doc.state.comments.set(crypto.randomUUID(), { thread, author: me, body: "Can we make it Monday?", createdAt });
});
```

A range is two [cursors](collections.md#stable-positions-with-cursors): `from` is bound to its first element and `to` to its last. That decides which edits belong to it:

- Text typed right before or right after it stays outside: "next Friday" still marks "Friday".
- Text typed inside it joins it: "Fri-day" marks all of "Fri-day".
- Deleting part of it shrinks it.

To start a thread from an editor's selection, read its cursors with `selectionCursors()`, then turn them into a range with `rangeIndex()` and `rangeAt()`, as the [Tiptap example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#comment-on-text) does.

## Find a thread's text

`text.rangeIndex(range)` returns where the range is now, as `{ index, count }`:

```ts
const place = doc.state.body.rangeIndex(thread.range);
if (place === undefined) {
  // The thread's text has not reached this writer yet: show it later.
} else if (place.count === 0) {
  // All of its text was deleted: show thread.quote instead.
} else {
  // Its text is place.count elements from place.index.
}
```

Keep a thread whose text is deleted. Show it with its `quote`, apart from the others. Undo and [restore](sync.md#versions-and-restore) put deleted text back with new identities, so the thread stays detached: let its author attach it to new text with a new `range`.

## Check comments on the server

Any writer can send anything, so check comments in the server's [`resolve`](server-wire.md). It sees the batch, with the writer session that sent it, and the document before the batch:

```ts
import { createServer, type DocumentOperation, type ServerResolveContext } from "@articollab/core";

type Shape = typeof Doc.definition;

function checkComments({ batch, snapshot }: ServerResolveContext<Shape>): readonly DocumentOperation<Shape>[] {
  return batch.operations.filter((operation) => {
    if (operation.path !== "comments") return true;
    const before = snapshot.data.comments[operation.key];
    // Only a comment's author changes or deletes it.
    if (before !== undefined) return before.author === batch.clientId;
    // A new comment names the writer that sent it.
    return operation.type === "map/set" && operation.value.author === batch.clientId;
  });
}

const server = createServer(Doc, { resolve: checkComments });
```

The writer whose change is dropped sees it undone. `batch.clientId` names a writer session, not a person. To show and check people instead, record who opened each session with [`registered`](sync.md#authenticate-writers). The [Tiptap example](https://github.com/EastSun5566/articollab/blob/main/examples/tiptap-react/schema.js) checks threads too:

- anyone can resolve one;
- only its author can move it;
- its author can delete it only once every comment left in it is theirs.

## Highlight threads in an editor

Each editor binding marks ranges with `setHighlights(view, highlights)`. Give each highlight an `id` and a `range`, and optionally a `class`:

```ts
import { highlightsAt, setHighlights } from "@articollab/tiptap"; // Or "@articollab/prosemirror", "@articollab/codemirror".

setHighlights(editor.view, Object.entries(doc.state.threads.toObject())
  .filter(([, thread]) => !thread.resolved)
  .map(([id, thread]) => ({ id, range: thread.range, class: id === active ? "comment active" : "comment" })));

// The threads at the caret, such as after a click on highlighted text.
editor.on("selectionUpdate", () => { showThreads(highlightsAt(editor.state)); });
```

- **ProseMirror:** add `highlights()` after `textSync`.
- **Tiptap:** `ArticollabText` adds it unless you pass `highlights: false`.
- **CodeMirror:** add the `highlights()` extension next to `textSync`.

Each highlight is drawn as an element with the class `articollab-highlight`, plus its own `class`, and `data-highlight-id`.

- A range whose text is all deleted is not drawn.
- A range whose text has not reached this writer yet is left out until it arrives; `setHighlights` returns `resolved: false` for it.
- Nothing is drawn while an input method composes.

Call `setHighlights` again whenever the threads change. It replaces every highlight. Highlights follow edits on their own.

## Limits

- Ranges are for Text only.
- A thread is one Map value. When two writers change the same thread at once, such as one resolving it while its author moves it, the one the server applies last wins. Comments do not have this problem, because each is a key of its own.
- After all of its text is deleted, text typed where it was is not part of the range. Text another writer typed inside the range before the deletion reached them stays part of it, so the range can end up covering only that text; see [Concurrent edits](concurrency.md#what-happens).

See the [reference](reference.md#ranges) for the exact rules.

[Previous: CodeMirror](codemirror.md) · [Next: Core reference](reference.md)
