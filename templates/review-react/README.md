# Articollab review app

A note and a small board that several people edit at once, where some changes wait for someone else's approval: replacing a piece of text, or moving a card to another column. Proposals are part of the shared document, so everyone sees them, they are saved with it, and a writer can propose while offline. The server decides when a proposal still applies.

It installs the published [Articollab](https://eastsun5566.github.io/articollab/) packages from npm, as an app outside this repository would. The infrastructure (sessions, the server, WebSocket sync, offline storage) is the [Tiptap and React starter](../tiptap-react/README.md)'s.

## Start

Use Node.js 24 or later.

```sh
npx degit EastSun5566/articollab/templates/review-react my-review
cd my-review
npm install
npm run dev
```

Open http://localhost:5173 in two different browsers, or in a normal and a private window. Each browser is one person, and only someone other than a proposal's author can approve it. Each path is its own document.

To run it as in production, `npm run build`, then `npm start`. `PORT` changes the port, and documents are saved in `data/`.

On first startup, the server publishes the completed signing key at `data/.session-secret` using a hard link so concurrent starts share one key. If your filesystem lacks hard-link support, set `SESSION_SECRET` to a random value of at least 32 bytes.

## Try it

**Replace text**

1. In the first browser, type “The meeting is on Friday.” in the note and select “Friday”. Enter “Monday” as the replacement text and click **Propose replacement**. Both browsers list the proposal, and the note still says “Friday”.
2. In the second browser, type something before “Friday”, then click **Approve**. Both notes say “Monday”: the proposal follows the text it selected.
3. Propose replacing another word, and change a letter inside it before approving. Approval keeps the proposal in conflict, with the reason and the text that is there now. Select the current text, click **Revise with selection**, and approve the revision in the other browser.

**Move a card**

1. Add three cards. Move two of them into Doing with the arrows. The arrow into Doing is now off for the third.
2. Choose Doing for the third card and click **Propose**. Approving it in the other browser puts the proposal in conflict: Doing already has two cards.
3. Choose Done in the proposal and click **Revise**. Approve it in the other browser, and the card moves to the end of Done.

## How it works

| File | |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | The document: `body` (a Text), the board (`order`, the card IDs in board order, and `cards`, each card's `{ title, column }`), and `proposals`. The schema checks the values of both Maps on both sides, and its `version` turns away a tab running an earlier version at its first edit. |
| [`src/proposals.ts`](src/proposals.ts) | Proposing a replacement or a move, and asking the server to approve one. A replacement records cursors bound to its first and last characters, plus the original text. |
| [`src/board.ts`](src/board.ts) | Adding and moving cards, as [actions](https://eastsun5566.github.io/articollab/#/actions) shared by the page and the server. The page runs one at once, and the server runs it again on the board as it is by then. A move changes only the card's column, with `cards.update()`, so a title edited at the same time is kept. |
| [`server/policy.ts`](server/policy.ts) | The server's rules for every batch, also one that is not an action, since a modified page can send any edit. Two [checks](https://eastsun5566.github.io/articollab/#/server-wire?id=check-the-result) look at the board a batch leaves: at most two cards are in Doing, and every card is on the board once. `reviewPolicy` looks at the operations. Writers may propose as themselves, revise a proposal in conflict, and withdraw their own; only approval marks a proposal applied or in conflict. Links must use `http:` or `https:`. Text typed in a paragraph that another writer drags elsewhere at the same time follows it ([Keep typing in a moved paragraph](https://eastsun5566.github.io/articollab/#/concurrency?id=keep-typing-in-a-moved-paragraph)). Text typed into text that another writer deleted at the same time goes with it ([Delete what was typed into deleted text](https://eastsun5566.github.io/articollab/#/concurrency?id=delete-what-was-typed-into-deleted-text)). |
| [`src/refusals.ts`](src/refusals.ts) | What the page says when a check or an action refuses the writer's edit, also when the answer arrives after a reload. It also cancels later plain edits that depend on a refused one. |
| [`server/review.ts`](server/review.ts) | `POST /review/<document>/approve`. In the document's write queue (`host.use`), it runs an action of the server's own with [`server.act()`](https://eastsun5566.github.io/articollab/#/actions?id=run-one-on-the-server), which applies the change to the document as it is now and marks the proposal applied, in one commit. If the change can no longer be made, it marks the proposal in conflict. |
| [`server/server.ts`](server/server.ts) | One Node.js server: the sync host under `/sync/`, the approval route, and the app. |
| [`src/App.tsx`](src/App.tsx), [`src/Proposals.tsx`](src/Proposals.tsx), [`src/Board.tsx`](src/Board.tsx) | The page: the Tiptap note, the proposals, and the board. |

Approval is an action too, but not one of those that the server takes from writers, so nobody can approve by sending an edit. It moves a card with the page's own `moveCard`, and the checks look at the result, so the limit on Doing also holds for approvals. It is committed whole or not at all.

`npm test` runs the flows above against the real server, together with the starter's own tests. `npm run check` type-checks everything.

## What approval guarantees

Approval checks the document as the server has it at that moment. It is not a lock. The tests in [`test/review.test.ts`](test/review.test.ts) show what that means:

- **A revised proposal.** The server stamps every revision. **Approve** sends the stamp from the reviewer's screen, so a request for an older revision asks the reviewer to read the current proposal before trying again.
- **A lost response.** Approving an applied proposal again changes nothing and answers that it is applied, so a client that lost the answer can simply retry. Two approvals at once are run one after the other, and the change is applied once. A writer whose answer was lost learns the outcome from the server's commits, and its proposal is stored once.
- **A proposal made offline** waits on the writer's device and reaches the others when it reconnects. It can then be approved like any other.
- **An edit made offline that arrives after approval** still merges, apart from text typed into what approval replaced. Approval could not see it. If someone offline turned “Friday” into “Fri-ish” while “Friday” was approved as “Monday”, their deletion does nothing (those characters are already gone), and the policy deletes “-ish”, which was typed into a word that is gone; a sentence they added elsewhere merges. A card moved offline to Done ends in Done, even after an approved move to Doing, since it is the later change to the card's column. The proposal still reads as applied.
- **A paragraph moved before approval.** A replacement's range points to where its text was. When someone has since dragged that paragraph elsewhere, approval finds the text gone and marks the proposal in conflict (“The selected text was deleted.”); propose it again where the text is now.

So a rule that must always hold, such as the limit on Doing, belongs in the server's checks, which see every batch, including late ones. Approval is for changes someone should look at first.

When a batch would leave a third card in Doing, the server refuses the whole batch, whichever operations it used. The card returns to its original column and position, any other edits in that batch are undone too, and the board says why. The page turns the arrow into a full Doing off, so this happens only when someone else fills Doing at the same time, or while you are offline.

A refused move does not take the later ones with it. Say you move a card into Doing offline, then move another card and add a third. If the server refuses the first move, it still runs the other two on the board as it is.

That holds because they are actions. A plain edit names the exact places it saw on the page, so one that builds on a refused edit can never apply. The page then calls [`rejectConflicting()`](https://eastsun5566.github.io/articollab/#/sync?id=status-and-failures), which cancels only such edits and sends the rest, and the board says how many were undone. This page makes no such edits; it matters once you add your own.

## Updating from an earlier version

Documents saved before Articollab 0.16 keep the board in `columns` and `titles`. Keep the original `data/` with a compatible app and use a separate data directory to start fresh.

From Articollab 0.17, the editor writes a paragraph you drag elsewhere as a move. A server running Articollab 0.16 refuses that edit, so update the server together with the page. Documents saved in `data/` by 0.16 still load.

Deploy the review server and page together, then reload any open tabs. Approval requests now include the displayed revision. The updated app can still read and approve proposals saved before revisions were added.

From Articollab 0.19, the server saves why it refused an edit. Once `data/` holds such a refusal, a server running 0.18 cannot open that document, so back up `data/` before updating.

From Articollab 0.21, cards are added and moved with actions. Deploy the server and page together, as before. Tabs still open from the earlier version keep working. A checkpoint with an unsent action cannot be read by the earlier version.

If the updated app cannot use a checkpoint saved in this browser, it pauses before syncing. Use **Download checkpoint** to save a JSON copy of the checkpoint and its unsent edits for manual recovery with a compatible version. The app keeps the draft in the browser until you confirm **Discard and start fresh**.

If the browser cannot read the stored entry, the app leaves it in place and offers to reload.

While the connection retries, you can keep editing offline. If sync stops, the page disables editing. Use **Download draft** before leaving to keep a JSON checkpoint of the current document and pending edits, even if the last IndexedDB save failed. Keep the file private. It includes the writer's session. Copy any input the editor reports separately, as it never reached the document. Reloading can only restore what reached IndexedDB.

## Next steps

- **Sign-in.** Replace the anonymous sessions in `server/sessions.ts` with your own accounts, and decide in `server/review.ts` who may approve.
- **History.** Applied proposals stay in the list. Delete them from the server after a while, or show only recent ones.
- **More kinds of proposals.** Add a kind to `Proposal` in `src/schema.ts`, a check to `server/review.ts`, and a rule to `server/policy.ts`.
- **More actions.** Add one to `boardActions` in `src/board.ts`, and a message for each code it refuses with to `src/refusals.ts`.
- **More rules.** Add a check to `reviewChecks` in `server/policy.ts`, and its message to `src/refusals.ts`.
