import type { DocumentOperation, ServerResolveContext } from "@articollab/core";
import { DOING_LIMIT, type Column, type Proposal, type Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * The server's rule for every writer's batch. Any writer can send any operation, so the server checks;
 * what it drops disappears from the writer that sent it. Approval writes with `server.write()`, which
 * this rule does not see, and checks its own changes.
 *
 * - Links must use http: or https:.
 * - At most two cards are in Doing, however a writer moves a card there: a direct move, or an edit
 *   made offline that arrives late.
 * - A writer may propose (`pending`, as itself), revise a proposal in conflict, and withdraw its own
 *   proposal before it is applied. Only approval marks a proposal applied or in conflict.
 * - Text typed into text that another writer deleted at the same time goes with it, whichever edit
 *   arrives first. Without this, deleting a sentence while someone types in it leaves their letters behind.
 */
export function reviewPolicy(context: ServerResolveContext<Shape>): readonly Operation[] {
  return deleteStranded(context, keepAllowed(context));
}

function keepAllowed({ batch, state }: ServerResolveContext<Shape>): readonly Operation[] {
  // Changes this batch's kept operations made, over the document before the batch.
  const present = new Set(state.order.toArray());
  const columns = new Map<string, Column | undefined>();
  const columnOf = (id: string) => columns.has(id) ? columns.get(id) : state.columns.get(id);
  const inDoing = () => [...present].filter((id) => columnOf(id) === "doing").length;
  const proposals = new Map<string, Proposal | undefined>();
  const proposalAt = (key: string) => proposals.has(key) ? proposals.get(key) : state.proposals.get(key);

  const kept = batch.operations.filter((operation) => {
    if (operation.type === "text/mark" && operation.key === "link") {
      return operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value));
    }
    if (operation.type === "list/insert" && operation.path === "order") {
      // A card whose column was set to Doing before it joined the board counts when it joins.
      if (!present.has(operation.value) && columnOf(operation.value) === "doing" && inDoing() >= DOING_LIMIT) return false;
      present.add(operation.value);
      return true;
    }
    if (operation.path === "columns" && (operation.type === "map/set" || operation.type === "map/delete")) {
      const after = operation.type === "map/set" ? operation.value : undefined;
      if (after === "doing" && columnOf(operation.key) !== "doing" && inDoing() >= DOING_LIMIT) return false;
      columns.set(operation.key, after);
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
  return kept.length === batch.operations.length ? batch.operations : kept;
}

/** `operations`, the batch's own as kept, then a deletion of the text stranded inside concurrent deletions. */
function deleteStranded({ concurrent }: ServerResolveContext<Shape>, operations: readonly Operation[]): readonly Operation[] {
  const stranded = concurrent?.textInsideDeletions("body", operations) ?? [];
  if (stranded.length === 0) return operations;
  return [...operations, { type: "text/delete", path: "body", ranges: stranded.map((start) => ({ start, count: 1 })) }];
}
