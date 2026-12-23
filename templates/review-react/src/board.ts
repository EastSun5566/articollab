// Board helpers shared by the page, the server and the tests: no DOM and no network.
import type { ClientDocument, DocumentState } from "@articollab/core";
import { DOING_LIMIT, type Column, type Shape } from "./schema.ts";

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

/** Adds a card at the end of To do. */
export function addCard(doc: Doc, title: string): string {
  const id = crypto.randomUUID();
  doc.transact(() => {
    doc.state.order.push(id);
    doc.state.cards.set(id, { title, column: "todo" });
  });
  return id;
}

/** Moves a card to the end of another column, in one batch. */
export function moveCard(doc: Doc, cardId: string, toColumn: Column): void {
  doc.transact(() => { placeCard(doc.state, cardId, toColumn); });
}

/** Puts a card at the end of a column, inside a transaction or a server write. */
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
