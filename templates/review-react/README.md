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

## Try it

**Replace text**

1. In the first browser, type “The meeting is on Friday.” in the note and select “Friday”. Enter “Monday” as the replacement text and click **Propose replacement**. Both browsers list the proposal, and the note still says “Friday”.
2. In the second browser, type something before “Friday”, then click **Approve**. Both notes say “Monday”: the proposal follows the text it selected.
3. Propose replacing another word, and change a letter inside it before approving. Approval keeps the proposal in conflict, with the reason and the text that is there now. Select the current text, click **Revise with selection**, and approve the revision in the other browser.

**Move a card**

1. Add three cards. Move two of them into Doing with the arrows.
2. Choose Doing for the third card and click **Propose**. Approving it in the other browser puts the proposal in conflict: Doing already has two cards.
3. Choose Done in the proposal and click **Revise**. Approve it in the other browser, and the card moves to the end of Done.

## How it works

| File | |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | The document: `body` (a Text), the board (`order`, `columns`, `titles`), and `proposals`, a Map whose values the schema checks on both sides. |
| [`src/proposals.ts`](src/proposals.ts) | Proposing a replacement or a move, and asking the server to approve one. A replacement records cursors bound to its first and last characters, plus the original text. |
| [`src/board.ts`](src/board.ts) | Adding and moving cards, shared by the page and the server. |
| [`server/policy.ts`](server/policy.ts) | The server's rule for every batch. Writers may propose as themselves, revise a proposal in conflict, and withdraw their own; only approval marks a proposal applied or in conflict. At most two cards are in Doing, however a card gets there. Links must use `http:` or `https:`. |
| [`server/review.ts`](server/review.ts) | `POST /review/<document>/approve`. In the document's write queue (`host.use`), it checks the proposal against the document as it is now and, in one batch, applies the change and marks the proposal applied. Otherwise it marks the proposal in conflict. |
| [`server/server.ts`](server/server.ts) | One Node.js server: the sync host under `/sync/`, the approval route, and the app. |
| [`src/App.tsx`](src/App.tsx), [`src/Proposals.tsx`](src/Proposals.tsx), [`src/Board.tsx`](src/Board.tsx) | The page: the Tiptap note, the proposals, and the board. |

Approval writes as a writer of its own, which the policy trusts while approval runs. Its batch goes through the same policy as everyone else's, and approval checks the policy's answer before submitting, so a change is applied whole or not at all.

`npm test` runs the flows above against the real server, together with the starter's own tests. `npm run check` type-checks everything.

## What approval guarantees

Approval checks the document as the server has it at that moment. It is not a lock. The tests in [`test/review.test.ts`](test/review.test.ts) show what that means:

- **A lost response.** Approving an applied proposal again changes nothing and answers that it is applied, so a client that lost the answer can simply retry. Two approvals at once are run one after the other, and the change is applied once. A writer whose answer was lost learns the outcome from the server's commits, and its proposal is stored once.
- **A proposal made offline** waits on the writer's device and reaches the others when it reconnects. It can then be approved like any other.
- **An edit made offline that arrives after approval** still merges. Approval could not see it. If someone offline turned “Friday” into “Fri-ish” while “Friday” was approved as “Monday”, their deletion does nothing (those characters are already gone) and their insertion lands next to the replacement: “Monday-ish”. A card moved offline to Done ends in Done, even after an approved move to Doing, since it is the later change to the card's column. The proposal still reads as applied.

So a rule that must always hold, such as the limit on Doing, belongs in the server's policy, which sees every batch, including late ones. Approval is for changes someone should look at first.

## Next steps

- **Sign-in.** Replace the anonymous sessions in `server/sessions.ts` with your own accounts, and decide in `server/review.ts` who may approve.
- **History.** Applied proposals stay in the list. Delete them from the server after a while, or show only recent ones.
- **More kinds of proposals.** Add a kind to `Proposal` in `src/schema.ts`, a check to `server/review.ts`, and a rule to `server/policy.ts`.
