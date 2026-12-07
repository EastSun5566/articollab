# Concurrent edits

Edits to different parts of a document never conflict: List and Text edits name elements by [stable ID](concepts.md#why-list-and-text-use-stable-ids), not by index. This page is about edits that do conflict, such as two writers changing the same word. Every writer ends with the same result, but the result can depend on which edit reaches the server first. Each result below has a test, in both orders, in [`concurrency-scenarios.test.ts`](https://github.com/EastSun5566/articollab/blob/main/test/concurrency-scenarios.test.ts).

Three rules explain them:

- **A deletion deletes the IDs it names**, nothing else. Text inserted next to a deleted character, or between two, still lands; the deleted characters stay as tombstones to anchor it.
- **An insertion goes right after the element on its left.** Of two insertions after the same element, the one the server applies later ends up first.
- **Where two edits set the same thing**, such as a Map key, a List element's position or a mark on a character, the one the server applies last wins.

The design follows the paper [Text Editing with Character IDs: Collaboration Made Simple](https://mattweidner.com/assets/pdf/articulated.pdf), which also proposes the two conflict-aware edits [below](#conflict-aware-edits).

## What happens

| Writers do this at once | Result | What the app can do |
| --- | --- | --- |
| One deletes "color", another adds "u" to make it "colour" | "u" is left on its own | Use a [range deletion and a conditional edit](#conflict-aware-edits) |
| Both replace "Friday", with "Monday" and "Sunday" | "MondaySunday" or "SundayMonday" | Use a [conditional edit](#apply-an-edit-only-if-the-word-is-unchanged): the first to arrive wins, the other is rejected |
| One deletes a sentence, another types in it | What was typed stays, without the sentence | Use a [range deletion](#delete-a-range-and-what-was-typed-into-it) |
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

The paper proposes two edits for words and sentences:

- **A range deletion** deletes everything between its first and last characters when it arrives, including what other writers typed there meanwhile.
- **A conditional edit** applies only if the word is unchanged when it arrives. Otherwise the server [rejects](server-wire.md#accept-transform-or-reject) the batch, and the writer's edit is undone.

Neither is a built-in operation. Build them with a [server policy](server-wire.md#accept-transform-or-reject): the writer marks its batch with an intent, a Map entry written in the same transaction, and the server's `resolve` reads the intent, rewrites or rejects the batch, and drops the intent so it is never stored.

```ts
import { createServer, defineDocument, map, text, type ClientDocument, type CursorRange } from "@articollab/core";

type Intent =
  | { kind: "deleteRange"; range: CursorRange }
  | { kind: "editWord"; range: CursorRange; original: string };

export const Note = defineDocument({ body: text(), intents: map<Intent>() });
```

Check intents with a [payload schema](collections.md#validate-payloads) in a real app.

### Delete a range and what was typed into it

```ts
function deleteRange(doc: ClientDocument<typeof Note.definition>, index: number, count: number) {
  doc.transact(() => {
    doc.state.intents.set(crypto.randomUUID(), { kind: "deleteRange", range: doc.state.body.rangeAt(index, count) });
    doc.state.body.delete(index, count);
  });
}
```

### Apply an edit only if the word is unchanged

```ts
function editWord(doc: ClientDocument<typeof Note.definition>, index: number, count: number, edit: () => void) {
  const original = Array.from(doc.state.body.toString()).slice(index, index + count).join("");
  doc.transact(() => {
    doc.state.intents.set(crypto.randomUUID(), { kind: "editWord", range: doc.state.body.rangeAt(index, count), original });
    edit();
  });
}

// "color" → "colour": only the "u" is new.
editWord(doc, 4, 5, () => { doc.state.body.insert(8, "u"); });
```

### Resolve intents on the server

```ts
const server = createServer(Note, {
  resolve({ batch, state }) {
    const tags = batch.operations.filter((operation) => operation.path === "intents");
    const rest = batch.operations.filter((operation) => operation.path !== "intents");
    if (tags.length === 0) return rest;
    const tag = tags[0]!;
    if (tags.length > 1 || tag.type !== "map/set") return [];

    // The range as the server has it now.
    const body = state.body;
    const range = body.rangeIndex(tag.value.range);
    if (range === undefined) return [];
    const now = Array.from(body.toString()).slice(range.index, range.index + range.count);

    if (tag.value.kind === "editWord") return now.join("") === tag.value.original ? rest : [];
    // Delete every character now in the range, instead of only those the writer saw.
    const ids = now.map((_, offset) => body.cursorAt(range.index + offset, "right").anchor!);
    const kept = rest.filter((operation) => operation.type !== "text/delete");
    return ids.length === 0 ? kept : [...kept, { type: "text/delete", path: "body", ranges: ids.map((start) => ({ start, count: 1 })) }];
  },
});
```

A real policy also checks that a conditional edit only changes text inside its range.

### What they guarantee

- A range deletion takes what the server already has in the range. Text typed into it that arrives later still lands, so when both writers edit the same word, both should use these edits: a range deletion with a conditional edit deletes the whole word in either order.
- The resolver replaces every deletion in a tagged batch with the range deletion, so put each range deletion in a batch of its own, as `deleteRange` does: another deletion in the same batch would be dropped without a rejection.
- A plain edit is never checked. Arriving after a conditional replacement, it lands next to the replacement.
- Text added right after a word, such as "-ish" after "Friday", is outside the word's range, so a conditional edit of the word does not see it.
- A Map [`expect`](collections.md#write-only-if-unchanged) is built in and works the same way: the server checks it against what it has when the batch arrives, not against what the writer saw.

[Previous: Concepts](concepts.md) · [Next: Collections](collections.md)
