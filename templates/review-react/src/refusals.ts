// What happens to this writer's edits the server refuses, for the page to show: no DOM.
import type { SyncClient } from "@articollab/sync";
import { COLUMN_NAMES, DOING_LIMIT, type Shape } from "./schema.ts";

/** One message for each check in `server/policy.ts`, by its name, and each code an action in `src/board.ts` refuses with. */
const MESSAGES: Readonly<Record<string, string>> = {
  doingLimit: `Your edit was undone: ${COLUMN_NAMES.doing} can hold at most ${DOING_LIMIT} cards.`,
  cardsOnBoard: "Your edit was undone: every card must be on the board once.",
  cardExists: "Your card was not added: it is already on the board.",
  cardGone: "Your move was undone: the card is no longer on the board.",
  // Articollab's own code, for an action that threw on the server.
  action_failed: "Your edit was undone: the server could not run it.",
};

export interface Refusals {
  /** What to tell the writer about its last refused edit, until dismissed. */
  current(): string | undefined;
  dismiss(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Keeps the reason of the writer's last refused edit, and cancels the later edits that depend on it.
 * Later actions are not cancelled: the server runs them on the board as it is. But say it refuses a
 * plain edit that adds a card: a later edit that places another card after that one can never apply,
 * and the client is blocked until it is cancelled. The writer's other edits are kept and sent.
 *
 * Call it as soon as `connectSync()` returns: after a reload, the answer to an edit made before it can
 * arrive before the page has rendered.
 */
export function watchRefusals(sync: SyncClient<Shape>): Refusals {
  let reason: string | undefined, later = 0, cancelling = false;
  let message: string | undefined;
  const listeners = new Set<() => void>();
  const show = () => {
    const also = later === 1 ? "1 later edit that depended on it was undone too."
      : `${later} later edits that depended on it were undone too.`;
    // After a reload, the refusal itself may have been shown before.
    message = later === 0 ? reason : `${reason ?? "An earlier edit was undone."} ${also}`;
    for (const listener of listeners) listener();
  };
  sync.doc.on("transform", ({ commit, reason: given }) => {
    if (given !== undefined) {
      if (!Object.hasOwn(MESSAGES, given.code)) return;
      reason = MESSAGES[given.code];
      if (!cancelling) later = 0; // Those of an earlier refusal.
    } else if (cancelling && commit.operations.length === 0) later++; // Cancelled here: that has no reason.
    else return;
    show();
  });
  const goOn = () => {
    if (sync.status !== "blocked") return;
    if (!cancelling) later = 0;
    cancelling = true;
    // Offline, the client goes on when it reconnects. If it stops for good, its status says so.
    void sync.rejectConflicting().catch(() => {});
  };
  sync.on("status", (status) => {
    if (status === "idle") cancelling = false;
    goOn();
  });
  goOn();
  return {
    current: () => message,
    dismiss: () => { reason = undefined; later = 0; show(); },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
