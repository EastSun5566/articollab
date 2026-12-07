import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type ClientBatch, type DocumentOperation } from "@articollab/core";
import { reviewPolicy } from "../server/policy.ts";
import { Review, type Shape } from "../src/schema.ts";

test("only trusted writers make other changes to a proposal, such as a field update in a later release", () => {
  const snapshot = createServer(Review).snapshot();
  // An operation this release does not know, as a client of a later release could send.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Not an operation of this release.
  const update = { type: "map/update", path: "proposals", key: "p", fields: { status: "applied" } } as unknown as DocumentOperation<Shape>;
  const batch: ClientBatch<DocumentOperation<Shape>> = { clientId: "client-1", seq: 1, operations: [update] };
  assert.deepEqual(reviewPolicy(new Set())({ batch, snapshot }), []);
  assert.deepEqual(reviewPolicy(new Set(["client-1"]))({ batch, snapshot }), [update]);
});
