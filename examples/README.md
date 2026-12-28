# Articollab examples

Use the Node version in `.nvmrc`. Run these commands from the repository root, then start an example below.

```sh
pnpm install --frozen-lockfile
pnpm build
```

For your own app, copy the [Tiptap and React starter](../templates/tiptap-react/README.md). It installs Articollab from npm and runs outside this repository. The [review app](../templates/review-react/README.md) builds on it: a text replacement or a card move waits for someone else to approve it.

| Example | Shows |
| --- | --- |
| [Sync adapter](#sync-adapter) | Two writers, recovery after a lost response, and live updates over HTTP |
| [Server store](#server-store) | A server that saves each change to files and restarts without losing a writer's edits |
| [React todo list](#react-todo-list) | The [React hooks](../docs/react.md): collections, a derived count, sync status, presence and undo; signed-in writers |
| [Kanban board](#kanban-board) | Cards ordered by hand in one Map, actions, server checks, votes, undo, IndexedDB checkpoints and several tabs |
| [Text editor](#text-editor) | Text in CodeMirror through `@articollab/codemirror`: marks, headings and lists as decorations, cursors and presence over WebSocket, input methods |
| [Rich text editor](#rich-text-editor) | Text marks and paragraph attributes in ProseMirror: headings, lists, task lists, quotes, code; tables |
| [Tiptap in React](#tiptap-in-react) | Tiptap with StarterKit in React, images and comment threads on text |
| [Folder tree](#folder-tree) | A tree in one Map: actions, and server checks that keep concurrent moves from making cycles |
| [Several servers](#several-servers) | Two hosts sharing one database, forwarding each document's requests to the host that holds it |

## Sync adapter

```sh
node examples/sync-adapter.ts
```

Two writers connect to `createSyncHandler` over HTTP. Writer A's first response is lost; its next pass finds the acknowledgement and sends nothing twice. Then A receives B's edit over the push channel. It prints the three items and the server sequence. See the [sync adapter guide](../docs/sync.md).

## Server store

```sh
node examples/server-store.ts [directory]
```

A server saves each change in a directory through a [server store](../docs/sync.md#persist-the-server), and compacts every three changes. A writer adds two items; the server closes its store and opens again from the directory; the writer adds a third without registering again. It prints the items, the server sequence and the files left: the latest checkpoint and the changes after it.

## React todo list

```sh
pnpm --dir examples/react-todo start
```

Two writers share a todo list, each a React tree over its own sync client. Every list is its own document on a [`createSyncHost`](../docs/sync.md#serve-many-documents) host, saved in its own directory. The page loads React from esm.sh, so it needs internet access; there is no bundler. Try:

- Add, tick and rename items in one writer: the other follows, and its count of items left updates.
- Focus an item in one writer: the other shows who is editing it, through [presence](../docs/sync.md#share-presence).
- Turn one writer **Offline**, press 👍 in both and rename an item there, then go back online. Every like counts.
- Press **Undo**: each button press is its own step, and only your own edits come back.
- Switch to **work** or open a new list: each is a separate document. Ten seconds after the last writer leaves a list, the server unloads it, and the page shows which lists are loaded. Come back and it opens again from its directory.
- Add `?b=cy` to the address: Writer B signs in as Cy, who can only read. Cy follows every edit, but the server refuses Cy's changes, and tells the page so that it turns the controls off. A list named `private-ana-…` opens only for Ana.

Each writer signs in as one of the example's users, Ana and Ben by default, with no password. The server signs a session token and checks it on every sync request. It [records who opened each writer session](../docs/sync.md#authenticate-writers) and refuses a request that names another user's session. The two writers share one page, so they send their tokens as headers rather than relying on its cookie.

[`app.js`](react-todo/app.js) holds the components and [`page.js`](react-todo/page.js) creates the sync clients outside React, so StrictMode or a re-render never opens a second writer session. [`auth.ts`](react-todo/auth.ts) has the sessions and permissions.

## Kanban board

```sh
pnpm --dir examples/kanban start
```

Two writers share a three-column board. One Map holds the cards, each with its title, its column and a [rank](../docs/collections.md#let-people-order-a-group) for its place there; `votes` is a Counter map. Try:

- Turn one writer **Offline**, move or rename a card, change the same card in the other writer, then go back online. Moves never duplicate a card, and a rename and a move both apply. An edit to a card someone deleted is refused and you are told.
- Go **Offline** in both writers, drop different cards between the same two, then go back online: both are there, and another card still fits between them.
- Press 👍 in both writers at once: every vote counts. **Undo** takes back only your own edits.
- Go **Offline**, edit, then reload or open a second tab: unsent edits are kept, and each tab runs its own writers.

[`board.js`](kanban/board.js) has the document and its [actions](../docs/actions.md), which the page and the server both run. A move names the card to go before, so cards that others add do not shift the place. [`policy.ts`](kanban/policy.ts) has the server's [checks](../docs/server-wire.md#check-the-result), which also cover undo and pages that skip the actions.

### Review a card move

1. In Writer A, select a card in **To do**, choose **Doing** in the move proposal panel, then click **Propose move**. The card stays in place.
2. Reload and click **Approve**. If **Doing** has fewer than two cards, both boards show the card at the end of that column.
3. Try again with a different card while **Doing** has two cards. Approval keeps the proposal with the reason. Select that card in Writer B, choose **Done**, click **Revise**, then approve the revision.

The two-card limit applies to proposal approval. Direct moves, additions and undo work as usual. Reloading the page keeps the proposal while the host is running. The [review app](../templates/review-react/README.md) keeps proposals in the document instead, so they are saved and can be made offline.

## Text editor

```sh
pnpm --dir examples/text-editor start
```

Two CodeMirror editors share one Text through [`@articollab/codemirror`](../docs/codemirror.md), each writer over one [WebSocket](../docs/sync.md#use-websocket). Try:

- Type in both at once, including emoji and Chinese: edits converge without a Sync button.
- Select text in one editor: the other shows its caret or range, shared through [presence](../docs/sync.md#share-presence). Turn that writer **Offline** and its caret goes at once.
- Turn one writer **Offline**, keep typing, then go back online.
- Make a word bold or a line a heading in one editor while the other types in it. Formatting is drawn with CodeMirror decorations.
- Type with an input method such as Zhuyin while the other writer types: only the confirmed text is sent, as its own undo step.

[`editor.js`](text-editor/editor.js) adds what this editor does beyond the package: the toolbar's marks and paragraphs, Enter in lists and headings, and the decorations that draw them. [`presence.js`](shared/presence.js) validates shared cursors.

## Rich text editor

```sh
pnpm --dir examples/rich-editor start
```

Two ProseMirror editors share one Text. Bold, italic, code and links are [marks](../docs/collections.md#format-text); headings, lists, quotes and code blocks are [paragraph attributes](../docs/collections.md#format-paragraphs). Try:

- Make a list, press <kbd>Tab</kbd> to nest an item and <kbd>Enter</kbd> to add one, while the other writer types in it.
- Click **☐ Tasks** for a task list, and check a task in either writer: the box is that line's `checked` attribute. Click **• List** in it to switch the list's kind in place.
- Turn writer A **Offline**, edit a paragraph, then reload this tab while the host is still running. A reopens with the same writer ID and its saved edits. Turn **Offline** off to send them to writer B. Reload can recover edits once their IndexedDB write has finished. Within a browser profile, each writer can be open in one tab at a time. Restarting the host starts a fresh document in this example.
- Add a link to `javascript:alert(1)`: the server drops it, and the writer sees it go.
- Click **Image** to put an image in the text, an [embed](../docs/collections.md#embed-objects-in-text). Select it and click **Image** again to describe it: the other writer sees the new description on the same image. An image whose address is not `http:` or `https:` comes back empty from the server.
- Click **Rule** in the middle of a paragraph: it splits there, and the rule is a line of its own in the Text.
- Click **Table** for a [table](../docs/tables.md), and press <kbd>Tab</kbd> to go through its cells: in the last one, it adds a row. Press <kbd>↓</kbd> in the last cell to keep writing below the table. More buttons show while you are in a table. Move a row with **Row ↑** while the other writer types in it, and add a column in one writer while the other adds a row. Images and formatting work in cells; headings and lists do not.
- Type with an input method such as Zhuyin, in the text or in a cell, while the other writer types: candidates stay in your editor, and only the confirmed text is sent, as its own undo step. <kbd>Esc</kbd> cancels without sending anything.

### Review a replacement

1. In writer A, type “The meeting is on Friday.” and select “Friday”. Enter “Monday” in **Replacement text** and click **Propose replacement**. Both editors still show “Friday”.
2. In writer B, insert text before “Friday”, then click **Approve**. The replacement follows the selection and both editors show “Monday”.
3. Try another proposal and change a character within the selected word before approving. The proposal shows what changed and keeps the original suggestion. In writer B, select the current text, click **Revise**, then approve the revised proposal.

The host keeps one proposal in memory, so reloading the tab keeps it and restarting the host starts fresh. Select plain text in one paragraph, outside tables. Approval checks the current document on the server. The [review app](../templates/review-react/README.md) keeps proposals in the document instead, so they are saved and can be made offline.

### Save and restore versions

1. Type some text, enter a name under **Versions** and click **Save version**.
2. Change the text: rewrite it, make it bold, add an image. Turn writer B **Offline** and type at the end.
3. Click **Preview** to see the version's text, then **Restore**. Writer A shows the version again at once. When B goes online, its offline edit merges with the restore.

A version is what `server.snapshot()` returned. [`versions.ts`](rich-editor/versions.ts) keeps them in memory, so restarting the host starts fresh; an application stores them in its database. Restoring one calls [`handle.restore(snapshot)`](../docs/sync.md#versions-and-restore). It is a new commit, so it does not rewrite history and the server's link policy checks it. To undo a restore, save a version first and restore that one.

### Come back after a long time offline

This host keeps only the last 20 changes, as a server keeps a limited history.

1. Turn writer A **Offline** and type a sentence.
2. In writer B, type more than 20 characters: each one is a change.
3. Turn writer A **Offline** off. Its history is gone from the server, so A starts again from the server's text and replays the edits it had not sent, in the same writer session. Both writers converge, and A says it came back this way.

`connectSync` does this on its own when the server's history no longer reaches a writer; see [Coming back after a long time offline](../docs/recovery.md#coming-back-after-a-long-time-offline).

[`editor.js`](rich-editor/editor.js) connects the editor to Text with [`textSync`](../docs/prosemirror.md). During input method composition, the plugin holds remote updates to that editor and sends the confirmed text when composition ends.

## Tiptap in React

```sh
pnpm --dir examples/tiptap-react start
```

Two writers share one Text, each a React tree with a [Tiptap](https://tiptap.dev) editor and StarterKit. The page loads React and Tiptap from esm.sh, so it needs internet access; there is no bundler. Its import map loads ProseMirror once, and every Tiptap module leaves ProseMirror to it (`?external=`), so Tiptap and Articollab use the same copy. Try:

- Use the toolbar or shortcuts for bold, strikethrough, underline, headings and lists while the other writer types.
- Click **☐ Tasks** for a task list, nest a task with <kbd>Tab</kbd>, and check it in the other writer.
- Pick a language for a code block, and press <kbd>Shift</kbd>+<kbd>Enter</kbd>: the new line is a paragraph of its own in both writers.
- Turn one writer **Offline**, quote a paragraph there and edit it in the other writer, then go back online.
- Press **Undo** or <kbd>Ctrl</kbd>+<kbd>Z</kbd>: only your own edits come back.
- Click **Image** to put an inline image in the text, then select it and click **Image** again to describe it.
- Type `---` at the start of a paragraph, or click **Rule**, for a horizontal rule.

### Comment on text

1. In writer A, select “Friday” in “The meeting is on Friday.”, click **Comment**, write a comment and click **Post**. Both writers highlight “Friday” and show the thread.
2. In writer B, type right before “Friday”: the highlight stays on “Friday”. Type inside it, and the new text joins it.
3. Reply in writer B, and click the highlighted text to show its thread.
4. Delete “Friday” in writer A. The thread stays, under **Original text deleted**, with the text it was about. Writer A, who began it, can select other text and click **Attach to selection**.
5. Click **Resolve**: the highlight goes, and the thread folds away under **Resolved**.

A thread is a [range](../docs/comments.md) of the Text and its comments, in two Maps. The server checks each change in [`schema.js`](tiptap-react/schema.js): a comment's author must be the writer that sent it, only its author edits or deletes it, and anyone can resolve a thread. Undo and restore put text back with new identities, so a thread on deleted text stays detached until its author attaches it again.

[`app.js`](tiptap-react/app.js) adds the [`ArticollabText`](../docs/tiptap.md) extension from `@articollab/tiptap` and draws the other writers' carets; [`page.js`](tiptap-react/page.js) creates the sync clients outside React. The comments panel uses `setHighlights` and `highlightsAt`.

## Folder tree

```sh
pnpm --dir examples/file-tree start
```

Two writers share a folder tree. One Map holds the nodes, each with its parent, kind and name, and an [index](../docs/collections.md#group-and-order-the-keys) lists a folder's nodes. Try:

- Turn one writer **Offline**, move `docs` into `src` there and `src` into `docs` in the other, then go back online. A tree cannot hold both moves; the server keeps the first and tells the other writer.
- Create `notes.md` in the same folder in both writers at once: the server names one `notes (2).md`.
- Delete a folder, then **Undo**: it comes back with everything in it, as `src (2)` if its name was taken since. A file the other writer moved into a deleted folder is deleted with it.
- Create a folder in one writer, put a file in it in the other, then **Undo** in the first: the folder stays, and that writer is told why.

[`tree.js`](file-tree/tree.js) has the document and its [actions](../docs/actions.md), which the page and the server both run. [`policy.ts`](file-tree/policy.ts) covers undo and pages that skip the actions: [checks](../docs/server-wire.md#check-the-result) refuse what would break the tree, reading only the nodes that changed, and a resolver numbers a name that is taken.

Movable-tree CRDTs need a dedicated algorithm for concurrent moves. Here the server decides, so short rules are enough.

## Several servers

```sh
pnpm --dir examples/several-servers start
```

Hosts A and B share one Postgres database, here [PGlite](https://pglite.dev) in memory, through [server stores](../docs/sync.md#persist-the-server) on a pool. A front hands each sync request to the next running host in turn, as a load balancer that knows nothing about documents would. Try:

- Add notes in both writers. The host that opened the document first holds its lease. The other host [forwards](../docs/sync.md#run-several-servers) its requests to the holder, event streams included. The panel shows the holder and how many requests each host received.
- Click **Stop** on the host that holds the document. It saves and releases its lease, and the other host takes the document over on the next request. Both writers carry on.

[`server.ts`](several-servers/server.ts) starts the hosts with `forward: forwardRequest`, and stores record each host's `address` with its lease.

## Shared helpers

`examples/shared/` holds the small pieces the examples share: a static asset server, the sync status badge with its offline switch and the IndexedDB writer stores.
