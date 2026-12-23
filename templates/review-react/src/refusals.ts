// Why the server refused this writer's edits, for the page to show: no DOM and no network.
import type { ClientDocument } from "@articollab/core";
import { COLUMN_NAMES, DOING_LIMIT, type Shape } from "./schema.ts";

/** One message for each check in `server/policy.ts`, by its name. */
const MESSAGES: Readonly<Record<string, string>> = {
  doingLimit: `Your edit was undone: ${COLUMN_NAMES.doing} can hold at most ${DOING_LIMIT} cards.`,
  cardsOnBoard: "Your edit was undone: every card must be on the board once.",
};

export interface Refusals {
  /** What to tell the writer about its last refused edit, until dismissed. */
  current(): string | undefined;
  dismiss(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Keeps the reason of the writer's last refused edit. Call it as soon as `connectSync()` returns:
 * after a reload, the answer to an edit made before it can arrive before the page has rendered.
 */
export function watchRefusals(doc: ClientDocument<Shape>): Refusals {
  let message: string | undefined;
  const listeners = new Set<() => void>();
  const show = (next: string | undefined) => {
    message = next;
    for (const listener of listeners) listener();
  };
  doc.on("transform", ({ reason }) => {
    if (reason !== undefined && Object.hasOwn(MESSAGES, reason.code)) show(MESSAGES[reason.code]);
  });
  return {
    current: () => message,
    dismiss: () => { show(undefined); },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
