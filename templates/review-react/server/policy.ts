import type { DocumentOperation, DocumentState, ServerCheck, ServerResolveContext } from "@articollab/core";
import { cardsIn } from "../src/board.ts";
import { DOING_LIMIT, type Proposal, type Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * Rules about the board a batch leaves, whichever operations led there. Any writer can send any
 * operation, not only the actions in `src/board.ts`, so the server checks. A refused batch is undone
 * as a whole, and its writer gets the rule's name, which `src/refusals.ts` puts into words. Approval
 * writes with `server.write()`, which skips these checks, and checks its own changes.
 *
 * Both rules compare with the board before the batch, so a board that already breaks one can still
 * be edited, and put right.
 */
export const reviewChecks = {
  /** At most two cards are in Doing. */
  doingLimit: {
    paths: ["order", "cards"],
    test({ before, after, reject }) {
      const doing = cardsIn(after, "doing").length;
      if (doing > DOING_LIMIT && doing > cardsIn(before, "doing").length) reject();
    },
  },
  /** Every card is on the board once: no hidden cards, and none listed twice. */
  cardsOnBoard: {
    paths: ["order", "cards"],
    test({ before, after, reject }) {
      const misplacedBefore = new Set(misplaced(before));
      if (misplaced(after).some((id) => !misplacedBefore.has(id))) reject();
    },
  },
} satisfies Record<string, ServerCheck<Shape>>;

/** The cards that `order` does not list exactly once. */
function misplaced(state: DocumentState<Shape>): string[] {
  const listed = new Map<string, number>();
  for (const id of state.order.toArray()) listed.set(id, (listed.get(id) ?? 0) + 1);
  return [...state.cards].map(([id]) => id).filter((id) => listed.get(id) !== 1);
}

/**
 * The server's rule for the operations of every writer's batch, except those of an action, which the
 * server makes itself. What it drops disappears from the writer that sent it. Like the checks, it does
 * not see `server.write()`.
 *
 * - Links must use http: or https:.
 * - A writer may propose (`pending`, as itself), revise a proposal in conflict, and withdraw its own
 *   proposal before it is applied. The server stamps each accepted revision. Only approval marks a
 *   proposal applied or in conflict.
 * - Text typed in a paragraph that another writer moved at the same time, by dragging it, follows
 *   it, whichever edit arrives first. Without this, the typing stays behind, at the end of the paragraph
 *   that was before the moved one.
 * - Text typed into text that another writer deleted at the same time goes with it, whichever edit
 *   arrives first. Without this, deleting a sentence while someone types in it leaves their letters behind.
 */
export function reviewPolicy(context: ServerResolveContext<Shape>): readonly Operation[] {
  return deleteStranded(context, keepAllowed(context, followMoves(context)));
}

/** The batch's operations, applied to where concurrent moves took the paragraphs they name. */
function followMoves({ batch, concurrent }: ServerResolveContext<Shape>): readonly Operation[] {
  return concurrent?.followMoves("body", batch.operations) ?? batch.operations;
}

function keepAllowed({ batch, state }: ServerResolveContext<Shape>, operations: readonly Operation[]): readonly Operation[] {
  // Changes this batch's kept operations made, over the proposals before the batch.
  const proposals = new Map<string, Proposal | undefined>();
  const proposalAt = (key: string) => proposals.has(key) ? proposals.get(key) : state.proposals.get(key);

  const kept: Operation[] = [];
  for (const [index, operation] of operations.entries()) {
    if (operation.type === "text/mark" && operation.key === "link") {
      if (operation.value !== null && !(typeof operation.value === "string" && /^https?:\/\//.test(operation.value))) continue;
    }
    if (operation.path === "proposals") {
      // Any other change to a proposal, such as a field update, could mark it applied.
      if (operation.type !== "map/set" && operation.type !== "map/delete") continue;
      const current = proposalAt(operation.key);
      if (operation.type === "map/delete") {
        if (current === undefined || current.status === "applied" || current.by !== batch.clientId) continue;
        proposals.set(operation.key, undefined);
      } else {
        // Propose or revise as yourself. Each accepted revision gets a fresh server stamp.
        if (operation.value.status !== "pending" || operation.value.by !== batch.clientId ||
            (current !== undefined && current.status !== "conflict")) continue;
        const revision = JSON.stringify([batch.clientId, batch.seq, index]);
        const value: Proposal = { ...operation.value, revision };
        proposals.set(operation.key, value);
        kept.push({ ...operation, value });
        continue;
      }
    }
    kept.push(operation);
  }
  return kept.length === operations.length && kept.every((operation, index) => operation === operations[index]) ? operations : kept;
}

/** `operations`, the batch's own as kept, then a deletion of the text stranded inside concurrent deletions. */
function deleteStranded({ concurrent }: ServerResolveContext<Shape>, operations: readonly Operation[]): readonly Operation[] {
  const stranded = concurrent?.textInsideDeletions("body", operations) ?? [];
  if (stranded.length === 0) return operations;
  return [...operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
}
