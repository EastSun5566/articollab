# Server policy and wire data

Decide which edits your app accepts and what to send over a custom transport. Decode incoming messages and deliver commits in server order.

## Submit a batch

Use the `server`, buffered `batch`, `doc` and `peer` from the [Quick start](quick-start.md). Replace its submission step with:

```ts
const receipt = server.receive(batch);
console.log(receipt.replayed); // false for this new batch
for (const client of [doc, peer]) client.receive(receipt.commit);
console.log(doc.checkpoint().pendingBatches.length); // 0
```

The receipt contains the commit and local routing metadata. Send the **commit**, not the receipt, to clients. The source must receive it too: server acceptance alone does not remove pending work.

Fresh writers need an ID from `server.openClient()`. Persist that session before handing out the ID if you need crash recovery. Opening a session is not authentication.

If you call [`server.clean()`](reference.md#cleaning), check first that `commitsSince()` is not `null` for the last commit the writer had received. Otherwise the writer has to [rebase](recovery.md#coming-back-after-a-long-time-offline) before it sends the batch. The sync adapter does this.

To let the server work out an edit itself, such as the next free ticket number, use an [action](actions.md).

## Accept, transform or reject

Import `createServer` from `"@articollab/core"` and use the `Score` schema from the quick start. Create this server instead of the accept-only server:

```ts
const server = createServer(Score, {
  resolve({ batch, snapshot }) {
    if (snapshot.data.points >= 10) return [];
    return batch.operations.map((operation) => ({
      ...operation, value: Math.min(operation.value, 10),
    }));
  },
});
```

A pending `set(12)` displays 12 locally, then becomes 10 after receiving its transformed commit. Once the authoritative score is 10, this policy rejects later batches.

Listen for `transform` on the writer's client to see which operations the server dropped or added.

```ts
const stop = doc.on("transform", ({ commit, added }) => {
  if (commit.operations.length === 0) console.warn("Not saved: the server rejected this change.");
  for (const operation of added) console.warn(`Saved as ${operation.value} instead.`);
});
```

Use `doc.track()` to follow one edit. It groups edits like `transact()` and returns the batch and a `settled` promise for its server outcome.

```ts
const { settled } = doc.track(() => { doc.state.points.value = 12; });
const outcome = await settled;
console.log(outcome?.status, outcome?.added); // transformed [ { type: 'value/set', path: 'points', value: 10 } ]
```

The promise resolves once the acknowledgement is received, with `status` `"accepted"`, `"transformed"` or `"rejected"`, and never rejects. `doc.settled(batch)` returns the same promise for any pending batch, such as one restored from a checkpoint. See the [exact contract](reference.md#mutations-transactions-and-events).

For the `set(12)` above it logs `Saved as 10 instead.` A JSON-equal acknowledgement does not emit a `transform` event. A decoded object can still change reference and cause a server `change` event. See the [reference](reference.md#mutations-transactions-and-events) for exact matching and ordering.

The resolver receives the pre-batch snapshot, and the same state as [`state`](#read-the-document-in-a-resolver), and returns operations synchronously. With [payload schemas](collections.md#validate-payloads), it only ever sees valid payloads, and its own output is validated too. Return `batch.operations` to accept unchanged, a valid operation set to transform, or `[]` to acknowledge without an authoritative effect. It need not return one operation per input.

The server also rejects a batch on its own, after the resolver, when a Map [`update()`](collections.md#change-some-fields) in it no longer applies to the value it has: the key is gone, an [`expect`](collections.md#write-only-if-unchanged) field no longer holds, or the merged value fails the payload schema. It commits no operations, as if the resolver had returned `[]`, so the writer stays connected and sees `"rejected"`.

For explicit cancellation, trusted application code can call `server.reject(originalBatch)`. It skips the resolver and incoming operation application. A previously accepted batch cannot become rejected: an identical latest retry returns its original result through either entrypoint.

Resolver throws or invalid output leave server state and sequences unchanged. Side effects cannot be rolled back; keep decisions pure. If a Text transform reuses incoming IDs, preserve the code-point length. Different-length insertions need globally unique application-supplied ID ranges.

### Check the result

A resolver sees the operations and the document before them. A rule about the result, such as "at most two cards in Doing", is easier to write as a check: it sees the document the batch would leave, whichever operations led there.

```ts
import { createServer, defineDocument, list, map, type DocumentState } from "@articollab/core";

const Board = defineDocument({ order: list<string>(), cards: map<{ title: string; column: string }>() });
const doing = (state: DocumentState<typeof Board.definition>) =>
  state.order.toArray().filter((id) => state.cards.get(id)?.column === "doing").length;

const server = createServer(Board, {
  checks: {
    doingLimit: {
      paths: ["order", "cards"],
      test({ before, after, reject }) {
        if (doing(after) > Math.max(2, doing(before))) reject({ limit: 2 });
      },
    },
  },
});
```

`reject()` refuses the whole batch, so nothing is half applied, and the writer sees `"rejected"` with [the reason](#say-why). A batch that moves one card out of Doing and another in is accepted, in either order.

- **List every collection the rule reads in `paths`.** The check runs only for batches that touch one of them. Leave out a collection and its edits can break the rule; list one the rule does not read, such as a large Text, and every typed character runs it.
- **Compare with `before`.** The document may already break the rule, for example after you lowered the limit. With `doing(after) > 2`, four cards in Doing would refuse even an edit that moves one of them out.
- **Look only at what changed.** A rule that goes through a whole Map gets slower as the document grows, and every writer waits for it. [Read a group](collections.md#group-and-order-the-keys) instead, or use [`changedKeys()`](#check-only-what-changed).
- **Call `reject()`; do not return a boolean.** A check that returns anything throws.
- **Keep merging in `resolve`.** Checks run on what it returns, and cannot change a batch, only refuse it.

A writer's later batches do not go with a refused one:

- A Map `update()` of a key the refused batch would have added is rejected too. A `set()` of that key is accepted, and can leave a card that is on no list. If that matters, check it: every key in `cards` must be in `order`.
- An edit of a List or Text element the refused batch inserted cannot apply. The writer's client reports a `replayConflict`, and the sync client is `"blocked"` until the app calls [`rejectConflicting()`](sync.md#status-and-failures), which cancels that edit and sends the others.

`server.write()` skips checks, like the resolver; [`server.act()`](actions.md#run-one-on-the-server) runs them. For a rule about people, see [who the user is](#check-who-the-user-is). See the [exact contract](reference.md#checks).

### Check only what changed

`changedKeys(path)` gives the keys of a Map or `counterMap()` that the batch added, removed or changed. In this wiki every page names its parent, and the rule is that each page can be reached from the root. Only a changed page can break that:

```ts
import { createServer, defineDocument, defineIndex, map, type DocumentState } from "@articollab/core";

type Page = { title: string; parent: string };
const Wiki = defineDocument({ pages: map<Page>() });
const byParent = defineIndex<Page>({ by: (page) => page.parent });

function reachesRoot(state: DocumentState<typeof Wiki.definition>, id: string): boolean {
  const seen = new Set<string>();
  for (let at = id; at !== "root"; at = state.pages.get(at)!.parent) {
    if (seen.has(at) || !state.pages.has(at)) return false; // A cycle, or a page that is gone.
    seen.add(at);
  }
  return true;
}

const server = createServer(Wiki, {
  checks: {
    tree: {
      paths: ["pages"],
      test({ after, changedKeys, reject }) {
        for (const id of changedKeys("pages")) {
          const broken = after.pages.has(id)
            ? !reachesRoot(after, id) // Added or moved.
            : after.pages.group(byParent, id).length > 0; // Deleted, but it still has pages below it.
          if (broken) reject({ id });
        }
      },
    },
  },
});
```

This works because the document was valid before the batch. `server.write()` skips checks, so keep the rule there yourself. If you add the rule to a document that already breaks it, repair the document first: otherwise any edit of a broken page is refused, even of its title, until one also gives it a valid parent.

### Say why

A refused check reaches the writer as a `reason`: the check's name as `code`, and what it passed to `reject()` as `detail`. With the board above, on a writer's client:

```ts
doc.on("transform", ({ batch, reason }) => {
  if (reason?.code === "doingLimit") {
    console.warn("Doing is full.", reason.detail); // Doing is full. { limit: 2 }
    localStorage.setItem("refused", JSON.stringify(batch.operations));
  }
});
```

The refused edit is gone from the document, so keep `batch` if the user may want it back. The reason is part of the commit: a writer that was offline or reloaded before the answer arrived still gets both.

A resolver that changes or refuses a batch can give a reason with `explain(code, detail?)`:

```ts
const server = createServer(Score, {
  resolve({ batch, explain }) {
    if (batch.operations.some((operation) => operation.value > 10)) explain("maximum", { points: 10 });
    return batch.operations.map((operation) => ({ ...operation, value: Math.min(operation.value, 10) }));
  },
});
```

- Send a code and data, and let the page choose the words, for example in the user's language.
- **Every writer can read a reason**, not only the one whose batch it explains. Leave out anything private.
- Not every refusal has one: a Map `update()` that no longer applies, for example, is rejected without a reason.

See the [exact contract](reference.md#reasons).

### Read the document in a resolver

`state` is the document before the batch, read like a client's `doc.state`, so a policy can resolve cursors and ranges or read a List in order without decoding the snapshot. It shares the server's state instead of copying it, so reading it costs the same whatever the document's size. Editing it throws.

```ts
const server = createServer(Notes, {
  resolve({ batch, state }) {
    // Refuse edits to a locked note, using a range stored in the document.
    const locked = state.locks.get("intro");
    const range = locked === undefined ? undefined : state.body.rangeIndex(locked);
    if (range !== undefined && range.count > 0 && batch.operations.some((operation) => operation.path === "body")) return [];
    return batch.operations;
  },
});
```

`snapshot` is still there for code that reads plain JSON. Both show the state before the batch, even when read after later batches.

### See what the writer had not seen

Every batch must carry `baseSeq`, the last server sequence its writer had applied when it made the batch (`0` if none). `concurrent` holds the commits other writers made after it: edits made at the same time, which the writer could not take into account. A policy uses it to treat edits the same whichever arrives first. [Concurrent edits](concurrency.md#conflict-aware-edits) builds three such policies, among them one that [keeps typing in a moved paragraph](concurrency.md#keep-typing-in-a-moved-paragraph).

```ts
const server = createServer(Board, {
  resolve({ batch, concurrent }) {
    // Of two concurrent changes to a card's title, keep the first to arrive.
    const changed = concurrent?.keys("titles");
    return batch.operations.filter((operation) => operation.path !== "titles" || !changed?.has(operation.key));
  },
});
```

- `concurrent.commits` are other writers' commits after `baseSeq`, oldest first, including the server's own writes. A writer's own earlier batches are not among them: they were on its copy.
- `keys(path)`, `inserted(path, id)` and `deleted(path, id)` say what those commits changed in a Map or CounterMap, a List or a Text.
- `textInsideDeletions(path, operations)` finds Text elements that, once `operations` apply, sit inside a deletion they were concurrent with, as the writer who deleted saw the text.
- `lostReplacements(path, operations)` finds the text a batch typed in place of text a concurrent commit had already deleted.
- `mergeMapSets(path, operations)` merges each `set()` of a Map value with the fields other writers changed in it since its writer saw it, as in [Merge Map values set at the same time](concurrency.md#merge-map-values-set-at-the-same-time).
- `concurrent` is `null` when the server no longer keeps commits that old (`maxHistory`, 1000 by default). Decide what such a batch gets: accept it as before, or reject it.
- `baseSeq` is what the writer says. Use `concurrent` to merge edits, not to grant permissions: a writer that claims to have seen more gets no more than a plain edit gets without the policy.

### Check who the user is

A rule such as "only the author may change a card" needs to know the person. `batch.clientId` does not say it: it is a writer session, and the same person on a phone has another one. Declare what a user is with the document, and the rules get the `user` who sent the batch:

```ts
import { createServer, defineDocument, map } from "@articollab/core";
import { z } from "zod";

const Board = defineDocument(
  { cards: map<{ title: string; by: string }>() },
  { user: z.object({ id: z.string(), admin: z.boolean() }) },
);

const server = createServer(Board, {
  checks: {
    authorOnly: {
      paths: ["cards"],
      test({ before, after, user, reject }) {
        if (user.admin) return;
        for (const id of new Set([...before.cards.keys(), ...after.cards.keys()])) {
          const was = before.cards.get(id), is = after.cards.get(id);
          if (was === is) continue; // Untouched.
          if ((was ?? is)?.by !== user.id || (is ?? was)?.by !== user.id) reject({ id });
        }
      },
    },
  },
});

// `user` is whom your code authenticated, never something the page sent.
server.receive(batch, { user: { id: "ann", admin: false } });
```

With the [sync adapter](sync.md#tell-the-rules-who-the-user-is), return `{ user }` from `authorize` instead. `resolve` and the `run` of an [action](actions.md#know-the-user) get the same `user`.

- **A batch without a valid user is not processed.** `receive()` throws `PayloadValidationError` and the server is unchanged. For guests, use a schema that accepts them, such as `z.object({ … }).nullable()`, and pass `null`.
- **The user is never sent or saved.** Clients, commits, checkpoints and logs do not hold it, so it can have fields that other writers must not see. To show who wrote something, store an ID in the document, as `by` does here.
- **It is who sends the batch.** Edits made offline are judged by the user who is signed in when they are sent.

See the [exact contract](reference.md#the-user).

### Record who made a change

`doc.clientId` is the writer ID a client was created with, the same `clientId` its batches carry. Store it to say which session made a change, and compare it with `batch.clientId` in the resolver. For the person, [declare a user](#check-who-the-user-is).

```ts
doc.state.proposals.set(crypto.randomUUID(), { by: doc.clientId, text: "Monday" });
```

## Look for gaps in the rules

A missing rule is hard to notice, because your own page never sends the edit that breaks it. `testRules()` looks for one. Random writers edit a real server, sometimes offline, and a test of yours says what must hold for everything it commits:

```ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { counterMap, defineDocument, map } from "@articollab/core";
import { testRules } from "@articollab/core/testing";

const Board = defineDocument({ cards: map<{ title: string }>(), votes: counterMap() });

it("keeps every vote with a card", () => {
  testRules(Board, {
    server: {
      checks: {
        cardGone: {
          paths: ["votes"],
          test({ after, changedKeys, reject }) {
            for (const id of changedKeys("votes")) if (after.votes.has(id) && !after.cards.has(id)) reject({ id });
          },
        },
      },
    },
    start(state) {
      state.cards.set("a", { title: "A" });
      state.votes.add("a", 1);
    },
    rules: {
      votesHaveCards({ after }) {
        for (const id of after.votes.keys()) assert.ok(after.cards.has(id), `${id} has votes and no card`);
      },
    },
  });
});
```

The check covers a vote for a card that is gone, but not deleting a card that has votes. The test fails, with the shortest steps it found:

```text
votesHaveCards does not hold after:
  writer 2: cards.delete("a")

AssertionError [ERR_ASSERTION]: a has votes and no card
```

- **Write a rule over the whole document**, in the plainest way. The check looks only at what changed, to be fast, and that is where the mistakes are. A rule gets [what a check gets](#check-the-result), so it can compare with `before`, or ask who the `user` is.
- **Pass the same `actions`, `checks` and `resolve` as your server.** The edits are plain ones, which a modified page can send, and actions.
- **Give an example of the arguments for each action to run**: `args: { voteCard: [{ id: "a" }] }`. Without any, the action does not run.
- **Put one of everything in `start`.** The edits use its keys and values, and others like them. Add more with `samples`, such as a link your rule must refuse.
- **If the document declares a user, list some**: `users: [{ id: "ann" }, { id: "bo" }]`. Each is a writer.
- **An action, a resolver or a check that throws** on the server is reported too, without a rule for it.

Finding nothing proves nothing. `testRules()` returns how often each action was committed and each reason was given, so a test can see that the edits got that far. It makes the same edits every time; for a longer search, raise `runs` or change `seed`. Each run starts from `start` again.

It does not test `server.write()`, `server.act()` or `authorize`. See the [exact contract](reference.md#testing-the-rules), and the tests of the [Kanban](https://github.com/EastSun5566/articollab/blob/main/examples/kanban/test/policy.test.ts) and [folder tree](https://github.com/EastSun5566/articollab/blob/main/examples/file-tree/test/tree.test.ts) examples.

## Write from the server

`server.write(edit)` makes a change on the server itself and skips the document's rules, such as filling a new document or repairing one. For a job, an agent or an approval, which should keep the rules, [run an action](actions.md#run-one-on-the-server) instead. `edit` gets the current document as `state`, makes its changes, and returns a value. The changes become one batch, which the server commits and sends to every writer like any other.

```ts
const { value, commit } = server.write((state) => {
  const proposal = state.proposals.get(key);
  if (proposal === undefined) return false;
  state.body.insert(0, proposal.text);
  state.proposals.delete(key);
  return true;
});
```

- The resolver and the checks do not see the batch: the server's own code is trusted. Check what you need in `edit`, which can read everything it needs from `state`.
- `edit` runs synchronously, so no other batch lands between what it reads and what it writes. It cannot be async, and it cannot call `write()`, `receive()` or `reject()`.
- If `edit` changes nothing, or throws, nothing is committed and `commit` is `undefined`.
- The commit has its own writer ID, recorded with it in a single log entry. It uses no `maxClients` slot.
- With the [sync adapter](sync.md), call it inside `host.use(id, (server) => …)`, which saves the change and sends it to connected writers.

## Check formatting

A [Text mark](collections.md#format-text) is an operation like any other, so a resolver can check it. For the `Note` schema from that page, this resolver keeps only links to `https:` addresses:

```ts
const server = createServer(Note, {
  resolve: ({ batch }) => batch.operations.filter((operation) =>
    operation.type !== "text/mark" || operation.key !== "link" || operation.value === null ||
    (typeof operation.value === "string" && operation.value.startsWith("https://"))),
});
```

The writer sees the dropped link disappear when its batch is acknowledged, and its `transform` event lists the mark under `dropped`. A mark names its range by two [cursors](collections.md#stable-positions-with-cursors), `start` and `end`; to change the range, keep the anchors and change only the `value`, or drop the mark.

### Check embeds

A [Text embed](collections.md#embed-objects-in-text) is inserted by a `text/embed` operation `{ path, before, id, key, value }` and given a new value by a `text/set` operation `{ path, id, key, value }`. Unlike a mark, an embed is an element: later operations in the batch, and in other writers' batches, can anchor next to it or format it. So a resolver should keep a `text/embed` and change its `value`, rather than drop it. This one empties images whose address is not `https:`:

```ts
const removed = { src: "", alt: "Image removed" };
const server = createServer(Note, {
  resolve: ({ batch }) => batch.operations.map((operation) =>
    (operation.type === "text/embed" || operation.type === "text/set") && operation.key === "image" &&
      !operation.value.src.startsWith("https://") ? { ...operation, value: removed } : operation),
});
```

The writer sees the empty image once its batch is acknowledged, with a `transform` event. Dropping a `text/set` is safe: the embed keeps its earlier value.

## Decode at the transport boundary

Import `decodeClientBatch` and `decodeServerCommit` from `"@articollab/core"`. With the `Score` server and client and a JSON message containing its original batch:

```ts
const batch = decodeClientBatch(Score, JSON.parse(batchMessage));
const { commit } = server.receive(batch);
const commitMessage = JSON.stringify(commit);
doc.receive(decodeServerCommit(Score, JSON.parse(commitMessage)));
```

The source receives the authoritative result through the same decoding boundary as peers. In a networked application, deliver earlier missing commits before this one.

`JSON.parse()` is your application's job. A decoder accepts parsed `unknown`, checks fields, schema paths, collection kinds, JSON payloads, sequences and IDs, then deeply copies/freezes the result. `WireDecodeError.path` identifies an invalid field with a JSON Pointer, such as `/operations/0/id/counter`.

Decoding does not validate the business shape of TypeScript `T`. An unknown anchor can be structurally valid and decode successfully, then fail authoritative application atomically. See the [wire/error contract](reference.md#wire-validation-and-error-boundaries).

## Incoming insertion namespaces

New `server.receive()` batches must use the canonical writer/collection insertion namespace before policy runs. This prevents allocation under another writer's namespace, not impersonation of their session.

For a Board schema from [Collections](collections.md), verify the authenticated writer binding before submission:

```ts
import { assertClientBatchNamespace, decodeClientBatch } from "@articollab/core";

// These values come from your transport and verified session binding.
const batch = decodeClientBatch(Board, JSON.parse(batchMessage));
assertClientBatchNamespace(batch, authenticatedWriterId);
const receipt = server.receive(batch);
```

Never derive `authenticatedWriterId` from the request body. Verify binding on retries too. A writer may still anchor insertions after another writer's elements or delete them; deletion authorization belongs to your application.

If you intentionally use custom incoming IDs, provide your own namespace policy and opt out:

```ts
const server = createServer(Board, { allowCustomClientNamespaces: true });
```

This option defaults to `false`, does not disable other validation, and must be supplied again on restore. Resolver-generated authoritative IDs are outside the incoming check.

To cancel a namespace-invalid original, verify its writer binding, then call `server.reject(batch)` without the standalone namespace helper. Rejection skips the server namespace check. Both entrypoints return the last identical result before checking new submissions, including a saved rejection or custom-ID acceptance.

A guard failure or runtime throw is not an acknowledgement. See the [exact namespace contract](reference.md#incoming-insertion-namespaces).

## Close idle writer sessions

Each `server.openClient()` holds a session, and a writer that disappears without being closed keeps holding it, which can exhaust `maxClients`. `server.listClients()` shows which sessions have written recently, measured in server sequence:

```ts
import { createServer, defineDocument, value } from "@articollab/core";

const Score = defineDocument({ points: value(0) });
const server = createServer(Score, { maxClients: 100 });
const active = server.openClient();
const idle = server.openClient();
let baseSeq = 0;
for (let seq = 1; seq <= 3; seq++) {
  const { commit } = server.receive({
    clientId: active, seq, baseSeq, operations: [{ type: "value/set", path: "points", value: seq }],
  });
  baseSeq = commit.serverSeq;
}

const current = server.snapshot().serverSeq;
for (const { clientId, lastServerSeq } of server.listClients()) {
  // Never wrote, or nothing in the last 1000 commits. Pick a policy that fits your app.
  if (lastServerSeq === null || current - lastServerSeq > 1000) server.closeClient(clientId);
}
console.log(server.listClients().map((session) => session.clientId)); // [ 'client-1' ]
console.log(idle); // client-2, now closed
```

A session that has not written is not necessarily abandoned: a writer may still be offline with pending work. For time-based policies, record when your transport last heard from each client and combine it with this list. Close a session only after its writer has closed, as described in the [session rules](reference.md#server-policy-rejection-and-retries).

## Deliver in order

Every client needs every authoritative commit, exactly once and in global sequence order. If its watermark is 10 and its own commit is 12, first deliver commit 11. Do not skip it because POST succeeded or because commit 12 belongs to that client.

For each new result:

1. Persist the server checkpoint if your application promises recovery.
2. Deliver the commit to every relevant client, including the source.
3. Finish that delivery before processing a listener's new submission.

Use an application-owned queue when listeners can submit during delivery. The quick start has no such listeners; it is not a production broadcast loop.

For a retained retry, do not broadcast again to peers. [Catch up the source](recovery.md#catch-up-before-resubmitting) from its watermark; skip results it has already consumed. `receipt.replayed` does not create a new commit or catch up other clients.

The core supplies neither a registry nor transport. See the [server contract](reference.md#server-policy-rejection-and-retries) for sequence and retry rules.

[Previous: Transactions](transactions.md) · [Next: Actions](actions.md)
