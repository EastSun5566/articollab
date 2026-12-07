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
| One reorders a card, another moves it to another column | Both apply | Keep one List for order and a Map for each card's column, like the [Kanban board](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#kanban-board) |
| One moves a tree node to another folder, another reorders its old folder | With each folder's children as an array in a Map, the node can appear in both folders | Keep each node's parent in a Map and one List for order |
| Both set different fields of one Map value | The later value wins whole, and the other field change is lost | Use [`update()`](collections.md#change-some-fields): each writer's fields are kept |
| One updates a Map value, another deletes it | The update is rejected if the delete arrives first | Nothing to do |
| Both claim the same task | With `set()` or `update()`, the later claim wins | Use [`expect`](collections.md#write-only-if-unchanged): the first to arrive wins, the other is rejected |
| One bolds a word, another types inside it or right after it | Typed text joins the mark inside it, and after it only if the mark [expands](collections.md#format-text) there | Choose each mark's `expand` |
| One bolds, another unbolds, overlapping | The later wins where they overlap | Nothing to do |
| One deletes a comment's text, another types inside it | The comment covers only what was typed; with nothing typed, it is empty | Show the thread's quote, as in [Comments](comments.md#limits) |
| One moves a paragraph, another types in it | Text has no paragraph move: the moved copy has new IDs, so the typing stays at the old place, at the end of the paragraph before it, and comments on the paragraph become empty | Nothing yet: the paper leaves moving paragraphs and other blocks as an open problem |

Moving a paragraph means deleting it and inserting a copy. Delete the line break before the paragraph with it, not the one after: paragraph attributes such as a heading belong to the line break that starts the paragraph, so deleting the one after hands them to the next paragraph.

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

Inside means between two characters that were next to each other for the writer who deleted them, so text typed right before or after the deleted text stays. The policy deletes the typed characters rather than dropping their insertion, so the writer's later edits next to them still apply.

### Keep a replacement that lost as a proposal

A batch that deletes text a concurrent commit already deleted, and types new text, replaced something another writer replaced first. Keep it as a proposal instead:

```ts
const proposeReplacements: Policy = ({ batch, concurrent }) => {
  if (concurrent === null) return batch.operations;
  const edits = batch.operations.filter((operation) => operation.path === "body");
  const inserts = edits.flatMap((operation) => operation.type === "text/insert" ? [operation] : []);
  const replacedAgain = edits.some((operation) => operation.type === "text/delete" && operation.ranges.some(({ start, count }) =>
    Array.from({ length: count }, (_, offset) => ({ bunchId: start.bunchId, counter: start.counter + offset }))
      .some((id) => concurrent.deleted("body", id))));
  if (!replacedAgain || inserts.length === 0) return batch.operations;
  // Keep the typed text, deleted: the writer's later edits may be next to it.
  const typed = inserts.map((insert) => ({ start: insert.id, count: Array.from(insert.value).length }));
  return [
    ...batch.operations.filter((operation) => operation.path !== "body" || operation.type === "text/insert"),
    { type: "text/delete", path: "body", ranges: typed },
    { type: "map/set", path: "proposals", key: `${batch.clientId}:${batch.seq}`,
      value: { at: { anchor: inserts[0]!.before, bind: "left" }, text: inserts.map((insert) => insert.value).join("") } },
  ];
};

const server = createServer(Draft, {
  resolve: (context) => dropStranded({ ...context, batch: { ...context.batch, operations: proposeReplacements(context) } }),
});
```

The writer whose replacement lost sees its text go and the proposal appear; an app can show it next to the word, with a button that applies it.

### What they guarantee

- Both work whichever edit arrives first, with plain edits and no tags in the document. The [tests](https://github.com/EastSun5566/articollab/blob/main/test/concurrency-scenarios.test.ts) check each in both orders, offline and typed a character at a time.
- Every deletion takes the concurrent typing inside it, not only a selection the writer deleted. Two writers deleting next to each other at the same time also take what a third typed between them.
- A replacement becomes a proposal when another writer deleted the same text first, whether that writer replaced it or only deleted it.
- `concurrent` is `null` for a batch from a writer before 0.16, or when its `baseSeq` is older than the commits the server keeps. The edits then land as they would without the policies. Raise `maxHistory` for writers that stay offline long, or reject such batches.
- A Map [`expect`](collections.md#write-only-if-unchanged) is built in and checks values instead: the server compares them with what it has when the batch arrives.

[Previous: Concepts](concepts.md) · [Next: Collections](collections.md)
