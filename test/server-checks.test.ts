// Named rules on the final state: `createServer(schema, { checks })` refuses a whole batch by what it
// leaves, whichever operations led there.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counterMap, createClient, createServer, defineActions, defineDocument, defineIndex, list, map, text,
  type ClientBatch, type ClientDocument, type CreateServerOptions, type DocumentOperation, type DocumentState,
  type PayloadSchema, type ServerCheck, type ServerDocument, type ServerLogEntry,
} from "@articollab/core";
import { openServer, type ServerStore } from "@articollab/sync";

type Card = { title: string; column: string };
const Board = defineDocument({ order: list<string>(), cards: map<Card>(), body: text() });
type Shape = typeof Board.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

const LIMIT = 2;
const doing = (state: DocumentState<Shape>) => state.order.toArray().filter((id) => state.cards.get(id)?.column === "doing");
const doingLimit: ServerCheck<Shape> = {
  paths: ["order", "cards"],
  test({ before, after, reject }) {
    if (doing(after).length > Math.max(LIMIT, doing(before).length)) reject();
  },
};
const checks = { doingLimit };

function writer(server: ServerDocument<Shape>) {
  const outbox: Batch[] = [];
  const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
  /** Makes one batch, delivers it and its acknowledgement, and returns its outcome. */
  const send = async (edit: (state: ClientDocument<Shape>["state"]) => void) => {
    const { settled } = doc.track(() => { edit(doc.state); });
    doc.receive(server.receive(outbox.shift()!).commit);
    return (await settled)!.status;
  };
  return { doc, outbox, send };
}

/** A board with the given cards, in this order. */
function board(columns: Readonly<Record<string, string>>, options: CreateServerOptions<Shape> = { checks }) {
  const server = createServer(Board, options);
  server.write((state) => {
    for (const [id, column] of Object.entries(columns)) { state.order.push(id); state.cards.set(id, { title: id, column }); }
  });
  return { server, ...writer(server) };
}

describe("checks", () => {
  it("refuses a batch by the state it leaves, whichever operation led there", async () => {
    const ways: Readonly<Record<string, (state: DocumentState<Shape>) => void>> = {
      "map/update": (state) => { state.cards.update("c", { column: "doing" }); },
      "map/set": (state) => { state.cards.set("c", { title: "c", column: "doing" }); },
      "list/set, a card that was off the board": (state) => { state.order.set(2, "off"); },
      "list/insert, a card already in Doing": (state) => { state.order.push("a"); },
    };
    for (const [name, edit] of Object.entries(ways)) {
      const { server, doc, send } = board({ a: "doing", b: "doing", c: "todo" });
      server.write((state) => { state.cards.set("off", { title: "off", column: "doing" }); });
      doc.receive(server.commitsSince(1)![0]!);
      const before = server.snapshot().data;
      assert.equal(await send(edit), "rejected", name);
      assert.deepEqual(server.snapshot().data, before, name);
      assert.deepEqual(doc.checkpoint().snapshot.data, before, name);
    }
  });

  it("accepts a batch whose steps break the rule but whose result does not, and keeps all of it", async () => {
    const { doc, send } = board({ a: "doing", b: "doing", c: "todo" });
    assert.equal(await send((state) => { state.cards.update("c", { column: "doing" }); state.order.delete(0); }), "accepted");
    assert.deepEqual(doing(doc.state), ["b", "c"]);
  });

  it("refuses the whole batch, with its edits of other collections", async () => {
    const { doc, send } = board({ a: "doing", b: "doing", c: "todo" });
    assert.equal(await send((state) => { state.body.insert(0, "Note"); state.cards.update("c", { column: "doing" }); }), "rejected");
    assert.equal(doc.state.body.toString(), "");
    assert.equal(await send((state) => { state.body.insert(0, "Next"); }), "accepted");
    assert.equal(doc.state.body.toString(), "Next");
  });

  it("lets a check compare with the state before, so a document over the limit can still improve", async () => {
    const { doc, send } = board({ a: "doing", b: "doing", c: "doing", d: "doing", e: "todo" });
    assert.equal(await send((state) => { state.cards.update("a", { column: "todo" }); }), "accepted");
    assert.equal(await send((state) => { state.cards.update("e", { column: "doing" }); }), "rejected");
    assert.equal(doing(doc.state).length, 3);
  });

  it("runs only for batches whose committed operations touch its paths, in order, until one refuses", async () => {
    const ran: string[] = [];
    const record = (name: string, paths: ServerCheck<Shape>["paths"], refuse = false): ServerCheck<Shape> =>
      ({ paths, test({ reject }) { ran.push(name); if (refuse) reject(); } });
    const { send } = board({ a: "todo" }, {
      resolve: ({ batch }) => batch.operations.filter((operation) => operation.path !== "order"),
      checks: { cards: record("cards", ["cards"]), order: record("order", ["order"]), body: record("body", ["body", "cards"], true), last: record("last", ["body"]) },
    });
    await send((state) => { state.cards.update("a", { title: "A" }); });
    assert.deepEqual(ran.splice(0), ["cards", "body"]);
    await send((state) => { state.body.insert(0, "x"); });
    assert.deepEqual(ran.splice(0), ["body"]);
    assert.equal(await send((state) => { state.order.push("b"); }), "rejected"); // By the resolver: nothing left to check.
    assert.deepEqual(ran, []);
  });

  it("sees the resolver's result, the batch and read-only states", async () => {
    let seen: unknown;
    const { server, doc, send } = board({ a: "todo" }, {
      resolve: ({ batch }) => batch.operations.map((operation) =>
        operation.type === "map/set" ? { ...operation, value: { ...operation.value, title: "resolved" } } : operation),
      checks: { look: { paths: ["cards"], test({ batch, before, after }) {
        seen = { by: batch.clientId, before: before.cards.get("a")?.title, after: after.cards.get("a")?.title };
        assert.throws(() => { after.cards.delete("a"); }, TypeError);
        assert.throws(() => { before.order.push("z"); }, TypeError);
        assert.throws(() => server.write(() => {}), /reentrantly/);
      } } },
    });
    assert.equal(await send((state) => { state.cards.set("a", { title: "sent", column: "todo" }); }), "transformed");
    assert.deepEqual(seen, { by: doc.clientId, before: "a", after: "resolved" });
  });

  it("does not run for server writes, reject(), or a retry, which returns the first result", () => {
    let runs = 0;
    const { server, doc, outbox } = board({ a: "doing", b: "doing", c: "todo" }, { checks: {
      doingLimit: { ...doingLimit, test(context) { runs++; return doingLimit.test(context); } },
    } });
    server.write((state) => { state.cards.update("c", { column: "doing" }); });
    assert.equal(runs, 0);
    doc.receive(server.commitsSince(1)![0]!);
    doc.state.cards.set("d", { title: "d", column: "doing" });
    doc.state.order.push("d");
    const [first, second] = outbox;
    server.reject(first!);
    assert.equal(runs, 0);
    const { commit } = server.receive(second!);
    assert.deepEqual(server.receive(second!), { commit, replayed: true });
    assert.equal(runs, 1);
  });

  it("restores a refusal from a checkpoint or a log without running the checks again", async () => {
    const entries: ServerLogEntry<Shape>[] = [];
    const server = createServer(Board, { checks });
    server.on("entry", (entry) => { entries.push(entry); });
    server.write((state) => { for (const id of ["a", "b", "c"]) { state.order.push(id); state.cards.set(id, { title: id, column: id === "c" ? "todo" : "doing" }); } });
    const { send } = writer(server);
    assert.equal(await send((state) => { state.cards.update("c", { column: "doing" }); }), "rejected");
    const never: ServerCheck<Shape> = { paths: ["cards", "order"], test: () => { throw new Error("must not run"); } };
    const replayed = createServer(Board, { log: entries, checks: { never } });
    assert.deepEqual(replayed.checkpoint(), server.checkpoint());
    assert.deepEqual(createServer(Board, { checkpoint: server.checkpoint(), checks: { never } }).checkpoint(), server.checkpoint());
  });

  it("changes nothing when a check fails unexpectedly, so the writer can retry once it is fixed", () => {
    let broken = true;
    const { server, doc, outbox } = board({ a: "todo" }, { checks: { flaky: { paths: ["cards"], test() { if (broken) throw new Error("bug"); } } } });
    doc.state.cards.update("a", { title: "A" });
    const before = server.checkpoint();
    assert.throws(() => server.receive(outbox[0]!), /bug/);
    assert.deepEqual(server.checkpoint(), before);
    broken = false;
    assert.equal(server.receive(outbox[0]!).commit.operations.length, 1);
  });

  it("refuses even if the check catches what reject() throws, but not once it has returned", () => {
    let late: (() => never) | undefined;
    const { server, doc, outbox } = board({ a: "todo" }, { checks: { swallowed: { paths: ["cards"], test({ after, reject }) {
      late = reject;
      if (after.cards.get("a")?.title === "bad") try { reject(); } catch { /* A check's own catch does not undo the refusal. */ }
    } } } });
    doc.state.cards.update("a", { title: "bad" });
    doc.state.cards.update("a", { title: "good" });
    assert.equal(server.receive(outbox[0]!).commit.operations.length, 0);
    assert.equal(server.receive(outbox[1]!).commit.operations.length, 1);
    assert.throws(() => late!(), /after the check returned/);
  });

  it("throws for a check that returns something: a boolean or a promise would never refuse", () => {
    for (const result of [false, true, Promise.resolve(), Promise.reject(new Error("late"))]) {
      const { server, doc, outbox } = board({ a: "todo" }, {
        // @ts-expect-error -- A check returns nothing.
        checks: { wrong: { paths: ["cards"], test: () => result } },
      });
      doc.state.cards.update("a", { title: "A" });
      const before = server.checkpoint();
      assert.throws(() => server.receive(outbox[0]!), { name: "TypeError", message: /wrong/ });
      assert.deepEqual(server.checkpoint(), before);
    }
  });

  it("throws for an async check even if it calls reject() before it waits", () => {
    const { server, doc, outbox } = board({ a: "todo" }, {
      // @ts-expect-error -- A check is synchronous.
      checks: { wrong: { paths: ["cards"], test: async ({ reject }) => { reject(); } } },
    });
    doc.state.cards.update("a", { title: "A" });
    assert.throws(() => server.receive(outbox[0]!), { name: "TypeError", message: /synchronous/ });
  });

  it("validates the checks when the server is created", () => {
    const test = () => undefined;
    const invalid: readonly [unknown, RegExp][] = [
      [null, /checks must be an object/], [[doingLimit], /checks must be an object/], [{ a: null }, /Check a/], [{ a: { paths: ["cards"] } }, /Check a/],
      [{ a: { test } }, /Check a/], [{ a: { paths: [], test } }, /Check a/], [{ a: { paths: "cards", test } }, /Check a/],
      [{ a: { paths: ["missing"], test } }, /Unknown document path: missing/],
    ];
    for (const [value, message] of invalid) {
      // @ts-expect-error -- Each is invalid on purpose.
      assert.throws(() => createServer(Board, { checks: value }), message);
    }
  });

  it("blocks the writer when a later batch edits what a refused one inserted, until it is cancelled", () => {
    const { server, doc, outbox } = board({ a: "doing", b: "doing" });
    doc.transact(() => { doc.state.order.push("c"); doc.state.cards.set("c", { title: "c", column: "doing" }); });
    doc.state.order.move(2, 0);
    const refused = server.receive(outbox[0]!);
    assert.throws(() => server.receive(outbox[1]!), /Unknown list/);
    doc.receive(refused.commit);
    assert.equal(doc.replayConflict?.batch.seq, 2);
    doc.receive(server.reject(outbox[1]!).commit);
    assert.equal(doc.replayConflict, null);
    assert.deepEqual(doc.state.order.toArray(), ["a", "b"]);
  });

  it("reaches a server opened from a store", async () => {
    const entries: unknown[] = [];
    let checkpoint: unknown;
    const store: ServerStore = {
      load: () => Promise.resolve(checkpoint === undefined ? undefined : { checkpoint, entries }),
      append: (added) => { entries.push(...added); return Promise.resolve(); },
      compact: (next) => { checkpoint = next; entries.length = 0; return Promise.resolve(); },
      close: () => Promise.resolve(),
    };
    const { server } = await openServer(Board, store, { checks });
    server.write((state) => { for (const id of ["a", "b", "c"]) { state.order.push(id); state.cards.set(id, { title: id, column: id === "c" ? "todo" : "doing" }); } });
    assert.equal(await writer(server).send((state) => { state.cards.update("c", { column: "doing" }); }), "rejected");
  });

  it("gives the keys whose values the batch changes, after the resolver or the server's run of an action", () => {
    const Doc = defineDocument({ cards: map<Card>(), votes: counterMap(), order: list<string>() });
    const seen: unknown[] = [];
    const none: PayloadSchema<null> = { "~standard": { version: 1, vendor: "test", validate: () => ({ value: null }) } };
    const actions = defineActions(Doc, { next: { args: none, run({ cards }) { cards.set(`n${cards.size}`, { title: "", column: "todo" }); } } });
    const server = createServer(Doc, {
      actions,
      resolve: ({ batch }) => batch.operations.filter((operation) => !("key" in operation) || operation.key !== "dropped"),
      checks: { look: { paths: ["cards", "votes", "order"], test({ changedKeys }) {
        seen.push([[...changedKeys("cards")], [...changedKeys("votes")]]);
        // @ts-expect-error -- A List has no keys.
        assert.throws(() => changedKeys("order"), /path of a Map or counterMap\(\): order/);
        // @ts-expect-error -- Not a path.
        assert.throws(() => changedKeys("other"), TypeError);
      } } },
    });
    server.write(({ cards }) => { for (const id of ["a", "b", "c"]) cards.set(id, { title: id, column: "todo" }); });
    const batches: ClientBatch<DocumentOperation<typeof Doc.definition>>[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch: (batch) => { batches.push(batch); } });
    const { cards, votes, order } = doc.state;
    doc.transact(() => {
      cards.update("c", { column: "done" });
      cards.update("c", { title: "C" });
      cards.delete("a");
      cards.set("new", { title: "", column: "todo" });
      cards.set("dropped", { title: "", column: "todo" });
      cards.set("gone", { title: "", column: "todo" });
      cards.delete("gone");
      cards.delete("absent");
      votes.add("b", 1);
      votes.add("c", 1);
      votes.add("c", -1);
    });
    order.push("a");
    // The page's run adds n4. The server has more cards by then, so its run adds n5.
    doc.act(actions.next, null);
    for (const batch of batches.slice(0, 2)) server.receive(batch);
    server.write((state) => { for (const id of ["late", "later"]) state.cards.set(id, { title: "", column: "todo" }); });
    assert.ok(cards.has("n4"));
    server.receive(batches[2]!);
    assert.deepEqual(seen, [[["c", "a", "new"], ["b"]], [[], []], [["n5"], []]]);
  });

  it("lets a rule on a tree look only at the changed nodes", () => {
    type Page = { title: string; parent: string };
    const Wiki = defineDocument({ pages: map<Page>() });
    const byParent = defineIndex<Page>({ by: (page) => page.parent });
    type State = DocumentState<typeof Wiki.definition>;
    const reachesRoot = ({ pages }: State, id: string) => {
      const seen = new Set<string>();
      for (let at = id; at !== "root"; at = pages.get(at)!.parent) {
        if (seen.has(at) || !pages.has(at)) return false;
        seen.add(at);
      }
      return true;
    };
    let looked = 0, accepted = 0, refused = 0;
    const server = createServer(Wiki, { checks: { tree: { paths: ["pages"], test({ after, changedKeys, reject }) {
      const broken = [...changedKeys("pages")].some((id) => {
        looked++;
        return after.pages.has(id) ? !reachesRoot(after, id) : after.pages.group(byParent, id).length > 0;
      });
      // The rule on the changed pages agrees with one on every page.
      assert.equal(broken, [...after.pages.keys()].some((id) => !reachesRoot(after, id)));
      if (broken) { refused++; reject(); }
      accepted++;
    } } } });
    server.write(({ pages }) => { for (let at = 0; at < 40; at++) pages.set(`p${at}`, { title: "", parent: at < 4 ? "root" : `p${at >> 2}` }); });
    let seed = 5;
    const random = (below: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % below; };
    for (let step = 0; step < 1_500; step++) {
      // One session per batch: a refused batch does not hold back the next.
      const clientId = server.openClient();
      const doc = createClient(Wiki, { clientId, snapshot: server.snapshot(), onBatch: (batch) => { server.receive(batch); } });
      doc.transact(() => {
        for (let edits = 1 + random(3); edits > 0; edits--) {
          const id = `p${random(44)}`, parent = random(6) === 0 ? "root" : `p${random(44)}`;
          if (random(4) === 0) doc.state.pages.delete(id);
          else if (!doc.state.pages.update(id, random(3) === 0 ? { title: "x" } : { parent })) doc.state.pages.set(id, { title: "", parent });
        }
      });
      server.closeClient(clientId);
    }
    assert.ok(accepted > 300 && refused > 300, `${accepted} accepted, ${refused} refused`);
    assert.ok(looked < 5_000, `${looked} pages looked at`);
  });

  it("holds under random edits of every kind from writers that are behind", () => {
    for (let seed = 1; seed <= 30; seed++) {
      let state = seed;
      const random = (below: number) => { state = (state * 48_271) % 2_147_483_647; return state % below; };
      const server = createServer(Board, { checks });
      const writers = [writer(server), writer(server), writer(server)];
      let refused = 0;
      for (let step = 0; step < 150; step++) {
        const { doc, outbox } = writers[random(writers.length)]!;
        const id = `card-${random(6)}`, column = random(2) === 0 ? "doing" : "todo";
        // A blocked writer cannot edit until its pending batches are answered.
        const blocked = doc.replayConflict !== null;
        if (!blocked) doc.transact(() => {
          for (let edits = 1 + random(3); edits > 0; edits--) {
            const { order, cards } = doc.state, at = order.length === 0 ? 0 : random(order.length);
            switch (random(7)) {
              case 0: order.insert(at, id); break;
              case 1: if (order.length > 0) order.delete(at); break;
              case 2: if (order.length > 0) order.set(at, id); break;
              case 3: if (order.length > 0) order.move(at, random(order.length)); break;
              case 4: cards.set(id, { title: id, column }); break;
              case 5: if (cards.has(id)) cards.update(id, { column }); break;
              default: cards.delete(id);
            }
          }
        });
        if (!blocked && random(3) === 0) continue; // Stay offline: later batches arrive together.
        for (const batch of outbox.splice(0)) {
          let commit;
          try {
            ({ commit } = server.receive(batch));
          } catch (error) {
            // It edits an element whose insertion was refused: cancelled, as `rejectPending()` does.
            assert.match(String(error), /Unknown list/);
            ({ commit } = server.reject(batch));
          }
          if (commit.operations.length === 0 && batch.operations.length > 0) refused++;
          const view = createClient(Board, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} });
          assert.ok(doing(view.state).length <= LIMIT, `seed=${seed} step=${step}`);
        }
        for (const peer of writers) {
          for (const commit of server.commitsSince(peer.doc.checkpoint().snapshot.serverSeq)!) peer.doc.receive(commit);
        }
      }
      assert.ok(refused > 0, `seed=${seed} refuses something`);
    }
  });
});
