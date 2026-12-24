// Board helpers shared by the page, the server and the tests: no DOM and no network.
import { defineActions, type ClientDocument, type DocumentState } from "@articollab/core";
import { DOING_LIMIT, hasExactly, isColumn, isId, isTitle, Review, standardSchema, type Column, type Shape } from "./schema.ts";

type Doc = ClientDocument<Shape>;
/** A document's state: a writer's `doc.state`, or the state `server.write()` edits. */
type State = DocumentState<Shape>;

/** The card IDs a column shows, in board order. */
export function cardsIn(state: State, column: Column): string[] {
  return state.order.toArray().filter((id) => state.cards.get(id)?.column === column);
}

/** Whether one more card can move to a column, as this state has it. */
export function hasRoom(state: State, column: Column): boolean {
  return column !== "doing" || cardsIn(state, "doing").length < DOING_LIMIT;
}

type NewCard = { readonly id: string; readonly title: string };
type Move = { readonly cardId: string; readonly toColumn: Column };

/**
 * What writers do to the board, by name. The page runs an action at once, and the server runs it
 * again on the board as it has it then, so a card moved offline goes to the end of the column that
 * the others see. `refuse()` undoes the action; `src/refusals.ts` puts its code into words.
 *
 * The server saves neither the names nor the arguments, but a page can keep an unsent action for
 * weeks: when you change what an action takes, add one with a new name and keep the old one for a while.
 */
export const boardActions = defineActions(Review, {
  /** Adds a card at the end of To do. The page makes the ID: a random one made here would differ on the server. */
  addCard: {
    args: standardSchema((input): input is NewCard => typeof input === "object" && input !== null &&
      hasExactly(input, ["id", "title"]) && "id" in input && isId(input.id) && "title" in input && isTitle(input.title), "Not a new card"),
    run(state, { id, title }, { refuse }) {
      if (state.cards.has(id)) refuse("cardExists");
      state.order.push(id);
      state.cards.set(id, { title, column: "todo" });
    },
  },
  /** Moves a card to the end of a column. */
  moveCard: {
    args: standardSchema((input): input is Move => typeof input === "object" && input !== null &&
      hasExactly(input, ["cardId", "toColumn"]) && "cardId" in input && isId(input.cardId) && "toColumn" in input && isColumn(input.toColumn), "Not a move"),
    run(state, { cardId, toColumn }, { refuse }) {
      const card = state.cards.get(cardId);
      if (card === undefined || !state.order.toArray().includes(cardId)) refuse("cardGone");
      // The same code as the server's check, which also covers edits that are not actions.
      if (card?.column !== toColumn && !hasRoom(state, toColumn)) refuse("doingLimit");
      placeCard(state, cardId, toColumn);
    },
  },
});

/** Adds a card at the end of To do and returns its ID. */
export function addCard(doc: Doc, title: string): string {
  const id = crypto.randomUUID();
  doc.act(boardActions.addCard, { id, title });
  return id;
}

/** Moves a card to the end of another column. `settled` tells what the server made of it. */
export function moveCard(doc: Doc, cardId: string, toColumn: Column) {
  return doc.act(boardActions.moveCard, { cardId, toColumn });
}

/** Puts a card at the end of a column, inside an action, a transaction or a server write. */
export function placeCard(state: State, cardId: string, toColumn: Column): void {
  const cards = state.order.toArray();
  const at = cards.indexOf(cardId);
  if (at === -1) throw new RangeError(`No card ${cardId}`);
  // Where the card ends in `order`: right after the column's last other card, else at the end.
  const rest = cards.filter((id) => id !== cardId);
  const last = rest.findLast((id) => state.cards.get(id)?.column === toColumn);
  const to = last === undefined ? rest.length : rest.indexOf(last) + 1;
  if (to !== at) state.order.move(at, to);
  // Only the column: a title edited at the same time is kept.
  state.cards.update(cardId, { column: toColumn });
}
