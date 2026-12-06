// Board helpers shared by the page, the server and the tests: no DOM and no network.
import type { ClientDocument } from "@articollab/core";
import type { Column, Shape } from "./schema.ts";

type Doc = ClientDocument<Shape>;

/** The card IDs a column shows, in board order. */
export function cardsIn(doc: Doc, column: Column): string[] {
  return doc.state.order.toArray().filter((id) => doc.state.columns.get(id) === column);
}

/** Adds a card at the end of To do. */
export function addCard(doc: Doc, title: string): string {
  const id = crypto.randomUUID();
  doc.transact(() => {
    doc.state.order.push(id);
    doc.state.titles.set(id, title);
    doc.state.columns.set(id, "todo");
  });
  return id;
}

/** Moves a card to the end of another column, in one batch. */
export function moveCard(doc: Doc, cardId: string, toColumn: Column): void {
  const cards = doc.state.order.toArray();
  const at = cards.indexOf(cardId);
  if (at === -1) throw new RangeError(`No card ${cardId}`);
  // Where the card ends in `order`: right after the column's last other card, else at the end.
  const rest = cards.filter((id) => id !== cardId);
  const last = rest.findLast((id) => doc.state.columns.get(id) === toColumn);
  const to = last === undefined ? rest.length : rest.indexOf(last) + 1;
  doc.transact(() => {
    if (to !== at) doc.state.order.move(at, to);
    doc.state.columns.set(cardId, toColumn);
  });
}
