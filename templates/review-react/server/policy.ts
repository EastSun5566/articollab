import type { DocumentOperation, ServerResolveContext } from "@articollab/core";
import { DOING_LIMIT, type Column, type Proposal, type Shape } from "../src/schema.ts";

type Operation = DocumentOperation<Shape>;

/**
 * The server's rule for every batch, from any writer and from approval itself. Any writer can send
 * any operation, so the server checks; what it drops disappears from the writer that sent it.
 *
 * - Links must use http: or https:.
 * - At most two cards are in Doing, however a card gets there: a direct move, an edit made offline
 *   that arrives late, or an approval.
 * - A writer may propose (`pending`, as itself), revise a proposal in conflict, and withdraw its own
 *   proposal before it is applied. Only `trusted` writers, which approval opens on the server, may
 *   mark a proposal applied or in conflict.
 */
export function reviewPolicy(trusted: ReadonlySet<string>) {
  return function resolve({ batch, snapshot }: ServerResolveContext<Shape>): readonly Operation[] {
    const { order, columns, proposals } = snapshot.data;
    // Cards on the board and their columns, updated as this batch's operations are kept.
    const present = new Set(order.values);
    const column = new Map<string, Column>(Object.entries(columns));
    const inDoing = () => [...present].filter((id) => column.get(id) === "doing").length;
    const proposal = new Map<string, Proposal | undefined>(Object.entries(proposals));
    const isTrusted = trusted.has(batch.clientId);

    const kept = batch.operations.filter((operation) => {
      if (operation.type === "text/mark" && operation.key === "link") {
        return operation.value === null || (typeof operation.value === "string" && /^https?:\/\//.test(operation.value));
      }
      if (operation.type === "list/insert" && operation.path === "order") {
        // A card whose column was set to Doing before it joined the board counts when it joins.
        if (!present.has(operation.value) && column.get(operation.value) === "doing" && inDoing() >= DOING_LIMIT) return false;
        present.add(operation.value);
        return true;
      }
      if (operation.path === "columns" && (operation.type === "map/set" || operation.type === "map/delete")) {
        const after = operation.type === "map/set" ? operation.value : undefined;
        if (after === "doing" && column.get(operation.key) !== "doing" && inDoing() >= DOING_LIMIT) return false;
        if (after === undefined) column.delete(operation.key); else column.set(operation.key, after);
        return true;
      }
      if (operation.path === "proposals") {
        // Any other change to a proposal, such as a field update in a later release, only from the server.
        if (operation.type !== "map/set" && operation.type !== "map/delete") return isTrusted;
        const current = proposal.get(operation.key);
        const next = operation.type === "map/set" ? operation.value : undefined;
        const allowed = isTrusted || (next === undefined
          // Withdraw your own proposal before it is applied.
          ? current !== undefined && current.status !== "applied" && current.by === batch.clientId
          // Propose a new one, or revise one in conflict, as yourself.
          : next.status === "pending" && next.by === batch.clientId && (current === undefined || current.status === "conflict"));
        if (allowed) proposal.set(operation.key, next);
        return allowed;
      }
      return true;
    });
    return kept.length === batch.operations.length ? batch.operations : kept;
  };
}
