// @ts-check
// Shared by the page, the server and the tests: no DOM and no network.
import { counterMap, defineActions, defineDocument, defineIndex, map } from "@articollab/core";

export const COLUMNS = /** @type {const} */ (["todo", "doing", "done"]);
/** @typedef {(typeof COLUMNS)[number]} Column */
/** `rank` is the card's place in its column. @typedef {{ title: string, column: Column, rank: string }} Card */

export const MAX_TITLE_LENGTH = 200;

/** @returns {value is string} @param {unknown} value */
export const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 100;
/** @returns {value is Column} @param {unknown} value */
export const isColumn = (value) => COLUMNS.some((column) => column === value);
/** @returns {value is string} @param {unknown} value */
const isTitle = (value) => typeof value === "string" && value === value.trim() &&
  value.length > 0 && value.length <= MAX_TITLE_LENGTH;
/** @returns {value is string} @param {unknown} value */
const isString = (value) => typeof value === "string";
/** @returns {value is string | null} @param {unknown} value */
const isIdOrNull = (value) => value === null || isId(value);

const TITLE_RULE = `a title needs 1–${MAX_TITLE_LENGTH} characters, without surrounding spaces`;

/**
 * A hand-written Standard Schema for an object with exactly these fields; Zod, Valibot or ArkType
 * schemas work the same way.
 * @template {Record<string, import("@articollab/core").JsonValue>} T
 * @param {{ [K in keyof T]: (value: unknown) => value is T[K] }} fields @param {string} message
 * @returns {import("@articollab/core").StandardSchemaV1<T>}
 */
export function object(fields, message) {
  /** @type {ReadonlyMap<string, (value: unknown) => boolean>} */
  const checks = new Map(Object.entries(fields));
  /** @returns {input is T} @param {unknown} input */
  const accepts = (input) => {
    if (typeof input !== "object" || input === null) return false;
    const given = new Map(Object.entries(input));
    return given.size === checks.size && [...given].every(([name, value]) => checks.get(name)?.(value) === true);
  };
  return { "~standard": { version: 1, vendor: "articollab-kanban",
    validate: (input) => accepts(input) ? { value: input } : { issues: [{ message }] } } };
}

/** One record holds all of a card, so a move writes its column and its place in one update. */
export const Board = defineDocument({
  cards: map(object({ title: isTitle, column: isColumn, rank: isString },
    `A card has a title, a column (${COLUMNS.join(", ")}) and a rank; ${TITLE_RULE}`)),
  // Votes by card ID: concurrent votes all count, where a number in the card would keep only the last.
  votes: counterMap(),
});
/** @typedef {typeof Board.definition} Shape */
/** A writer's `doc.state`, or the state in an action, a check or `server.write()`. @typedef {import("@articollab/core").DocumentState<Shape>} State */

/** @type {import("@articollab/core").MapIndex<Card>} */
const byColumn = defineIndex({ by: (card) => card.column, order: (card) => card.rank });

/** The IDs of a column's cards, in order: the same array until the column changes.
 * @param {State} state @param {Column} column */
export function cardsIn(state, column) {
  return state.cards.group(byColumn, column);
}

/** The fields that put a card in a column right before the card `before`, or last with `null`.
 * @param {State} state @param {string} id @param {Column} column @param {string | null} before */
export function place(state, id, column, before) {
  return { column, rank: state.cards.rankIn(byColumn, column, id, before) };
}

/**
 * What writers do to the board. The page runs an action at once, and the server runs it again on the
 * board as it has it then: `before` names a card, so a card that others added in between does not
 * shift the place. `describeRefusal()` puts the codes into words.
 */
export const actions = defineActions(Board, {
  /** Adds a card at the end of a column. The page makes the ID: a random one made here would differ on the server. */
  addCard: {
    args: object({ id: isId, title: isTitle, column: isColumn }, `Not a new card: ${TITLE_RULE}`),
    run(state, { id, title, column }, { refuse }) {
      if (state.cards.has(id)) refuse("cardExists");
      state.cards.set(id, { title, ...place(state, id, column, null) });
    },
  },
  moveCard: {
    args: object({ id: isId, column: isColumn, before: isIdOrNull }, "Not a move"),
    run(state, { id, column, before }, { refuse }) {
      const card = state.cards.get(id) ?? refuse("cardGone"), to = place(state, id, column, before);
      // A write of what is there already would be sent, and be a step to undo.
      if (card.column !== to.column || card.rank !== to.rank) state.cards.update(id, to);
    },
  },
  /** Writes the title alone, so a move at the same time is kept. */
  renameCard: {
    args: object({ id: isId, title: isTitle }, `Not a new title: ${TITLE_RULE}`),
    run(state, { id, title }, { refuse }) {
      const card = state.cards.get(id) ?? refuse("cardGone");
      if (card.title !== title) state.cards.update(id, { title });
    },
  },
  voteCard: {
    args: object({ id: isId }, "Not a vote"),
    run(state, { id }, { refuse }) {
      if (!state.cards.has(id)) refuse("cardGone");
      state.votes.add(id, 1);
    },
  },
  deleteCard: {
    args: object({ id: isId }, "Not a card to delete"),
    run(state, { id }) {
      if (!state.cards.has(id)) return;
      state.cards.delete(id);
      state.votes.delete(id);
    },
  },
});

/**
 * What to tell this writer about an edit of its own that the server refused, or undefined.
 * @param {import("@articollab/core").TransformEvent<import("@articollab/core").DocumentOperation<Shape>>} event
 * @returns {string | undefined}
 */
export function describeRefusal({ batch, commit, reason }) {
  const { action } = batch;
  if (reason?.code === "cardGone") {
    if (action?.name === "renameCard" && typeof action.args === "object" && action.args !== null &&
        "title" in action.args && isTitle(action.args.title)) {
      return `Not saved: “${action.args.title}”. Another writer deleted this card.`;
    }
    if (action?.name === "moveCard") return "Not moved: another writer deleted that card.";
    if (action?.name === "voteCard") return "Vote not counted: another writer deleted this card.";
    return "Not undone: another writer deleted this card.";
  }
  if (reason?.code === "cardHasVotes") return "Not undone: another writer has voted for this card.";
  if (reason !== undefined) return "Your edit was undone: the server refused it.";
  // An undo is a plain edit. The server refuses an update of a card that is gone without a reason.
  return action === undefined && commit.operations.length === 0
    ? "Not undone: another writer deleted this card." : undefined;
}

/** The selected card, followed by ID; once it is deleted, the nearest card of its column.
 * @param {State} state */
export function createSelection(state) {
  /** @type {{ id: string, column: Column, rank: string } | undefined} */
  let selected;
  /** @param {string | undefined} id */
  function select(id) {
    const card = id === undefined ? undefined : state.cards.get(id);
    selected = id === undefined || card === undefined ? undefined : { id, column: card.column, rank: card.rank };
    return selected?.id;
  }
  return {
    select,
    /** The selected card's ID after any change. */
    current() {
      if (selected === undefined || state.cards.has(selected.id)) return select(selected?.id);
      const { column, rank } = selected, cards = cardsIn(state, column);
      // The rank it had still tells its place: the next card, or the last one.
      return select(cards.find((id) => (state.cards.get(id)?.rank ?? "") >= rank) ?? cards.at(-1));
    },
  };
}
