import type { ServerCheck } from "@articollab/core";
import type { Shape } from "./board.js";

/**
 * Votes belong to a card. The actions keep to this, but an undo is a plain edit, and a modified page
 * can send any. Each check reads only the keys that changed. Not authorization.
 */
export const checks = {
  /** A vote for a card that is gone; the same code as the actions'. */
  cardGone: {
    paths: ["votes"],
    test({ after, changedKeys, reject }) {
      for (const id of changedKeys("votes")) if (after.votes.get(id) !== 0 && !after.cards.has(id)) reject({ id });
    },
  },
  /** A deletion that leaves votes behind, such as undoing the addition of a card others voted for. */
  cardHasVotes: {
    paths: ["cards"],
    test({ after, changedKeys, reject }) {
      for (const id of changedKeys("cards")) if (after.votes.get(id) !== 0 && !after.cards.has(id)) reject({ id });
    },
  },
} satisfies Record<string, ServerCheck<Shape>>;
