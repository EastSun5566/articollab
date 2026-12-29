# Actions

An action is an edit with a name, such as "add a ticket". The page runs its code at once. The server runs the same code again on the document as it is by then, and commits what that run did.

## Plain edit or action

A plain edit sends what it did: insert this element, set this key. That is right for typing, dragging and changing a field, where the result does not depend on what others do.

Use an action when the edit reads the document to decide what to write. Say Ann and Bob each add a ticket and both pages show the next number as 1. Bob's edit arrives first.

| | Bob and Ann send | The server has |
| --- | --- | --- |
| Plain edits | Two tickets with different IDs, each numbered `#1` | Both tickets show `#1` |
| Actions | Two tickets with different IDs, each asking for the first free number | Bob's ticket shows `#1` and Ann's shows `#2` |

Give each ticket a stable ID on the page. Use that ID for every later edit. The number people see can change when the server runs the action.

## Define and run one

Put the actions in a module that the page and the server both import. This example runs both in one file:

```ts
import { createClient, createServer, defineActions, defineDocument, list, map } from "@articollab/core";
import { z } from "zod";

const Board = defineDocument({ order: list<string>(), tickets: map<{ number: number; title: string }>() });
const ticket = z.object({ id: z.string().min(1), title: z.string().min(1) });

const actions = defineActions(Board, {
  addTicket: {
    args: ticket,
    run(state, { id, title }, { refuse }) {
      if (state.tickets.has(id)) refuse("ticketExists", { id });
      const taken = new Set([...state.tickets.values()].map((item) => item.number));
      let number = 1;
      while (taken.has(number)) number++;
      state.tickets.set(id, { number, title });
      state.order.push(id);
    },
  },
  rename: {
    args: ticket,
    run(state, { id, title }, { refuse }) {
      if (!state.tickets.update(id, { title })) refuse("ticketGone", { id });
    },
  },
});

// The server gets all of them.
const server = createServer(Board, {
  actions,
  onActionError: (error, batch) => { console.error(batch.action?.name, error); },
});

const connect = () => createClient(Board, {
  clientId: server.openClient(),
  onBatch() {}, // This example sends the batches below.
});
const ann = connect(), bob = connect();

// Neither has seen the other's ticket.
const bobId = crypto.randomUUID(), annId = crypto.randomUUID();
const first = bob.act(actions.addTicket, { id: bobId, title: "Bob's" });
const second = ann.act(actions.addTicket, { id: annId, title: "Ann's" });
console.log(ann.state.tickets.get(annId)?.number); // 1
const edit = ann.act(actions.rename, { id: annId, title: "Ann edited" });

for (const { batch } of [first, second, edit]) {
  const { commit } = server.receive(batch!);
  for (const doc of [ann, bob]) doc.receive(commit);
}
console.log(ann.state.tickets.get(bobId)); // { number: 1, title: "Bob's" }
console.log(ann.state.tickets.get(annId)); // { number: 2, title: 'Ann edited' }
console.log((await second.settled)?.status); // transformed
```

The example uses [Zod](https://zod.dev) for the arguments. Any [Standard Schema](https://standardschema.dev) works, as for [payloads](collections.md#validate-payloads). With the [sync adapter](sync.md), pass `actions` to `openServer()` and call `sync.doc.act()`; everything else is done for you.

Ann renames her ticket before the server answers. The rename sends `annId` and updates only the title, so it keeps the number the server assigned. If the app used display numbers as Map keys, Ann's rename of `"#1"` would have changed Bob's ticket.

Your app chooses Map keys. In a List or Text, the server reuses the page's element IDs when both runs insert the same content.

## Write `run`

`run` executes twice, on two machines, at two times. So:

- **Read what you need from `state`.** Do not capture a value from the page, such as the length of a list on screen.
- **Pass random values and the time as arguments.** `crypto.randomUUID()` inside `run` gives the server another ID than the page showed. Call it before `act()` and pass the ID.
- **Expect a different document.** The ticket the user clicked can be gone. Check, and refuse.
- **Keep it synchronous, and return nothing.** It is one [transaction](transactions.md): all of it is committed, or none.

`act()` cannot run inside `transact()`. To do more in one step, write one action that does it all.

## Refuse

`refuse(code, detail?)` stops the action and undoes what it did so far. `settled` tells the page:

```ts
const { settled } = ann.act(actions.rename, { id: "missing", title: "New" });
const outcome = await settled;
if (outcome?.reason?.code === "ticketGone") console.log(outcome.reason.detail); // { id: 'missing' }
```

- When the page's own run refuses, nothing is sent and `settled` resolves at once. There is no `transform` event.
- When only the server's run refuses, the page has already shown the edit, and it disappears. The `transform` event reports it too, with the [reason](server-wire.md#say-why), also after a reload.
- **Every writer can read a reason from the server.** Leave out anything private.

| `settled` resolves to | When |
| --- | --- |
| `"accepted"` | The server committed the operations the page sent. |
| `"transformed"` | The server committed different operations, which the page now shows. |
| `"rejected"` with a reason | A call to `refuse()`, a [check](server-wire.md#check-the-result), a resolver that [refused an old action](#offline-and-deploys), or `action_failed` if `run` threw on the server. |
| `"rejected"` without a reason | The server committed no operations and gave no reason, for example after cancellation. |
| `"unknown"` | The server processed the batch but its commit is missing after a [history gap](recovery.md#coming-back-after-a-long-time-offline). |
| `undefined` | The page's run changed nothing, so nothing was sent. |

An error thrown on the page comes out of `act()`, and nothing is sent. On the server it goes to `onActionError` and the writer goes on with its next edit. Always pass `onActionError`: nothing else tells you about the bug.

## Where a rule goes

| Place | Use it for |
| --- | --- |
| `refuse()` in an action | Telling the writer early and kindly why this action cannot be done. |
| [`checks`](server-wire.md#check-the-result) | A rule that must hold. A modified page can send any plain edit instead of your action, and checks see both. |
| [`resolve`](server-wire.md#accept-transform-or-reject) | Merging and filtering plain edits. It does not see an action the server ran. |

Checks run on what the server's run leaves, so an action can break a rule and be refused by the check. Give both the same code if the page shows the same message.

To find a rule that is only in an action, [test the rules with random edits](server-wire.md#look-for-gaps-in-the-rules).

### Know the user

An ID in the arguments is only a claim. Declare what a user is with the document, and `run` gets the `user` next to `refuse`:

```ts
const Board = defineDocument(
  { cards: map<{ title: string; by: string }>() },
  { user: z.object({ id: z.string() }) },
);

const actions = defineActions(Board, {
  addCard: {
    args: z.object({ id: z.string(), title: z.string() }),
    run(state, { id, title }, { user }) {
      state.cards.set(id, { title, by: user.id });
    },
  },
  removeCard: {
    args: z.object({ id: z.string() }),
    run(state, { id }, { user, refuse }) {
      const card = state.cards.get(id);
      if (card !== undefined && card.by !== user.id) refuse("notYours");
      state.cards.delete(id);
    },
  },
});
```

- **On the server**, it is whom you authenticated: what [`authorize` returns](sync.md#tell-the-rules-who-the-user-is), or `server.receive(batch, { user })`.
- **On the page**, it is what you pass to `connectSync(Board, { transport, user })` or `createClient()`, so that the page can refuse at once and show the right name. A page that lies about it changes nothing: the server runs the action again with its own user.
- **Add a check for a rule that must hold.** A modified page can still delete the card with a plain edit; a [check with the user](server-wire.md#check-who-the-user-is) refuses that too.

## Run one on the server

A scheduled job, an AI agent or an approval changes the document without a page. `server.act()` runs an action for them:

```ts
const { commit, reason } = server.act(actions.addCard, { id: "report-2026-12", title: "Write the report" },
  { user: { id: "nightly-job" } });
if (reason !== undefined) console.warn("Not added:", reason.code);
```

It runs the action on the current document, then the [checks](server-wire.md#check-the-result), and commits what is left. If either refuses, nothing is committed and `reason` says why. If there was nothing to change, both are `undefined`. A mistake in the arguments and an error in the action are thrown, and nothing is committed.

- **With the sync adapter**, call it inside [`host.use()`](sync.md#serve-many-documents), which saves the commit and sends it to every page.
- **Say who acts.** If the document [declares a user](#know-the-user), pass one: an identity of its own for a job, or for an agent, the person it works for.
- **An agent decides on what it read a while ago.** Check in `run`, as for a page: if the card is gone by now, refuse, and give the agent the reason so it can decide again. Its arguments are checked too, so catch `PayloadValidationError`.
- **A job can run twice**, for example when it is retried after a crash. Give what it adds a fixed ID, as above, and refuse an ID that exists.

An action that is not in the server's `actions` can only be run this way. If a page names it, the page's edits count as plain edits. That suits an approval. It can use another action's `run`, to keep each rule in one place. With the [board](boards-and-trees.md#a-board) of the next guide:

```ts
// On the server only: not passed to createServer() or openServer().
const serverActions = defineActions(Board, {
  approveMove: {
    args: z.object({ id: z.string(), from: z.string(), to: z.string() }),
    run(state, { id, from, to }, context) {
      if (state.cards.get(id)?.column !== from) context.refuse("cardMoved");
      actions.moveCard.run(state, { id, column: to, before: null }, context);
    },
  },
});
```

To skip the rules on purpose, for example to repair a document, use [`server.write()`](server-wire.md#write-from-the-server).

## Undo

With an [undo manager](transactions.md#undo-and-redo), an action is one step. Undoing Ann's rename restores her original title. Undoing the add then removes her ticket, even though its number changed. If you undo offline, the manager corrects the result once the server answers.

If you redo an action before the server answers, the page runs it again on the current document with the arguments copied by `act()`. Reusing a form for another ticket cannot change the title sent by redo. Once the action and undo have settled, redo restores the committed result. See the [exact rules](reference.md#undoing-an-action).

## Offline and deploys

A page keeps unsent actions with the rest of its pending work and sends them when it reconnects, perhaps weeks later. An action that builds on an earlier one goes on when the server refuses that one: it runs on the document as it is. Until its answer arrives, an action whose edits no longer fit is hidden on the page.

Decide how to handle actions from old pages when you deploy.

- **Add one.** Enable it once every server knows how to run it. Check that clients and servers use the [same sync protocol](upgrading.md#sync-protocol-4-after-025).
- **Change the arguments.** If the new action should still run for old pages, accept their arguments too, for example with an optional field.
- **Remove or rename one.** When the name is unknown or the argument schema refuses the arguments, the server treats the page's operations as a plain edit. They can still be accepted.

To refuse those edits, put this at the start of your server's `resolve({ batch, explain })`. Actions the server runs skip `resolve`, so any action that reaches it was unrecognized.

```ts
if (batch.action !== undefined) {
  explain("unsupportedAction");
  return [];
}
```

Keep the rest of your plain edit policy. Enforce rules that apply to both paths with [checks](server-wire.md#check-the-result).

See the [exact contract](reference.md#actions). The [Review starter](https://github.com/EastSun5566/articollab/tree/main/templates/review-react) uses actions for its board.

[Previous: Server policy and wire](server-wire.md) · [Next: Boards and file trees](boards-and-trees.md)
