// `server.act()`: the server runs an action itself, under the rules that writers have.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createClient, createServer, createUndoManager, decodeServerCheckpoint, decodeServerLogEntry, defineActions, defineDocument,
  defineIndex, list, map, text, type JsonValue, type PayloadSchema, type ServerCheck, type ServerLogEntry,
} from "@articollab/core";

type Card = { title: string; column: string; rank: string };
type User = { id: string; role: "member" | "service" };

/** A Standard Schema for an object with these string fields. */
const strings = <T extends JsonValue>(...names: string[]): PayloadSchema<T> => ({
  "~standard": {
    version: 1, vendor: "test",
    validate: (value) => typeof value === "object" && value !== null && names.every((name) => typeof Reflect.get(value, name) === "string")
      ? { value } : { issues: [{ message: "not accepted" }] },
  },
});

const Board = defineDocument({ cards: map<Card>(), log: text() }, { user: strings<User>("id", "role") });
type Shape = typeof Board.definition;
const byColumn = defineIndex<Card>({ by: (card) => card.column, order: (card) => card.rank });

/** What writers may do. */
const actions = defineActions(Board, {
  addCard: {
    args: strings<{ id: string; column: string }>("id", "column"),
    run({ cards }, { id, column }, { refuse }) {
      if (cards.has(id)) refuse("cardExists", { id });
      cards.set(id, { title: id, column, rank: cards.rankIn(byColumn, column, id) });
    },
  },
  moveCard: {
    args: strings<{ id: string; column: string }>("id", "column"),
    run({ cards }, { id, column }, { refuse }) {
      const card = cards.get(id) ?? refuse("cardGone");
      if (card.column !== column) cards.update(id, { column, rank: cards.rankIn(byColumn, column, id) });
    },
  },
});

/** The server's own: not in its `actions`. */
const own = defineActions(Board, {
  approve: {
    args: strings<{ id: string }>("id"),
    run(state, { id }, context) {
      if (context.user.role !== "service") context.refuse("notAllowed");
      state.log.insert(state.log.length, `${id} approved\n`);
      actions.moveCard.run(state, { id, column: "doing" }, context);
    },
  },
  broken: {
    args: strings<Record<string, never>>(),
    run({ cards }) { cards.delete("c1"); throw new Error("a bug"); },
  },
});

const service = { user: { id: "nightly", role: "service" } } as const;
const member = { user: { id: "ann", role: "member" } } as const;

function setup() {
  const seen: { user: User; action: unknown }[] = [], entries: ServerLogEntry<Shape>[] = [], errors: unknown[] = [];
  const doingLimit: ServerCheck<Shape, User> = {
    paths: ["cards"],
    test({ before, after, user, batch, reject }) {
      seen.push({ user, action: batch.action });
      const doing = after.cards.group(byColumn, "doing").length;
      if (doing > 1 && doing > before.cards.group(byColumn, "doing").length) reject({ limit: 1 });
    },
  };
  const options = { actions, checks: { doingLimit }, onActionError: (error: unknown) => { errors.push(error); } };
  const server = createServer(Board, options);
  server.on("entry", (entry) => entries.push(entry));
  for (const id of ["c1", "c2"]) server.act(actions.addCard, { id, column: "todo" }, service);
  return { server, options, seen, entries, errors };
}

describe("server.act()", () => {
  it("commits what the action did, and shows the checks its user and name", () => {
    const { server, seen } = setup();
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
    const { commit, reason } = server.act(actions.moveCard, { id: "c1", column: "doing" }, service);
    assert.equal(reason, undefined);
    doc.receive(commit!);
    assert.deepEqual(doc.state.cards.group(byColumn, "doing"), ["c1"]);
    assert.deepEqual(seen.at(-1), { user: service.user, action: { name: "moveCard", args: { id: "c1", column: "doing" } } });
  });

  it("commits nothing when the action or a check refuses, and returns the reason", () => {
    const { server, seen, errors } = setup();
    const before = server.snapshot(), checked = seen.length;
    assert.deepEqual(server.act(actions.addCard, { id: "c1", column: "todo" }, service),
      { commit: undefined, reason: { code: "cardExists", detail: { id: "c1" } } });
    assert.deepEqual(server.act(own.approve, { id: "missing" }, service), { commit: undefined, reason: { code: "cardGone" } });
    assert.equal(seen.length, checked);

    assert.notEqual(server.act(own.approve, { id: "c1" }, service).commit, undefined);
    const full = server.snapshot();
    assert.equal(full.serverSeq, before.serverSeq + 1);
    assert.deepEqual(server.act(own.approve, { id: "c2" }, service), { commit: undefined, reason: { code: "doingLimit", detail: { limit: 1 } } });
    assert.deepEqual(server.snapshot(), full);
    assert.deepEqual(errors, []);
  });

  it("returns neither a commit nor a reason when nothing changes", () => {
    const { server } = setup(), before = server.snapshot();
    assert.deepEqual(server.act(actions.moveCard, { id: "c1", column: "todo" }, service), { commit: undefined, reason: undefined });
    assert.deepEqual(server.snapshot(), before);
  });

  it("throws the caller's mistakes and the action's bugs, and commits nothing", () => {
    const { server, errors, entries } = setup(), before = server.snapshot(), recorded = entries.length;
    // @ts-expect-error The arguments need an id.
    assert.throws(() => server.act(actions.moveCard, { column: "doing" }, service), { name: "PayloadValidationError" });
    // @ts-expect-error The document declares a user.
    assert.throws(() => server.act(actions.moveCard, { id: "c1", column: "doing" }), { name: "PayloadValidationError" });
    // @ts-expect-error Not a user.
    assert.throws(() => server.act(actions.moveCard, { id: "c1", column: "doing" }, { user: { id: "ann" } }), { name: "PayloadValidationError" });
    assert.equal(entries.length, recorded);
    assert.throws(() => server.act(own.broken, {}, service), /a bug/);
    assert.deepEqual(server.snapshot(), before);
    assert.deepEqual(errors, []); // It is for errors that no caller sees.
    assert.notEqual(server.act(actions.moveCard, { id: "c1", column: "doing" }, service).commit, undefined);
  });

  it("needs no user for a document that declares none, and takes none", () => {
    const Notes = defineDocument({ notes: list<string>() });
    const { add } = defineActions(Notes, { add: { args: strings<{ note: string }>("note"), run({ notes }, { note }) { notes.push(note); } } });
    const server = createServer(Notes);
    assert.notEqual(server.act(add, { note: "a" }).commit, undefined);
    assert.throws(() => server.act(add, { note: "b" }, member), TypeError);
    assert.deepEqual(server.snapshot().data.notes.values, ["a"]);
  });

  it("keeps an action that is not in `actions` from writers", () => {
    const { server } = setup();
    server.act(actions.moveCard, { id: "c1", column: "doing" }, service);
    // A page that claims to be the service, whose user the server knows better.
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), ...service, onBatch() {} });
    const { batch } = doc.act(own.approve, { id: "c2" });
    assert.deepEqual(server.receive(batch!, member).commit.reason, { code: "doingLimit", detail: { limit: 1 } });
    assert.equal(server.act(own.approve, { id: "c2" }, member).reason?.code, "notAllowed");
  });

  it("cannot run inside a write, an action or a check", () => {
    const { server } = setup();
    assert.throws(() => server.write(() => { server.act(actions.moveCard, { id: "c1", column: "doing" }, service); }), /reentrantly/);
    const nested = defineActions(Board, {
      nested: { args: strings<Record<string, never>>(), run() { server.act(actions.moveCard, { id: "c1", column: "doing" }, service); } },
    });
    assert.throws(() => server.act(nested.nested, {}, service), /reentrantly/);
    let failure: unknown;
    const checked = createServer(Board, { checks: { nested: { paths: ["cards"], test() {
      try { checked.act(actions.moveCard, { id: "c1", column: "doing" }, service); } catch (error) { failure = error; }
    } } } });
    checked.act(actions.addCard, { id: "c1", column: "todo" }, service);
    assert.match(String(failure), /reentrantly/);
  });

  it("uses no session, and restores from a checkpoint and from the log", () => {
    const { server, options, entries } = setup();
    server.act(own.approve, { id: "c1" }, service);
    server.act(own.approve, { id: "c2" }, service); // Refused.
    const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    assert.deepEqual(server.listClients(), []);
    for (const restored of [
      createServer(Board, { ...options, checkpoint: decodeServerCheckpoint(Board, json(server.checkpoint())) }),
      createServer(Board, { ...options, log: entries.map((entry) => decodeServerLogEntry(Board, json(entry))) }),
    ]) {
      assert.deepEqual(restored.checkpoint(), server.checkpoint());
    }
    assert.ok(entries.every((entry) => entry.type === "write" && !("format" in entry)));
    assert.doesNotMatch(JSON.stringify(entries), /moveCard|approve"|nightly/); // Neither the action nor its user is saved.
  });

  it("is not a step to undo for the writers who receive it", () => {
    const { server } = setup();
    const doc = createClient(Board, { clientId: server.openClient(), snapshot: server.snapshot(), ...member, onBatch() {} });
    const history = createUndoManager(doc);
    doc.receive(server.act(actions.moveCard, { id: "c1", column: "doing" }, service).commit!);
    assert.equal(history.canUndo, false);
  });

  it("does what the server's run of a page's action does, on random boards", () => {
    let accepted = 0, refused = 0, unchanged = 0;
    for (let seed = 1; seed <= 60; seed++) {
      let random = seed * 7919;
      const next = (below: number) => { random = (random * 48271) % 2147483647; return random % below; };
      const direct = setup().server, received = setup().server;
      const outbox: Parameters<typeof received.receive>[0][] = [];
      const page = createClient(Board, { clientId: received.openClient(), snapshot: received.snapshot(), ...service, onBatch(batch) { outbox.push(batch); } });
      for (let step = 0; step < 30; step++) {
        const args = { id: `c${next(8)}`, column: ["todo", "doing", "done"][next(3)]! };
        const action = next(2) === 0 ? actions.addCard : actions.moveCard;
        const result = direct.act(action, args, service);
        page.act(action, args);
        const batch = outbox.pop();
        const commit = batch === undefined ? undefined : received.receive(batch, service).commit;
        if (commit !== undefined) page.receive(commit);
        if (result.commit !== undefined) { accepted++; assert.equal(commit?.reason, undefined); }
        else if (result.reason === undefined) unchanged++;
        else { refused++; if (commit !== undefined) assert.deepEqual(commit.reason, result.reason); }
        assert.deepEqual(direct.snapshot().data, received.snapshot().data);
      }
    }
    assert.ok(accepted > 300 && refused > 300 && unchanged > 50, JSON.stringify({ accepted, refused, unchanged }));
  });
});
