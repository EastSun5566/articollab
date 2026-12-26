// testRules(): each app here has a gap in its rules, made on purpose, that the helper must find and
// shorten, or none, where it must not report one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, counterMap, defineActions, defineDocument, list, map, PayloadValidationError, text, value,
  type ServerCheckContext, type StandardSchemaV1,
} from "@articollab/core";
import { testRules, type TestRulesOptions } from "@articollab/core/testing";

function schema<T>(accepts: (input: unknown) => boolean): StandardSchemaV1<T> {
  return { "~standard": { version: 1, vendor: "test",
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test's schema says what T is.
    validate: (input) => accepts(input) ? { value: input as T } : { issues: [{ message: "refused" }] } } };
}
const hasStrings = (...keys: string[]) => (input: unknown) => typeof input === "object" && input !== null &&
  Object.keys(input).length === keys.length && keys.every((key) => typeof Object.entries(input).find(([name]) => name === key)?.[1] === "string");

type User = { readonly id: string };
type Card = { readonly title: string; readonly by: string };
const Board = defineDocument(
  { cards: map(schema<Card>(hasStrings("title", "by"))), votes: counterMap() },
  { user: schema<User>(hasStrings("id")) },
);
type Shape = typeof Board.definition;
type Context = ServerCheckContext<Shape, User>;

const actions = defineActions(Board, {
  remove: {
    args: schema<{ id: string }>(hasStrings("id")),
    run(state, { id }, { user, refuse }) {
      const card = state.cards.get(id);
      if (card !== undefined && card.by !== user.id) refuse("notYours");
      state.cards.delete(id);
      state.votes.delete(id);
    },
  },
  vote: {
    args: schema<{ id: string }>(hasStrings("id")),
    run(state, { id }, { refuse }) {
      if (!state.cards.has(id)) refuse("cardGone");
      state.votes.add(id, 1);
    },
  },
});

/** Only its author deletes a card. */
function ownOnly({ before, after, user }: Context): undefined {
  for (const [id, card] of before.cards) if (card.by !== user.id) assert.ok(after.cards.has(id), `${user.id} deleted ${id}, which is by ${card.by}`);
}
const checks = {
  notYours: { paths: ["cards"], test({ before, after, changedKeys, user, reject }: Context): undefined {
    for (const id of changedKeys("cards")) if (before.cards.has(id) && before.cards.get(id)?.by !== user.id && !after.cards.has(id)) reject();
  } },
} as const;
const board = {
  server: { actions, checks },
  start: (state) => {
    state.cards.set("1", { title: "One", by: "ann" });
    state.cards.set("2", { title: "Two", by: "bo" });
  },
  users: [{ id: "ann" }, { id: "bo" }],
  args: { remove: [{ id: "1" }], vote: [{ id: "1" }] },
  rules: { ownOnly },
} satisfies TestRulesOptions<Shape, User, typeof actions>;

function errorOf(run: () => unknown): Error {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, "testRules() reported nothing");
  return caught;
}

describe("testRules()", () => {
  it("finds nothing where the rules hold, and says what it did", () => {
    const result = testRules(Board, board);
    assert.ok(result.commits > 1000);
    assert.ok(result.actions.remove! > 100 && result.actions.vote! > 100, JSON.stringify(result));
    assert.ok(result.reasons.notYours! > 100 && result.reasons.cardGone! > 10, JSON.stringify(result));
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(testRules(Board, board), result, "the same seed makes the same edits");
    assert.notDeepEqual(testRules(Board, { ...board, seed: 2 }), result);
  });

  it("finds a rule that only an action keeps, with every seed", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const error = errorOf(() => testRules(Board, { ...board, server: { actions }, seed }));
      assert.match(error.message, /^ownOnly does not hold after:\n  (ann|bo)/);
      assert.match(error.message, /: cards\.delete\("/);
      assert.ok(error.cause instanceof assert.AssertionError);
    }
  });

  it("shortens the steps, and writes them as code with the user and the seed", () => {
    const { message } = errorOf(() => testRules(Board, { ...board, server: { actions } }));
    assert.match(message, new RegExp([
      "^ownOnly does not hold after:", "  (?:ann: cards\\.delete\\(\"2\"\\)|bo: cards\\.delete\\(\"1\"\\))", "",
      "AssertionError.*: (?:ann deleted 2, which is by bo|bo deleted 1, which is by ann)",
      "\\(seed 1, run \\d+ of 300, shortened from 12 steps to 1\\)$",
    ].join("\n")));
  });

  it("finds edits that break a rule only when they are made offline", () => {
    // Trusts what the writer could not have seen.
    const error = errorOf(() => testRules(Board, { ...board, args: {}, server: { resolve: ({ batch, concurrent, state, user }) =>
      concurrent!.commits.length > 0 ? batch.operations : batch.operations.filter((operation) =>
        operation.type !== "map/delete" || (state.cards.get(operation.key)?.by ?? user.id) === user.id) } }));
    assert.match(error.message, /, offline: cards\.delete\("[12]"\)\n[^]*is online again\n/);
  });

  it("reports an action, resolve or a check that throws, without a rule for it", () => {
    const broken = defineActions(Board, { rename: {
      args: schema<{ id: string; title: string }>(hasStrings("id", "title")),
      run(state, { id, title }) { state.cards.set(id, { ...state.cards.get(id)!, title: title + String(state.cards.get(id)!.by.length) }); },
    } });
    const nothing = { rules: { nothing(): undefined {} } };
    const thrown = errorOf(() => testRules(Board, { ...board, ...nothing, server: { actions: { ...actions, ...broken } }, args: { ...board.args, rename: [{ id: "1", title: "x" }] } }));
    assert.match(thrown.message, /^The action rename throws on the server after:\n/);
    assert.ok(thrown.cause instanceof TypeError);
    const fail = (): never => { throw new Error("my mistake"); };
    assert.match(errorOf(() => testRules(Board, { ...board, ...nothing, server: { resolve: fail }, args: {} })).message, /^resolve throws after:\n[^]*my mistake/);
    assert.match(errorOf(() => testRules(Board, { ...board, ...nothing, server: { checks: { mine: { paths: ["cards"], test: fail } } }, args: {} })).message,
      /^The check mine throws after:\n[^]*my mistake/);
  });

  it("takes reject() in a rule, and refuses one that returns a value", () => {
    const deny = (rule: (context: Context) => undefined) => errorOf(() => testRules(Board, { ...board, server: { actions }, rules: { rule } })).message;
    assert.match(deny(({ before, after, reject }) => { if (after.cards.size < before.cards.size) reject({ left: after.cards.size }); }), /reject\(\{"left":\d\}\)/);
    // @ts-expect-error -- A boolean would let everything through.
    assert.match(deny(({ after }) => after.cards.size > 0), /^rule does not hold for the document that start\(\) writes\n[^]*return nothing/);
    // @ts-expect-error -- So would a promise.
    assert.match(deny(async () => { await Promise.reject(new Error("late")); }), /return nothing/);
  });

  it("edits every kind of collection with values from the start", () => {
    const Shop = defineDocument({
      stock: counter(3), limit: value(10), open: value(true), votes: counterMap(),
      items: list(schema<{ n: number }>((input) => typeof input === "object" && input !== null && "n" in input && typeof input.n === "number" && input.n >= 0)),
      ids: list<string>(),
      note: text({ marks: { link: { expand: "none" } }, blocks: { heading: { payload: schema<number>((input) => input === 1) } }, embeds: { image: {} } }),
    });
    const start: TestRulesOptions<typeof Shop.definition>["start"] = (state) => {
      state.items.push({ n: 4 });
      state.items.push({ n: 3 });
      state.ids.push("a");
      state.votes.add("a", 1);
      state.note.insert(0, "One\nTwo");
    };
    type Rule = TestRulesOptions<typeof Shop.definition>["rules"][string];
    const gaps: Record<string, [Rule, RegExp]> = {
      stock: [({ after }) => { assert.ok(after.stock.value >= 0); }, /stock\.add\(-/],
      sum: [({ after }) => { assert.ok(after.items.toArray().reduce((sum, { n }) => sum + n, 0) <= after.limit.value); }, /items\.|limit\.set/],
      closed: [({ before, after }) => { if (!before.open.value) assert.deepEqual(after.items.toArray(), before.items.toArray()); }, /open\.set\(false\)\n[^]*items\./],
      order: [({ after }) => { assert.notDeepEqual(after.items.toArray().map(({ n }) => n), [3, 4]); }, /items\./],
      twice: [({ after }) => { assert.equal(new Set(after.ids.toArray()).size, after.ids.length); }, /ids\.(insert|set)\(/],
      votes: [({ after }) => { for (const id of after.votes.keys()) assert.ok(after.ids.toArray().includes(id)); }, /votes\.add|ids\./],
      links: [({ after }) => { assert.doesNotMatch(JSON.stringify(after.note.toDelta()), /javascript/); }, /note\.format\(\d+, \d+, "link", "javascript:"\)/],
      headings: [({ after }) => { assert.ok(after.note.blocks().every(({ attributes }) => attributes.heading === undefined)); }, /note\.formatBlocks\(\d+, \d+, "heading", 1\)/],
      images: [({ after }) => { assert.ok(after.note.toDelta().every(({ insert }) => typeof insert === "string")); }, /note\.insertEmbed\(\d+, "image", \{"src":"x"\}\)/],
      first: [({ after }) => { if (after.note.length === 7) assert.notEqual(after.note.toString(), "Two\nOne"); }, /note\.moveBlocks\(/],
    };
    for (const [name, [rule, steps]] of Object.entries(gaps)) {
      const { message } = errorOf(() => testRules(Shop, { start, rules: { [name]: rule },
        samples: { note: { marks: { link: ["javascript:"] }, embeds: { image: [{ src: "x" }] } } } }));
      assert.ok(message.startsWith(`${name} does not hold after:`), message);
      assert.match(message, steps);
    }
  });

  it("uses samples, and values like them, where the start has none", () => {
    const Lines = defineDocument({ total: value(0), lines: map<{ price: number }>() });
    const rules = { cheap: ({ after }: ServerCheckContext<typeof Lines.definition>): undefined => { for (const { price } of after.lines.values()) assert.ok(price <= 5); } };
    assert.match(errorOf(() => testRules(Lines, { rules, samples: { lines: { a: { price: 5 } } } })).message, /lines\.(set|update)\(".*", \{"price":(6|50)\}\)/);
  });

  it("follows two actions that meet: IDs in arguments name any element", () => {
    // Nobody checks that the card is still there. The one example names card 1, the vote is for 2.
    const loose = defineActions(Board, { vote: { args: actions.vote.args, run(state, { id }) { state.votes.add(id, 1); } } });
    const rules = { cardTwo: ({ after }: Context): undefined => { assert.equal(after.votes.get("2"), 0); } };
    const only = { paths: ["votes", "cards"], test({ batch, reject }: Context): undefined { if (batch.action === undefined) reject(); } } as const;
    assert.match(errorOf(() => testRules(Board, { ...board, server: { actions: loose, checks: { only } }, args: { vote: [{ id: "1" }] }, rules })).message, /act\(vote, \{"id":"2"\}\)/);
  });

  it("mixes the fields of objects", () => {
    const Shirts = defineDocument({ shirts: list<{ size: string; color: string }>() });
    assert.match(errorOf(() => testRules(Shirts, {
      start(state) {
        state.shirts.push({ size: "small", color: "red" });
        state.shirts.push({ size: "big", color: "blue" });
      },
      rules: { noSmallBlue({ after }) { for (const { size, color } of after.shirts) assert.notEqual(`${size} ${color}`, "small blue"); } },
    })).message, /shirts\.(insert|set)\(\d, \{"size":"small","color":"blue"\}\)/);
  });

  it("keeps a format of the start whole when it is an array", () => {
    const Tagged = defineDocument({ body: text({ marks: { tags: { expand: "none", payload: schema<string[]>(Array.isArray) } } }) });
    assert.match(errorOf(() => testRules(Tagged, {
      start(state) {
        state.body.insert(0, "Hello");
        state.body.format(0, 1, "tags", ["a", "b"]);
      },
      rules: { lastUntagged({ after }) { if (after.body.length === 5) assert.equal(after.body.attributesAt(4).tags, undefined); } },
    })).message, /body\.format\(\d, \d, "tags", \["a","b"\]\)/);
  });

  it("sends each writer's edits as its own user", () => {
    const users = new Map<string, Set<string>>();
    testRules(Board, { ...board, rules: { record({ batch, user }) { users.set(batch.clientId, (users.get(batch.clientId) ?? new Set()).add(user.id)); } } });
    assert.deepEqual([...users.values()].map((ids) => [...ids].join()).toSorted(), ["ann", "ann", "bo"], "the start, and one writer each");
  });

  it("reports the rule that broke first, not one that breaks with fewer steps", () => {
    const Votes = defineDocument({ votes: counter(), closed: value(false) });
    const reported = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      reported.add(errorOf(() => testRules(Votes, { seed, rules: {
        closed: ({ after }) => { assert.ok(!after.closed.value || after.votes.value < 6); },
        open: ({ after }) => { assert.ok(after.closed.value || after.votes.value < 6); },
      } })).message.split(" ")[0]!);
    }
    assert.deepEqual([...reported].toSorted(), ["closed", "open"]);
  });

  it("does not blame the app for edits of what the server refused", () => {
    // An offline writer goes on editing the elements that the check then refuses.
    const Ids = defineDocument({ ids: list<string>() });
    const { reasons } = testRules(Ids, {
      server: { checks: { full: { paths: ["ids"], test({ before, after, reject }) { if (after.ids.length > Math.max(3, before.ids.length)) reject(); } } } },
      samples: { ids: ["a", "b"] },
      rules: { short({ after }) { assert.ok(after.ids.length <= 3); } },
    });
    assert.ok(reasons.full! > 50);
  });

  it("says so when it tested nothing", () => {
    const Empty = defineDocument({ cards: map<string>() });
    const rules = { nothing(): undefined {} };
    assert.throws(() => testRules(Empty, { rules }), /tested nothing/);
    assert.throws(() => testRules(Board, { ...board, server: { checks: { no: { paths: ["cards", "votes"], test({ reject }) { reject(); } } } }, args: {} }), /tested nothing/);
  });

  it("refuses mistakes in the options", () => {
    const rules = { nothing(): undefined {} }, plain = defineDocument({ cards: map(schema<string>((input) => typeof input === "string")) });
    assert.throws(() => testRules(Board, { ...board, rules: {} }), /at least one rule/);
    assert.throws(() => testRules(Board, { ...board, rules: { empty: ({ after }) => { assert.equal(after.cards.size, 0); } } }), /^Error: empty does not hold for the document that start\(\) writes/);
    assert.throws(() => testRules(Board, { rules, start: board.start }), /declares a user/);
    assert.throws(() => testRules(plain, { rules, users: [undefined] }), /declares no user/);
    // @ts-expect-error -- Not a user.
    assert.throws(() => testRules(Board, { ...board, users: [{ id: 1 }] }), PayloadValidationError);
    // @ts-expect-error -- Not its arguments.
    assert.throws(() => testRules(Board, { ...board, args: { vote: [{ card: "1" }] } }), PayloadValidationError);
    // @ts-expect-error -- No such action.
    assert.throws(() => testRules(Board, { ...board, args: { votes: [{ id: "1" }] } }), /votes, which is not in server\.actions/);
    // @ts-expect-error -- Not a value of the Map.
    assert.throws(() => testRules(plain, { rules, samples: { cards: { a: 1 } } }), PayloadValidationError);
    // @ts-expect-error -- No such path.
    assert.throws(() => testRules(plain, { rules, samples: { card: { a: "1" } } }), /Unknown document path: card/);
    // @ts-expect-error -- It must not return a promise.
    assert.throws(() => testRules(plain, { rules, async start() { await Promise.resolve(); } }), /synchronous/);
    for (const option of ["runs", "steps"]) assert.throws(() => testRules(Board, { ...board, [option]: 0 }), RangeError);
    assert.throws(() => testRules(Board, { ...board, seed: 1.5 }), RangeError);
  });
});
