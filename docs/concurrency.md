# Concurrent edits

Edits to different parts of a document never conflict: List and Text edits name elements by [stable ID](concepts.md#why-list-and-text-use-stable-ids), not by index. This page is about edits that do conflict, such as two writers changing the same word. Every writer ends with the same result, but the result can depend on which edit reaches the server first. Each result below has a test, in both orders, in [`concurrency-scenarios.test.ts`](https://github.com/EastSun5566/articollab/blob/main/test/concurrency-scenarios.test.ts).

Three rules explain them:

- **A deletion deletes the IDs it names**, nothing else. Text inserted next to a deleted character, or between two, still lands; the deleted characters stay as tombstones to anchor it.
- **An insertion goes right after the element on its left.** Of two insertions after the same element, the one the server applies later ends up first.
- **Where two edits set the same thing**, such as a Map key, a List element's position or a mark on a character, the one the server applies last wins.

The design follows the paper [Text Editing with Character IDs: Collaboration Made Simple](https://mattweidner.com/assets/pdf/articulated.pdf), which also proposes conflict-aware edits. The server policies [below](#conflict-aware-edits) build them.

## What happens

| Writers do this at once | Result | What the app can do |
| --- | --- | --- |
| One deletes "color", another adds "u" to make it "colour" | "u" is left on its own | [Delete what was typed into deleted text](#delete-what-was-typed-into-deleted-text), in either order |
| Both replace "Friday", with "Monday" and "Sunday" | "MondaySunday" or "SundayMonday" | [Keep the later replacement as a proposal](#keep-a-replacement-that-lost-as-a-proposal): the first to arrive wins |
| One deletes a sentence, another types in it | What was typed stays, without the sentence | [Delete what was typed into deleted text](#delete-what-was-typed-into-deleted-text) |
| Both type forward at the same spot | Each writer's text stays together | Nothing to do |
| Both type backward, or prepend List items one at a time, at the same spot | Interleaved when their batches arrive interleaved, as when both are online | Write each run of items in one transaction, or sort by a field rather than by position |
| One moves an item, another inserts after it | The insertion stays at the item's old place | Nothing: the item moved, its neighbors did not |
| Both move the same item | The later move wins; the item never appears twice | Nothing to do |
| One reorders a card, another moves it to another column | With one List for order and a Map for each card's column, both apply | Nothing, or write column and [rank](collections.md#let-people-order-a-group) together, as in [Boards and file trees](boards-and-trees.md#a-board): the later move wins whole |
| One moves a tree node to another folder, another reorders its old folder | With each folder's children as an array in a Map, the node can appear in both folders | Keep the nodes in one Map, each with its parent, as in [Boards and file trees](boards-and-trees.md#a-file-tree) |
| Both set different fields of one Map value | The later value wins whole, and the other field change is lost | Use [`update()`](collections.md#change-some-fields), or [merge Map values set at the same time](#merge-map-values-set-at-the-same-time): each writer's fields are kept |
| One sets a Map value, another updates other fields | Arriving later, the set wins whole | [Merge Map values set at the same time](#merge-map-values-set-at-the-same-time), in either order |
| One updates a Map value, another deletes it | The update is rejected if the delete arrives first | Nothing to do |
| Both claim the same task | With `set()` or `update()`, the later claim wins | Use [`expect`](collections.md#write-only-if-unchanged): the first to arrive wins, the other is rejected |
| One bolds a word, another types inside it or right after it | Typed text joins the mark inside it, and after it only if the mark [expands](collections.md#format-text) there | Choose each mark's `expand` |
| One bolds, another unbolds, overlapping | The later wins where they overlap | Nothing to do |
| One deletes a comment's text, another types inside it | The comment covers only what was typed; with nothing typed, it is empty | Show the thread's quote, as in [Comments](comments.md#limits) |
| One moves a paragraph, another types in it | The moved copy has new IDs, so the typing stays at the old place, at the end of the paragraph before it, and comments on the paragraph become empty | [Keep typing in a moved paragraph](#keep-typing-in-a-moved-paragraph): move with `moveBlocks()`, as the editor bindings do when a writer drags paragraphs, and the typing lands in the copy, in either order |
| Both move the same paragraph | Without the policy, the paragraph appears twice | With [the policy](#keep-typing-in-a-moved-paragraph), the first move to arrive wins |

Text has no paragraph move: [`moveBlocks()`](collections.md#move-paragraphs) deletes the paragraphs and inserts a copy, and marks each copied character with the one it copies, so a server policy can tell a move from a deletion.

## Conflict-aware edits

The paper proposes two edits for words and sentences: a range deletion, which also deletes what other writers typed inside the range meanwhile, and a conditional edit, which applies only if the word is unchanged. Both depend on which edits were made at the same time, and the server knows: every batch carries `baseSeq`, the last commit its writer had seen, and a [server policy](server-wire.md#see-what-the-writer-had-not-seen) gets the commits other writers made after it as `concurrent`. Writers make plain edits, and the server decides the same way whichever edit arrives first.

```ts
import { createServer, defineDocument, map, text, type Cursor, type ServerResolver } from "@articollab/core";

type Proposal = { at: Cursor; text: string };

export const Draft = defineDocument({ body: text(), proposals: map<Proposal>() });
type Policy = ServerResolver<typeof Draft.definition>;
```

### Delete what was typed into deleted text

```ts
const dropStranded: Policy = ({ batch, concurrent }) => {
  const stranded = concurrent?.textInsideDeletions("body", batch.operations) ?? [];
  if (stranded.length === 0) return batch.operations;
  return [...batch.operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
};
```

`textInsideDeletions` finds, in either order:

- text this batch typed into text that a concurrent commit deleted;
- text a concurrent commit typed into text that this batch deletes.

Inside means between two characters that were next to each other for the writer who deleted them, as that writer saw the text when deleting, so text typed right before or after the deleted text stays, and so does text the deleting writer had already seen. The policy deletes the typed characters rather than dropping their insertion, so the writer's later edits next to them still apply.

### Keep a replacement that lost as a proposal

A batch that types text in place of text a concurrent commit already deleted replaced something another writer replaced first. `lostReplacements` finds that typed text, run by run; keep each run as a proposal instead:

```ts
const proposeReplacements: Policy = ({ batch, concurrent }) => {
  const lost = concurrent?.lostReplacements("body", batch.operations) ?? [];
  if (lost.length === 0) return batch.operations;
  // Keep the typed text, deleted: the writer's later edits may be next to it.
  return [
    ...batch.operations,
    { type: "text/delete", path: "body", ranges: lost.flatMap((run) => run.ranges) },
    ...lost.map((run, index) => ({ type: "map/set" as const, path: "proposals" as const,
      key: `${batch.clientId}:${batch.seq}:${index}`, value: { at: run.at, text: run.text } })),
  ];
};

const server = createServer(Draft, {
  // Find stranded text in the writer's own edits, before the proposals add their deletion.
  resolve: (context) => proposeReplacements({ ...context, batch: { ...context.batch, operations: dropStranded(context) } }),
});
```

A run is lost when the character before it or after it, as its writer saw the text, was deleted by both this batch and a concurrent commit. The rest of the batch lands as it is: typing elsewhere, other deletions and formatting.

The writer whose replacement lost sees its text go and the proposal appear; an app can show it next to the word, with a button that applies it.

### Keep typing in a moved paragraph

Move paragraphs with [`moveBlocks()`](collections.md#move-paragraphs), and follow the moves on the server:

```ts
const followMoves: Policy = ({ batch, concurrent }) => concurrent?.followMoves("body", batch.operations) ?? batch.operations;
```

`followMoves` returns the batch's operations with concurrent moves taken into account, in either order:

- **The move arrived first.** What this batch typed, deleted, formatted or set in a paragraph that a concurrent commit moved applies to the copy. A paragraph moved twice is followed to its last copy. A mark the writer then sets over what it typed there follows it into the copy too, even before the writer has seen the move, and one reaching outside the moved text keeps to what did not move, as when the typing arrives first.
- **The typing arrived first.** When this batch moves paragraphs, what concurrent commits typed in them is typed again in the copy, after the copy of what its writer saw before it. Their deletions, paragraph attributes, marks and embed values carry over too. The text typed again marks what it copies, so the writer's later typing after it follows it as well.
- **Two writers move the same paragraphs, or both move paragraphs to or from the top.** The first move to arrive wins, and the later one is taken back as a whole: what it moved stays, its copy goes, and what the writer typed in its copy, in the same transaction or later, follows back. Every paragraph appears once. A move from the top also loses when another writer has since put a paragraph right after the paragraphs it moves, which its writer did not see.
- **Undo and redo.** [Undoing](transactions.md#undo-and-redo) a move moves the paragraphs back, marked as a move too: they come from where they are now, with their attributes, marks and the text typed in them since, so typing concurrent with the undo follows them like any move. Paragraphs another writer moved or deleted since stay where they are. A step that also typed or deleted, such as typing right after the move within `captureTimeout`, takes that back too, and the server still sees a move. Redo moves them again. When the undo finds the paragraphs there again, for example because the server took the move back, it only takes the copy away, with the text typed in it since going to the paragraph, and redo leaves all of it so.

Typing at the start of the document stays with the paragraph it was typed in. For example, move `Three` above `One` and `Two`, then undo. If another writer types `!` before `One`, redo gives `Three`, `!One`, `Two`.

A copy goes between paragraphs: at the end of the paragraph its writer put it after, after anything typed there meanwhile.

Chain it before the other policies, so they see where the moved text went:

```ts
const withMoves = createServer(Draft, {
  resolve: (context) => {
    const moved = { ...context, batch: { ...context.batch, operations: followMoves(context) } };
    return proposeReplacements({ ...moved, batch: { ...moved.batch, operations: dropStranded(moved) } });
  },
});
```

`textInsideDeletions` and `lostReplacements` take a move for a move: what a move deleted and copied is not deleted text, and its copy is not typed text.

The server needs to keep what each commit copies, so it records it with each commit in memory, in [log entries and checkpoints](reference.md#server-checkpoints), and leaves it out of the commits it sends: clients before 0.17 never see it. Upgrade servers first: a server before 0.17 rejects a batch from `moveBlocks()`, and a checkpoint or log that holds copies.

What it does not cover:

- A writer that moves paragraphs while its earlier batches are still pending moves them as its copy shows them. When its copy differs from the server's, for example because the server took back its earlier move, the move can split or join paragraphs, or leave typing at the old place. The move loses as a whole when the paragraphs it takes hold other text its writer saw. Every writer still converges.
- Undo knows only its own writer's moves. It follows the paragraph's line break when another writer's move to or from the top took it, but after several writers moved the same paragraphs, an undo can still join a paragraph to its neighbor or leave an empty one, as its writer's copy shows it. Every writer still converges.
- Comments and cursors on a moved paragraph still become empty.
- A transaction that moves the same paragraphs twice, or moves paragraphs to the top and then others to or from it, keeps its moves only when nobody else changed the Text meanwhile. Otherwise they are all taken back, and every paragraph stays where it was. Make each move its own transaction to keep them.
- When the server takes back only some of the moves a writer sent since it last heard from the server, text it typed at the start of a paragraph meanwhile can land in the paragraph next to it. Every writer still converges.
- Only whole paragraphs move: `moveBlocks()` has no form for an arbitrary range.
- A transaction that types a line break and moves a paragraph it starts, or joins a paragraph to one it just moved, keeps the move only when nobody else changed the Text meanwhile. Otherwise the move is taken back, and with it a line break it typed there, or a deletion beside it. Make them separate transactions to keep them.
- A mark whose ends moves took apart the other way round keeps to the old place, where it marks nothing of the moved text. Where the server placed a writer's typing apart from text the writer saw next to it, a mark over both can end before it starts wherever it goes: `followMoves` drops that mark rather than have the batch rejected.

### Merge Map values set at the same time

Code that sets whole values, such as a form, an editor's attributes or imported data, loses the fields another writer changed meanwhile: the later value wins whole. Merge them on the server instead:

```ts
const Cards = defineDocument({ cards: map<{ title: string; owner: string }>() });

const cards = createServer(Cards, {
  resolve: ({ batch, concurrent }) => concurrent?.mergeMapSets("cards", batch.operations) ?? batch.operations,
});
```

`mergeMapSets` compares each set with the value its writer saw: the value at the batch's `baseSeq`, with the writer's own earlier batches applied as it sent them, even when the server merged them.

- **Both values are objects.** The set becomes a set of the server's value with the fields the writer changed, added or removed changed the same way, so the other writers' changes stay, in either order. Where two writers changed the same field, the later one wins, as with `update()`.
- **The set changes nothing.** A form saved again sets the value its writer saw; the set is dropped and the other writers' changes stay. That includes another writer's delete: saving again does not put the key back.
- **Otherwise the set stays as it is**: values that are not objects, a key its writer saw absent, a key another writer deleted meanwhile, which the set puts back, and a merged value the payload schema rejects.

The server needs the value each key had before each commit, so it keeps it with each commit in memory and [checkpoints](reference.md#server-checkpoints); log entries do not change. Upgrade servers first: a server before 0.17 rejects a checkpoint that holds them.

What it does not cover:

- Fields merge at the top level only. Two writers changing different parts of one nested object or array: the later wins.
- [Undo](transactions.md#undo-and-redo) of a set still restores the whole value the writer had before, other writers' later changes to it included.
- Sets concurrent with history restored from a checkpoint before 0.17 stay as they are: the server knows the values only for the commits it makes or replays from a log.

### What they guarantee

- Both work whichever edit arrives first, with plain edits and no tags in the document. The [tests](https://github.com/EastSun5566/articollab/blob/main/test/concurrency-scenarios.test.ts) check each in both orders, offline and typed a character at a time.
- Every deletion takes the concurrent typing inside it, not only a selection the writer deleted. Two writers deleting next to each other at the same time also take what a third typed between them.
- A replacement becomes a proposal when another writer deleted the text next to it first, whether that writer replaced it or only deleted it. A deletion that only overlaps another, with typing elsewhere in the batch, is not a replacement.
- `concurrent` is `null` for a batch from a writer before 0.16, or when its `baseSeq` is older than the commits the server keeps. The edits then land as they would without the policies. Raise `maxHistory` for writers that stay offline long, or reject such batches.
- A Map [`expect`](collections.md#write-only-if-unchanged) is built in and checks values instead: the server compares them with what it has when the batch arrives. `mergeMapSets` merges sets instead of rejecting them.

[Previous: Concepts](concepts.md) · [Next: Collections](collections.md)
