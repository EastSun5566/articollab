import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, createServer, type ClientBatch, type ClientDocument, type DocumentOperation } from "@articollab/core";
import { reviewPolicy } from "../server/policy.ts";
import { Review, type Shape } from "../src/schema.ts";

type Doc = ClientDocument<Shape>;

/** A server with the review policy, and writers whose batches reach it only when `deliver` sends them. */
function board() {
  const server = createServer(Review, { resolve: reviewPolicy });
  const writers: { doc: Doc; outbox: ClientBatch<DocumentOperation<Shape>>[] }[] = [];
  return {
    writer(): Doc {
      const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
      const doc = createClient(Review, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
      writers.push({ doc, outbox });
      return doc;
    },
    /** Sends each writer's batches, in this order, and gives every writer the commits. */
    deliver(...docs: Doc[]): void {
      for (const doc of docs) {
        const outbox = writers.find((each) => each.doc === doc)?.outbox ?? [];
        for (const batch of outbox.splice(0)) {
          const { commit } = server.receive(batch);
          for (const each of writers) each.doc.receive(commit);
        }
      }
    },
    /** The document as the server has it. */
    read(): Doc {
      return createClient(Review, { clientId: "reader", snapshot: server.snapshot(), onBatch() { throw new Error("The reader does not edit"); } });
    },
  };
}

test("a writer cannot mark a proposal applied with a field update", () => {
  const { writer, deliver, read } = board();
  const a = writer();
  a.state.proposals.set("p", { kind: "move", cardId: "c", title: "Card", fromColumn: "todo", toColumn: "done", by: a.clientId, status: "pending" });
  deliver(a);
  a.state.proposals.update("p", { status: "applied" });
  deliver(a);
  assert.equal(read().state.proposals.get("p")?.status, "pending");
  assert.equal(a.state.proposals.get("p")?.status, "pending", "the dropped update disappears from its writer");
});
