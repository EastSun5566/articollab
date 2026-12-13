import { applyMapUpdate, type DocumentOperation, type ServerResolveContext } from "@articollab/core";
import { DOING_LIMIT, isCard, type Card, type Proposal, type Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * The server's rule for every writer's batch. Any writer can send any operation, so the server checks;
 * what it drops disappears from the writer that sent it. Approval writes with `server.write()`, which
 * this rule does not see, and checks its own changes.
 *
 * - Links must use http: or https:.
 * - At most two cards are in Doing, however a writer moves a card there: a direct move, an update
 *   or a new value for the card, or an edit made offline that arrives late.
 * - A writer may propose (`pending`, as itself), revise a proposal in conflict, and withdraw its own
 *   proposal before it is applied. Only approval marks a proposal applied or in conflict.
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
  // Changes this batch's kept operations made, over the document before the batch.
  const present = new Set(state.order.toArray());
  const cards = new Map<string, Card | undefined>();
  const cardAt = (id: string) => cards.has(id) ? cards.get(id) : state.cards.get(id);
  const columnOf = (id: string) => cardAt(id)?.column;
  const inDoing = () => [...present].filter((id) => columnOf(id) === "doing").length;
  const proposals = new Map<string, Proposal | undefined>();
  const proposalAt = (key: string) => proposals.has(key) ? proposals.get(key) : state.proposals.get(key);

  const kept = operations.filter((operation) => {
    if (operation.type === "text/mark" && operation.key === "link") {
      return operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value));
    }
    if (operation.type === "list/insert" && operation.path === "order") {
      // A card whose column was set to Doing before it joined the board counts when it joins.
      if (!present.has(operation.value) && columnOf(operation.value) === "doing" && inDoing() >= DOING_LIMIT) return false;
      present.add(operation.value);
      return true;
    }
    if (operation.path === "cards") {
      const current = cardAt(operation.key);
      const after = operation.type === "map/set" ? operation.value
        : operation.type === "map/delete" ? undefined
        : applyMapUpdate(current, operation);
      // An update that does not apply, or leaves a value that is not a card, fails the whole batch on the server.
      if (operation.type === "map/update" && !isCard(after)) return true;
      const next = isCard(after) ? after : undefined;
      if (next?.column === "doing" && current?.column !== "doing" && inDoing() >= DOING_LIMIT) return false;
      cards.set(operation.key, next);
      return true;
    }
    if (operation.path === "proposals") {
      // Any other change to a proposal, such as a field update, could mark it applied.
      if (operation.type !== "map/set" && operation.type !== "map/delete") return false;
      const current = proposalAt(operation.key);
      const next = operation.type === "map/set" ? operation.value : undefined;
      const allowed = next === undefined
        // Withdraw your own proposal before it is applied.
        ? current !== undefined && current.status !== "applied" && current.by === batch.clientId
        // Propose a new one, or revise one in conflict, as yourself.
        : next.status === "pending" && next.by === batch.clientId && (current === undefined || current.status === "conflict");
      if (allowed) proposals.set(operation.key, next);
      return allowed;
    }
    return true;
  });
  return kept.length === operations.length ? operations : kept;
}

/** `operations`, the batch's own as kept, then a deletion of the text stranded inside concurrent deletions. */
function deleteStranded({ concurrent }: ServerResolveContext<Shape>, operations: readonly Operation[]): readonly Operation[] {
  const stranded = concurrent?.textInsideDeletions("body", operations) ?? [];
  if (stranded.length === 0) return operations;
  return [...operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
}
