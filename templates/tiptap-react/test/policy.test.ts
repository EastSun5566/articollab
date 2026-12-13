import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, createServer, type ClientBatch, type ClientDocument, type DocumentOperation } from "@articollab/core";
import { notePolicy } from "../server/policy.ts";
import { Note, type Shape } from "../src/schema.ts";

type Doc = ClientDocument<Shape>;

/**
 * Writers A and B edit the same note at once; `first` is whose batches reach the server first.
 * Returns the note as the server and both writers have it.
 */
function concurrently(setup: string, a: (doc: Doc) => void, b: (doc: Doc) => void, first: "a" | "b"): string {
  const server = createServer(Note, { resolve: notePolicy });
  const writer = () => {
    const outbox: ClientBatch<DocumentOperation<Shape>>[] = [];
    const doc = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    return { doc, outbox };
  };
  const seed = writer();
  seed.doc.state.body.insert(0, setup);
  for (const batch of seed.outbox) server.receive(batch);
  const [one, two] = [writer(), writer()];
  a(one.doc);
  b(two.doc);
  for (const from of first === "a" ? [one, two] : [two, one]) {
    for (const batch of from.outbox) {
      const { commit } = server.receive(batch);
      one.doc.receive(commit);
      two.doc.receive(commit);
    }
  }
  const note = createClient(Note, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} }).state.body.toString();
  assert.equal(one.doc.state.body.toString(), note, "writer A converges");
  assert.equal(two.doc.state.body.toString(), note, "writer B converges");
  return note;
}

test("text typed into a sentence another writer deletes goes with it, whichever arrives first", () => {
  const deleteSentence = (doc: Doc) => { doc.state.body.delete(11, 15); };
  // Typed a character at a time, as in the editor.
  const typeInIt = (doc: Doc) => { for (const [offset, character] of Array.from(" now").entries()) doc.state.body.insert(20 + offset, character); };
  for (const first of ["a", "b"] as const) {
    assert.equal(concurrently("Keep this. Drop this one. End.", deleteSentence, typeInIt, first), "Keep this. End.", `${first} first`);
  }
});

test("text typed right next to the deleted text stays, whichever arrives first", () => {
  const deleteWord = (doc: Doc) => { doc.state.body.delete(5, 5); };
  const typeAfterIt = (doc: Doc) => { doc.state.body.insert(10, "!"); };
  for (const first of ["a", "b"] as const) {
    assert.equal(concurrently("Keep word end", deleteWord, typeAfterIt, first), "Keep !end", `${first} first`);
  }
});

test("text typed in a paragraph another writer drags elsewhere follows it, whichever arrives first", () => {
  // Drags the first paragraph below the last, as the editor writes a drop.
  const dragFirstToEnd = (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 3); };
  const typeInIt = (doc: Doc) => { doc.state.body.insert(5, " is here"); };
  for (const first of ["a", "b"] as const) {
    assert.equal(concurrently("Moved\nSecond\nThird", dragFirstToEnd, typeInIt, first), "Second\nThird\nMoved is here", `${first} first`);
  }
});

test("links must use http: or https:", () => {
  const server = createServer(Note, { resolve: notePolicy });
  const doc = createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { doc.receive(server.receive(batch).commit); } });
  doc.state.body.insert(0, "safe unsafe");
  doc.state.body.format(0, 4, "link", "https://example.com");
  doc.state.body.format(5, 6, "link", "javascript:alert(1)");
  assert.deepEqual(doc.state.body.toDelta(), [{ insert: "safe", attributes: { link: "https://example.com" } }, { insert: " unsafe" }]);
});
