# Boards and file trees

Kanban boards, outlines and file trees have items that people move between groups and put in order. Keep all the items in one Map, and let each record name the group it is in:

| | A record | The group |
| --- | --- | --- |
| Board | `{ title, column, rank }` | The column |
| File tree | `{ name, kind, parent }` | The folder |

A move then changes one record. An item cannot be in two places or in none, however many people move it at once. With a List per column, or an array of children per folder, a move is a deletion and an insertion, and two writers who move the same card leave two copies.

You need four tools, each explained on its own page:

| To | Use |
| --- | --- |
| List a column or a folder | [`defineIndex()` and `group()`](collections.md#group-and-order-the-keys) |
| Let people order items by hand | [`rankIn()`](collections.md#let-people-order-a-group) |
| Move, add and delete | [Actions](actions.md) |
| Refuse what must never happen | [Checks](server-wire.md#check-the-result) |

## A board

```ts
import { createClient, createServer, defineActions, defineDocument, defineIndex, map } from "@articollab/core";
import { z } from "zod";

type Card = { title: string; column: string; rank: string };
const Board = defineDocument({ cards: map<Card>() });
const byColumn = defineIndex<Card>({ by: (card) => card.column, order: (card) => card.rank });

const actions = defineActions(Board, {
  addCard: {
    args: z.object({ id: z.string(), title: z.string(), column: z.string() }),
    run({ cards }, { id, title, column }, { refuse }) {
      if (cards.has(id)) refuse("cardExists");
      cards.set(id, { title, column, rank: cards.rankIn(byColumn, column, id) });
    },
  },
  moveCard: {
    args: z.object({ id: z.string(), column: z.string(), before: z.string().nullable() }),
    run({ cards }, { id, column, before }, { refuse }) {
      const card = cards.get(id) ?? refuse("cardGone");
      const rank = cards.rankIn(byColumn, column, id, before);
      if (card.column !== column || card.rank !== rank) cards.update(id, { column, rank });
    },
  },
});

const server = createServer(Board, { actions, onActionError: console.error });
const doc = createClient(Board, {
  clientId: server.openClient(),
  onBatch(batch) { queueMicrotask(() => doc.receive(server.receive(batch).commit)); },
});

doc.act(actions.addCard, { id: "c1", title: "Draft", column: "todo" });
doc.act(actions.addCard, { id: "c2", title: "Review", column: "todo" });
doc.act(actions.moveCard, { id: "c2", column: "todo", before: "c1" });
console.log(doc.state.cards.group(byColumn, "todo")); // [ 'c2', 'c1' ]
```

- **Name the card to go before**, not a position. When a card is dropped, take the ID of the card below it, or `null` at the end of the column. The server finds that card where it is by then.
- **Write the column and the rank in one `update()`.** A title that someone else changes at the same time is kept. When two writers move the same card, the later move wins whole.
- **Write nothing when nothing changes.** An `update()` with the values already there is still sent, and is an empty step to undo.

## A file tree

A tree needs no rank if it shows names in order. It has a rule that no single move can see: Ann moves `docs` into `src` while Bob moves `src` into `docs`. Each move is fine alone, and both together make a cycle. The action refuses the move that arrives second, because the server runs it on the tree as it is then:

```ts
import { createServer, defineActions, defineDocument, defineIndex, map, type DocumentState } from "@articollab/core";
import { z } from "zod";

type TreeNode = { name: string; kind: "folder" | "file"; parent: string };
const Tree = defineDocument({ nodes: map<TreeNode>() });
type State = DocumentState<typeof Tree.definition>;
const byParent = defineIndex<TreeNode>({ by: (node) => node.parent, order: (node) => node.name });

const isFolder = (state: State, id: string) => id === "root" || state.nodes.get(id)?.kind === "folder";

/** Whether a node is `ancestor` or lies below it. */
function isWithin(state: State, id: string, ancestor: string): boolean {
  const seen = new Set<string>();
  for (let at: string | undefined = id; at !== undefined; at = state.nodes.get(at)?.parent) {
    if (at === ancestor || seen.has(at)) return true; // Seen before: a cycle.
    if (at === "root") return false;
    seen.add(at);
  }
  return false;
}

const actions = defineActions(Tree, {
  moveNode: {
    args: z.object({ id: z.string(), parent: z.string() }),
    run(state, { id, parent }, { refuse }) {
      const node = state.nodes.get(id) ?? refuse("nodeGone");
      if (!isFolder(state, parent)) refuse("folderGone");
      if (isWithin(state, parent, id)) refuse("insideItself");
      if (node.parent !== parent) state.nodes.update(id, { parent });
    },
  },
  deleteNode: {
    args: z.object({ id: z.string() }),
    run(state, { id }) {
      if (!state.nodes.has(id)) return;
      const doomed = new Set([id]); // Grows while the loop goes down the tree.
      for (const at of doomed) for (const child of state.nodes.group(byParent, at)) doomed.add(child);
      for (const at of doomed) state.nodes.delete(at);
    },
  },
});

const server = createServer(Tree, {
  actions,
  onActionError: console.error,
  checks: {
    tree: {
      paths: ["nodes"],
      test({ after, changedKeys, reject }) {
        for (const id of changedKeys("nodes")) {
          const node = after.nodes.get(id);
          if (node !== undefined && (!isFolder(after, node.parent) || isWithin(after, node.parent, id))) reject({ id });
          if (!isFolder(after, id) && after.nodes.group(byParent, id).length > 0) reject({ id }); // Leaves nodes behind.
        }
      },
    },
  },
});
```

- **Moving a folder writes that folder alone**, however much is in it.
- **Deleting is an action** so that the server also deletes what others put in the folder since. With a plain edit, those files would have no folder.
- **The check repeats the rule** because [undo](#undo) and modified pages send plain edits, which skip the actions. It looks only at the nodes that changed, so it stays fast in a large tree.

If people order the files by hand, give each node a `rank` too, and move it as on the board.

## Undo

An undo is a plain edit: it writes back what was there before. By then the folder may be gone, or a name may be taken. Choose what happens:

- **Refuse it in a check** when nothing sensible can be done, such as a file whose folder was deleted. The page learns why from [`transform`](server-wire.md#say-why). That undo is lost: pressing Undo again takes the step before it.
- **Repair it in [`resolve`](server-wire.md#accept-transform-or-reject)** when something can. Say Ann deletes `docs`, Bob makes another `docs`, and Ann presses Undo. Refused for its name, Ann's folder could never come back. The [folder tree example](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#folder-tree) brings it back as `docs (2)`.

## Know the limits

- **A page can hold a cycle for a moment**, between its own unsent move and another writer's. Those folders are missing from the tree on that page until the server answers. Draw the tree from the root down, and stop on a node seen before when you walk up from one, as `isWithin()` does.
- **Ranks can grow** when many cards go to the same spot one after another. See [Let people order a group](collections.md#let-people-order-a-group).

Both are complete in the examples, with pages, tests and messages for refused edits: the [Kanban board](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#kanban-board) and the [folder tree](https://github.com/EastSun5566/articollab/blob/main/examples/README.md#folder-tree).

[Previous: Actions](actions.md) · [Next: Recovery](recovery.md)
