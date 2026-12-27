// Actions: `doc.act()` runs a named edit on the page, and the server runs it again on its own state.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, defineActions, defineDocument, list, map, PayloadValidationError, text,
  type ClientBatch, type ClientDocument, type CreateServerOptions, type DocumentOperation, type JsonValue,
  type PayloadSchema, type ServerDocument, type ServerLogEntry,
} from "@articollab/core";

type Card = { title: string; column: string };
const Board = defineDocument({ order: list<string>(), cards: map<Card>(), body: text() });
type Shape = typeof Board.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

/** A Standard Schema that accepts what `accepts` does. */
const args = <T extends JsonValue>(accepts: (value: unknown) => boolean = () => true): PayloadSchema<T> => ({
  "~standard": {
    version: 1, vendor: "test",
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test's own predicate decides.
    validate: (value) => accepts(value) ? { value: value as T } : { issues: [{ message: "not accepted" }] },
  },
});
const hasStrings = (...names: string[]) => (value: unknown) =>
  typeof value === "object" && value !== null && names.every((name) => typeof Reflect.get(value, name) === "string");

const actions = defineActions(Board, {
  addCard: {
    args: args<{ id: string; title: string }>(hasStrings("id", "title")),
    run(state, { id, title }, { refuse }) {
      if (state.cards.has(id)) refuse("cardExists", { id });
      state.cards.set(id, { title, column: "todo" });
      state.order.push(id);
    },
  },
  /** Takes the first free number, so two writers who do not see each other take the same one. */
  addNumbered: {
    args: args<{ title: string }>(),
    run(state, { title }) {
      let number = 1;
      while (state.cards.has(`#${number}`)) number++;
      state.cards.set(`#${number}`, { title, column: "todo" });
      state.order.push(`#${number}`);
    },
  },
  /** Written without a thought for a card someone else removed. */
  finish: {
    args: args<{ id: string }>(),
    run(state, { id }) {
      state.cards.set(id, { ...state.cards.get(id)!, column: "done" });
      const title = state.cards.get(id)!.title.toUpperCase();
      state.cards.update(id, { title });
      state.order.move(state.order.toArray().indexOf(id), state.order.length - 1);
    },
  },
  note: {
    args: args<{ line: string }>(),
    run(state, { line }) {
      state.body.insert(state.body.length, `${state.body.toString().split("\n").length}. ${line}\n`);
    },
  },
});

function writer(server: ServerDocument<Shape>) {
  const outbox: Batch[] = [];
  const doc: ClientDocument<Shape> = createClient(Board, {
    clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); },
  });
  const catchUp = () => { for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit); };
  const send = () => { for (const batch of outbox.splice(0)) { server.receive(batch); catchUp(); } };
  return { doc, outbox, catchUp, send };
}
const setup = (options: CreateServerOptions<Shape> = {}) => createServer(Board, { actions, ...options });

describe("actions", () => {
  it("runs on the page at once, names itself in the batch, and is accepted when the server's run agrees", async () => {
    const seen: string[] = [];
    const server = setup({ resolve({ batch }) { seen.push("resolve"); return batch.operations; } });
    const a = writer(server);
    const { batch, settled } = a.doc.act(actions.addCard, { id: "one", title: "First" });
    assert.deepEqual(a.doc.state.order.toArray(), ["one"]);
    assert.deepEqual(batch?.action, { name: "addCard", args: { id: "one", title: "First" } });
    assert.ok(Object.isFrozen(batch?.action) && Object.isFrozen(batch?.action?.args));
    a.send();
    const outcome = (await settled)!;
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.reason, undefined);
    assert.deepEqual(seen, [], "the resolver does not see an action the server ran");
    a.doc.state.order.set(0, "plain");
    assert.equal(a.outbox[0]!.action, undefined, "a later edit is not part of the action");
  });

  it("commits what the server's run makes, and keeps later edits on the writer's own element", async () => {
    const server = setup(), a = writer(server), b = writer(server);
    b.doc.act(actions.addNumbered, { title: "Bob's" });
    b.send();
    const { settled } = a.doc.act(actions.addNumbered, { title: "Ann's" });
    assert.deepEqual(a.doc.state.order.toArray(), ["#1"]);
    b.doc.act(actions.note, { line: "bob" });
    b.send();
    a.doc.act(actions.note, { line: "ann" });
    a.doc.state.body.insert("1. ann".length, "!");
    a.send();
    assert.equal((await settled)!.status, "transformed");
    assert.deepEqual(a.doc.state.order.toArray(), ["#1", "#2"]);
    assert.equal(a.doc.state.cards.get("#1")!.title, "Bob's");
    assert.equal(a.doc.state.cards.get("#2")!.title, "Ann's");
    // The number is new, and the writer's name keeps the characters the "!" was typed after.
    assert.equal(a.doc.state.body.toString(), "1. bob\n2. ann!\n");
    assert.deepEqual(a.doc.checkpoint().snapshot, server.snapshot());
  });

  it("keeps a pending rename on its own ticket when the server assigns a different number", async () => {
    const Tickets = defineDocument({ tickets: map<{ number: number; title: string }>() });
    const ticket = args<{ id: string; title: string }>();
    const edits = defineActions(Tickets, {
      add: {
        args: ticket,
        run({ tickets }, { id, title }, { refuse }) {
          if (tickets.has(id)) refuse("ticketExists", { id });
          const taken = new Set([...tickets.values()].map((item) => item.number));
          let number = 1;
          while (taken.has(number)) number++;
          tickets.set(id, { number, title });
        },
      },
      rename: {
        args: ticket,
        run({ tickets }, { id, title }, { refuse }) {
          if (!tickets.update(id, { title })) refuse("ticketGone", { id });
        },
      },
    });
    const server = createServer(Tickets, { actions: edits });
    const connect = () => createClient(Tickets, { clientId: server.openClient(), onBatch() {} });
    const ann = connect(), bob = connect();
    const first = bob.act(edits.add, { id: "b", title: "Bob" });
    const second = ann.act(edits.add, { id: "a", title: "Ann" });
    assert.equal(ann.state.tickets.get("a")?.number, 1);
    const rename = ann.act(edits.rename, { id: "a", title: "Ann edited" });
    for (const { batch } of [first, second, rename]) {
      const { commit } = server.receive(batch!);
      for (const doc of [ann, bob]) doc.receive(commit);
    }
    assert.equal((await second.settled)?.status, "transformed");
    assert.equal((await rename.settled)?.status, "accepted");
    const expected = { b: { number: 1, title: "Bob" }, a: { number: 2, title: "Ann edited" } };
    assert.deepEqual(server.snapshot().data.tickets, expected);
    for (const doc of [ann, bob]) assert.deepEqual(doc.state.tickets.toObject(), expected);
  });

  it("undoes a refused action on the page and sends nothing", async () => {
    const server = setup(), a = writer(server);
    a.doc.act(actions.addCard, { id: "one", title: "First" });
    a.send();
    const { batch, settled } = a.doc.act(actions.addCard, { id: "one", title: "Again" });
    assert.equal(batch, undefined);
    assert.equal(a.outbox.length, 0);
    const outcome = await settled;
    assert.equal(outcome!.status, "rejected");
    assert.deepEqual(outcome!.reason, { code: "cardExists", detail: { id: "one" } });
    assert.equal(a.doc.state.cards.get("one")!.title, "First");
  });

  it("refuses on the server with the action's reason, also when the page did not", async () => {
    const server = setup(), a = writer(server), b = writer(server);
    b.doc.act(actions.addCard, { id: "one", title: "Bob's" });
    b.send();
    const { settled } = a.doc.act(actions.addCard, { id: "one", title: "Ann's" });
    a.send();
    const outcome = await settled;
    assert.equal(outcome!.status, "rejected");
    assert.deepEqual(outcome!.reason, { code: "cardExists", detail: { id: "one" } });
    assert.deepEqual(a.doc.state.order.toArray(), ["one"]);
  });

  it("refuses an action that throws on the server and reports the error", async () => {
    const errors: { error: unknown; name: string | undefined }[] = [];
    const server = setup({ onActionError(error, batch) { errors.push({ error, name: batch.action?.name }); throw new Error("a broken reporter"); } });
    const a = writer(server), b = writer(server);
    a.doc.act(actions.addCard, { id: "one", title: "First" });
    a.send();
    b.catchUp();
    b.doc.transact(() => { b.doc.state.order.delete(0); b.doc.state.cards.delete("one"); });
    b.send();
    const { settled } = a.doc.act(actions.finish, { id: "one" });
    a.doc.state.body.insert(0, "later");
    a.send();
    assert.deepEqual((await settled)!.reason, { code: "action_failed" });
    assert.equal(errors.length, 1);
    assert.ok(errors[0]!.error instanceof TypeError);
    assert.equal(errors[0]!.name, "finish");
    b.catchUp();
    assert.equal(b.doc.state.cards.size, 0, "nothing of the action is committed");
    assert.equal(a.doc.state.body.toString(), "later", "the writer goes on");
  });

  it("hides a pending action that no longer fits, and shows what the server's run made of it", async () => {
    const server = setup(), a = writer(server);
    const { settled } = a.doc.act(actions.addNumbered, { title: "First" });
    const second = a.doc.act(actions.addNumbered, { title: "Second" });
    // The first action is refused, so the second one's place in the list never existed.
    server.reject(a.outbox.shift()!);
    a.catchUp();
    assert.equal((await settled)!.status, "rejected");
    assert.equal(a.doc.replayConflict, null, "it is not a conflict");
    assert.deepEqual(a.doc.state.order.toArray(), []);
    assert.equal(a.doc.state.cards.size, 0, "no part of it shows");
    a.doc.state.body.insert(0, "still editable");
    a.send();
    assert.equal((await second.settled)!.status, "transformed");
    assert.deepEqual(a.doc.state.order.toArray(), ["#1"]);
    assert.equal(a.doc.state.cards.get("#1")!.title, "Second");
    assert.equal(a.doc.state.body.toString(), "still editable");
  });

  it("takes an action it does not know, or whose arguments it refuses, as a plain edit", async () => {
    const { addCard, addNumbered } = actions;
    const strict = defineActions(Board, { addCard: { args: args<{ id: string; title: string }>(hasStrings("newField")), run: () => { throw new Error("not run"); } } });
    for (const known of [{}, { addNumbered }, strict]) {
      const seen: (string | undefined)[] = [];
      const server = createServer(Board, { actions: known, resolve({ batch }) { seen.push(batch.action?.name); return batch.operations; } });
      const a = writer(server);
      const { settled } = a.doc.act(addCard, { id: "one", title: "First" });
      a.send();
      assert.equal((await settled)!.status, "accepted");
      assert.deepEqual(seen, ["addCard"], "the resolver sees it, with its action");
    }
  });

  it("lets the resolver refuse a retired action and accept the writer's next plain edit", async () => {
    const server = createServer(Board, {
      resolve({ batch, explain }) {
        if (batch.action !== undefined) {
          explain("unsupportedAction");
          return [];
        }
        return batch.operations;
      },
    });
    const a = writer(server);
    const change = a.doc.act(actions.addCard, { id: "one", title: "Offline" });
    a.doc.state.body.insert(0, "later");
    a.send();
    const outcome = await change.settled;
    assert.equal(outcome?.status, "rejected");
    assert.equal(outcome.reason?.code, "unsupportedAction");
    assert.equal(a.doc.state.cards.size, 0);
    assert.equal(a.doc.state.body.toString(), "later");
    assert.deepEqual(a.doc.checkpoint().snapshot, server.snapshot());
  });

  it("refuses an unknown action whose operations no longer fit, instead of failing the request", async () => {
    const server = createServer(Board), a = writer(server);
    a.doc.act(actions.addNumbered, { title: "First" });
    const { settled } = a.doc.act(actions.addNumbered, { title: "Second" });
    server.reject(a.outbox.shift()!);
    a.catchUp();
    a.send();
    assert.equal((await settled)!.status, "rejected");
    assert.equal(a.doc.replayConflict, null);
    // A plain edit still fails: its writer decides what to do.
    a.doc.state.order.push("x");
    a.doc.state.order.push("y");
    server.reject(a.outbox.shift()!);
    assert.throws(() => server.receive(a.outbox[0]!), { name: "CollectionConflictError" });
  });

  it("drops a later mark that the server's run turned around, instead of stopping its writer", () => {
    const Letter = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });
    const { sign } = defineActions(Letter, { sign: { args: args<null>(), run({ body }) {
      const signed = body.toString().includes("!");
      body.insert(0, "Dear");
      body.insert(signed ? 0 : body.length, "Ann");
    } } });
    const server = createServer(Letter, { actions: { sign } });
    const outbox: ClientBatch<DocumentOperation<typeof Letter.definition>>[] = [];
    const doc = createClient(Letter, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    const undo = createUndoManager(doc);
    server.write((state) => { state.body.insert(0, "!"); });
    doc.act(sign, null);
    doc.transact(() => { doc.state.body.format(0, 6, "bold", true); doc.state.body.insert(4, ","); });
    for (const batch of outbox) server.receive(batch);
    for (const commit of server.commitsSince(0)!) doc.receive(commit);
    assert.deepEqual(doc.state.body.toDelta(), [{ insert: "AnnDear,!" }]);
    assert.deepEqual(doc.checkpoint().snapshot, server.snapshot());

    // Undo leaves the dropped mark alone too, also where another writer has set the same since.
    server.write((state) => { state.body.format(0, 9, "bold", true); });
    doc.receive(server.commitsSince(doc.checkpoint().snapshot.serverSeq)![0]!);
    while (undo.undo());
    assert.deepEqual(doc.state.body.toDelta(), [{ insert: "!", attributes: { bold: true } }]);
  });

  it("keeps what both runs start and end with when there is too much new content to compare", () => {
    const { fill } = defineActions(Board, { fill: { args: args<{ rows: number }>(), run({ order }, { rows }) {
      const before = order.length;
      order.push("start");
      for (let row = 0; row < rows; row++) order.push(row % 2 === 0 ? "same" : `${before}.${row}`);
      order.push("end");
    } } });
    for (const [rows, kept] of [[1000, 502], [1200, 3]] as const) {
      const server = createServer(Board, { actions: { fill } }), a = writer(server);
      server.write((state) => { state.order.push("first"); });
      a.doc.act(fill, { rows });
      const { commit } = server.receive(a.outbox[0]!);
      const own = commit.operations.filter((operation) => operation.type === "list/insert" && operation.id.bunchId.includes(a.doc.clientId));
      assert.equal(own.length, kept);
      a.catchUp();
      assert.deepEqual(a.doc.checkpoint().snapshot, server.snapshot());
    }
  });

  it("runs checks on what the server's run leaves, with the action in their batch", async () => {
    const names: (string | undefined)[] = [];
    const server = setup({ checks: { oneCard: { paths: ["cards"], test({ after, batch, reject }) {
      names.push(batch.action?.name);
      if (after.cards.size > 1) reject({ most: 1 });
    } } } });
    const a = writer(server);
    a.doc.act(actions.addNumbered, { title: "First" });
    const { settled } = a.doc.act(actions.addNumbered, { title: "Second" });
    a.send();
    assert.deepEqual((await settled)!.reason, { code: "oneCard", detail: { most: 1 } });
    assert.deepEqual(names, ["addNumbered", "addNumbered"]);
  });

  it("answers a retry with the first result, and saves no action on the server", () => {
    const server = setup(), a = writer(server), log: ServerLogEntry<Shape>[] = [];
    server.on("entry", (entry) => { log.push(entry); });
    a.doc.act(actions.addNumbered, { title: "First" });
    const batch = a.outbox.shift()!;
    const first = server.receive(batch), again = server.receive(batch);
    assert.deepEqual([first.replayed, again.replayed], [false, true]);
    assert.equal(again.commit, first.commit);
    const saved = JSON.stringify([server.checkpoint(), log]);
    assert.ok(!saved.includes('"action"') && !saved.includes('"format"'));
    const restored = createServer(Board, { actions, checkpoint: server.checkpoint() });
    assert.deepEqual(restored.receive(batch), { commit: first.commit, replayed: true });
  });

  it("never lets the page or the server keep half of an action", () => {
    const server = setup(), a = writer(server);
    const broken = defineActions(Board, {
      throws: { args: args<null>(), run(state) { state.order.push("half"); throw new Error("broken"); } },
      swallows: { args: args<null>(), run(state, _args, { refuse }) { state.order.push("half"); try { refuse("no"); } catch { /* Ignored on purpose. */ } } },
    });
    assert.throws(() => a.doc.act(broken.throws, null), /broken/);
    assert.equal(a.doc.act(broken.swallows, null).batch, undefined);
    assert.equal(a.doc.state.order.length, 0);
    assert.equal(a.outbox.length, 0);
    // The failed action leaves nothing behind for the next plain edit.
    a.doc.state.order.push("plain");
    assert.equal(a.outbox[0]!.action, undefined);
  });

  it("does not run an action that changes nothing on the server", async () => {
    const server = setup(), a = writer(server);
    const nothing = defineActions(Board, { nothing: { args: args<null>(), run() { /* Nothing to do. */ } } });
    const { batch, settled } = a.doc.act(nothing.nothing, null);
    assert.equal(batch, undefined);
    assert.equal(await settled, undefined);
  });

  it("validates definitions, arguments and options", () => {
    const server = setup(), a = writer(server);
    // @ts-expect-error -- `title` is missing.
    assert.throws(() => a.doc.act(actions.addCard, { id: "one" }), PayloadValidationError);
    // @ts-expect-error -- A function is not JSON.
    assert.throws(() => a.doc.act(actions.note, { line: () => {} }), /Invalid arguments of action note at \/line/);
    assert.throws(() => { a.doc.transact(() => { a.doc.act(actions.note, { line: "x" }); }); }, /inside a transaction/);
    assert.throws(() => defineActions(Board, { "": { args: args(), run() { /* Not reached. */ } } }), /needs a name/);
    // @ts-expect-error -- No argument schema.
    assert.throws(() => defineActions(Board, { x: { run() { /* Not reached. */ } } }), /Standard Schema/);
    // @ts-expect-error -- Not a schema.
    assert.throws(() => defineActions({}, {}), /document's schema/);
    // @ts-expect-error -- An action must be synchronous.
    const later = defineActions(Board, { later: { args: args<null>(), async run(state) { state.order.push("x"); await Promise.resolve(); } } });
    assert.throws(() => a.doc.act(later.later, null), /must be synchronous/);
    assert.equal(a.doc.state.order.length, 0);
    // @ts-expect-error -- Not actions.
    assert.throws(() => createServer(Board, { actions: { x: 1 } }), /Action x needs/);
    // @ts-expect-error -- Not a function.
    assert.throws(() => createServer(Board, { onActionError: 1 }), /onActionError must be a function/);
    let kept: ((code: string) => never) | undefined;
    const leaky = defineActions(Board, { leaky: { args: args<null>(), run(state, _args, { refuse }) { kept = refuse; state.order.push("x"); } } });
    a.doc.act(leaky.leaky, null);
    assert.throws(() => kept!("late"), /after it returned/);
  });
});
