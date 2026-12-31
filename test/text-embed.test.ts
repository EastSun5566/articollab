import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertClientBatchNamespace,
  CollectionConflictError,
  createClient,
  createServer,
  createUndoManager,
  decodeClientBatch,
  decodeClientCheckpoint,
  decodeServerCheckpoint,
  decodeSnapshot,
  defineDocument,
  EMBED_CHARACTER,
  PayloadValidationError,
  text,
  WireDecodeError,
  type ClientBatch,
  type CreateServerOptions,
  type DocumentOperation,
  type PayloadSchema,
  type TextChangeEvent,
} from "@articollab/core";

type Image = { readonly src: string; readonly alt?: string };
const isImage = (value: unknown): value is Image => typeof value === "object" && value !== null && "src" in value &&
  typeof value.src === "string" && /^https?:\/\//.test(value.src);
const Image: PayloadSchema<Image> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => isImage(value) ? { value } : { issues: [{ message: "Expected an http(s) image" }] },
  },
};

const Doc = defineDocument({
  body: text({ marks: { bold: { expand: "after" }, link: { expand: "none" } }, embeds: { image: { payload: Image }, mention: {} } }),
});
const Plain = defineDocument({ body: text({ marks: { bold: { expand: "after" } } }) });

type Shape = typeof Doc.definition;
type Batch = ClientBatch<DocumentOperation<Shape>>;

/** A server and writers whose batches and commits move only when a test says so. */
function network(options: CreateServerOptions<Shape> = {}) {
  const server = createServer(Doc, options);
  function writer() {
    const outbox: Batch[] = [];
    const doc = createClient(Doc, { clientId: server.openClient(), onBatch: (batch) => outbox.push(batch) });
    let delivered = 0;
    return {
      doc,
      outbox,
      send() { for (const batch of outbox.splice(0)) server.receive(batch); },
      sync() {
        for (const commit of server.commitsSince(delivered) ?? []) { doc.receive(commit); delivered = commit.serverSeq; }
      },
    };
  }
  return { server, writer };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const cat = { src: "https://example.com/cat.png", alt: "a cat" };

describe("Text embeds", () => {
  it("holds an object in one element, which reads as U+FFFC in the string and as the object in the delta", () => {
    const { writer } = network();
    const { doc } = writer();
    const body = doc.state.body;
    body.insert(0, "ab");
    body.insertEmbed(1, "image", cat);
    body.insertEmbed(3, "mention", { user: "kim" });
    assert.equal(body.length, 4);
    assert.equal(body.toString(), `a${EMBED_CHARACTER}b${EMBED_CHARACTER}`);
    assert.deepEqual([...body], ["a", EMBED_CHARACTER, "b", EMBED_CHARACTER]);
    assert.deepEqual(plain(body.embedAt(1)), { image: cat });
    assert.equal(body.embedAt(0), undefined);
    assert.deepEqual(plain(body.toDelta()), [
      { insert: "a" }, { insert: { image: cat } }, { insert: "b" }, { insert: { mention: { user: "kim" } } },
    ]);
    // Two embeds side by side are two runs; a range read starts and ends inside them.
    body.insertEmbed(2, "image", { src: "https://example.com/dog.png" });
    assert.deepEqual(plain(body.toDelta(1, 2)), [{ insert: { image: cat } }, { insert: { image: { src: "https://example.com/dog.png" } } }]);

    // Marks cover an embed like a character: an image can be a link.
    body.format(0, 3, "link", "https://example.com");
    assert.deepEqual(plain(body.toDelta(0, 3)), [
      { insert: "a", attributes: { link: "https://example.com" } },
      { insert: { image: cat }, attributes: { link: "https://example.com" } },
      { insert: { image: { src: "https://example.com/dog.png" } }, attributes: { link: "https://example.com" } },
    ]);

    // A new value keeps the element, so its marks and any cursor after it stay.
    const cursor = body.cursorAt(2, "left");
    body.setEmbed(1, { ...cat, alt: "a black cat" });
    assert.deepEqual(plain(body.embedAt(1)), { image: { ...cat, alt: "a black cat" } });
    assert.deepEqual(plain(body.attributesAt(1)), { link: "https://example.com" });
    assert.equal(body.cursorIndex(cursor), 2);

    // A U+FFFC that is typed is a character.
    body.insert(0, EMBED_CHARACTER);
    assert.equal(body.embedAt(0), undefined);
    assert.deepEqual(plain(body.toDelta(0, 1)), [{ insert: EMBED_CHARACTER }]);
  });

  it("refuses unknown kinds, values its payload rejects, null, and a new value for a character", () => {
    const { writer } = network();
    const body = writer().doc.state.body;
    body.insert(0, "x");
    // @ts-expect-error -- Not an embed of this Text.
    assert.throws(() => body.insertEmbed(0, "video", {}), /Unknown embed for body: video/);
    assert.throws(() => body.insertEmbed(0, "image", { src: "javascript:alert(1)" }), PayloadValidationError);
    // @ts-expect-error -- An embed holds a value.
    assert.throws(() => body.insertEmbed(0, "mention", null), TypeError);
    assert.throws(() => body.insertEmbed(2, "mention", {}), RangeError);
    assert.throws(() => body.setEmbed(0, { user: "kim" }), /Not an embed at body\[0\]/);
    body.insertEmbed(1, "image", cat);
    assert.throws(() => body.setEmbed(1, { src: "ftp://example.com" }), PayloadValidationError);
    assert.throws(() => body.setEmbed(2, cat), RangeError);
    assert.equal(body.toString(), `x${EMBED_CHARACTER}`);
    const plainDoc = createClient(Plain, { clientId: "p", onBatch() {} });
    // @ts-expect-error -- This Text has no embeds.
    assert.throws(() => plainDoc.state.body.insertEmbed(0, "image", cat), /Unknown embed/);
  });

  it("converges two writers that set one embed, the later commit winning, and keeps a deleted embed deleted", () => {
    const { writer } = network();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "ab");
    a.doc.state.body.insertEmbed(1, "image", cat);
    a.send(); a.sync(); b.sync();
    a.doc.state.body.setEmbed(1, { ...cat, alt: "from a" });
    b.doc.state.body.setEmbed(1, { ...cat, alt: "from b" });
    a.send(); b.send(); a.sync(); b.sync();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), plain(b.doc.state.body.toDelta()));
    assert.deepEqual(plain(a.doc.state.body.embedAt(1)), { image: { ...cat, alt: "from b" } });

    // One writer deletes the image while the other changes it: it stays deleted.
    a.doc.state.body.delete(1);
    b.doc.state.body.setEmbed(1, { ...cat, alt: "too late" });
    b.send(); a.send(); a.sync(); b.sync();
    assert.equal(a.doc.state.body.toString(), "ab");
    assert.equal(b.doc.state.body.toString(), "ab");
  });

  it("reports a change when a remote commit only sets an embed's value", () => {
    const { writer } = network();
    const a = writer(), b = writer();
    a.doc.state.body.insertEmbed(0, "image", cat);
    a.send(); a.sync(); b.sync();
    let changes = 0;
    a.doc.on("change", (event) => { if (event.origin === "server") changes++; });
    b.doc.state.body.setEmbed(0, { ...cat, alt: "remote" });
    b.send(); a.sync();
    assert.equal(changes, 1);
    assert.deepEqual(plain(a.doc.state.body.embedAt(0)), { image: { ...cat, alt: "remote" } });
  });

  it("checks embeds on the wire and on the server", () => {
    const { server, writer } = network();
    const a = writer();
    a.doc.state.body.insert(0, "x");
    a.doc.state.body.insertEmbed(1, "image", cat);
    a.send();
    const [range] = server.checkpoint().snapshot.data.body.idList;
    const element = (offset: number) => ({ bunchId: range!.bunchId, counter: range!.startCounter + offset });
    const other = server.openClient();
    // Refused batches leave the server expecting the same sequence number.
    let accepted = 0;
    const batch = (operation: Record<string, unknown>) => ({ clientId: other, seq: accepted + 1, baseSeq: 0, operations: [{ path: "body", ...operation }] });
    const embed = (fields: Record<string, unknown>) =>
      batch({ type: "text/embed", before: null, id: { bunchId: JSON.stringify([other, "body", 1]), counter: 0 }, key: "mention", value: {}, ...fields });
    const set = (fields: Record<string, unknown>) => batch({ type: "text/set", id: element(1), key: "image", value: cat, ...fields });

    assert.throws(() => decodeClientBatch(Doc, embed({ key: "video" })), WireDecodeError);
    assert.throws(() => decodeClientBatch(Doc, embed({ value: null })), WireDecodeError);
    assert.throws(() => decodeClientBatch(Doc, embed({ extra: 1 })), WireDecodeError);
    assert.throws(() => decodeClientBatch(Plain, embed({})), WireDecodeError);
    assert.throws(() => decodeClientBatch(Doc, set({ before: null })), WireDecodeError);
    assert.throws(() => server.receive(decodeClientBatch(Doc, embed({ key: "image", value: { src: "data:x" } }))), PayloadValidationError);
    assert.throws(() => server.receive(decodeClientBatch(Doc, set({ value: { src: "data:x" } }))), PayloadValidationError);
    assert.throws(() => server.receive(decodeClientBatch(Doc, set({ id: element(0) }))), CollectionConflictError);
    assert.throws(() => server.receive(decodeClientBatch(Doc, set({ key: "mention", value: {} }))), CollectionConflictError);
    assert.throws(() => server.receive(decodeClientBatch(Doc, set({ id: { bunchId: "nobody", counter: 0 } }))), CollectionConflictError);
    // Another writer's namespace is not this writer's to allocate in.
    assert.throws(() => assertClientBatchNamespace(decodeClientBatch(Doc, embed({ id: element(5) })), other), /canonical namespace/);
    assertClientBatchNamespace(decodeClientBatch(Doc, embed({})), other);
    server.receive(decodeClientBatch(Doc, embed({})));
    accepted++;
    server.receive(decodeClientBatch(Doc, set({ value: { ...cat, alt: "set" } })));
    a.sync();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [{ insert: { mention: {} } }, { insert: "x" }, { insert: { image: { ...cat, alt: "set" } } }]);
  });

  it("saves embeds in snapshots and checkpoints, and saves Text without them as before", () => {
    const { server, writer } = network();
    const a = writer();
    a.doc.state.body.insert(0, "ab");
    a.doc.state.body.insertEmbed(1, "image", cat);
    a.doc.state.body.insertEmbed(0, "mention", { user: "kim" });
    a.doc.state.body.insertEmbed(4, "image", { src: "https://example.com/gone.png" });
    a.doc.state.body.delete(4); // Deleted embeds are not saved.
    a.send(); a.sync();
    const saved = server.checkpoint();
    const data = saved.snapshot.data.body;
    assert.equal(data.value, `${EMBED_CHARACTER}a${EMBED_CHARACTER}b`);
    assert.deepEqual(data.embeds?.map(({ key, value }) => [key, value]), [["mention", { user: "kim" }], ["image", cat]]);
    const reader = createClient(Doc, { clientId: "reader", onBatch: () => {},
      snapshot: decodeSnapshot(Doc, JSON.parse(JSON.stringify(saved.snapshot))) });
    assert.deepEqual(plain(reader.state.body.toDelta()), plain(a.doc.state.body.toDelta()));
    const restored = createServer(Doc, { checkpoint: decodeServerCheckpoint(Doc, JSON.parse(JSON.stringify(saved))) });
    assert.deepEqual(restored.checkpoint().snapshot.data.body, data);

    // A writer's pending embed and set survive its checkpoint.
    a.doc.state.body.setEmbed(2, { ...cat, alt: "pending" });
    a.doc.state.body.insertEmbed(4, "mention", { user: "lee" });
    const resumed = createClient(Doc, { clientId: a.doc.checkpoint().clientId, onBatch: () => {},
      checkpoint: decodeClientCheckpoint(Doc, JSON.parse(JSON.stringify(a.doc.checkpoint()))) });
    assert.deepEqual(plain(resumed.state.body.toDelta()), plain(a.doc.state.body.toDelta()));

    // Snapshot entries must name visible U+FFFC elements of a declared kind.
    const snapshot = (embeds: unknown): unknown => ({ ...saved.snapshot, data: { body: { ...data, embeds } } });
    const [entry] = data.embeds ?? [];
    assert.ok(entry);
    assert.throws(() => decodeSnapshot(Doc, snapshot([{ ...entry, key: "video" }])), WireDecodeError);
    assert.throws(() => decodeSnapshot(Doc, snapshot([{ ...entry, value: null }])), WireDecodeError);
    assert.throws(() => decodeSnapshot(Doc, snapshot([entry, entry])), /Duplicate Text snapshot embed/);
    const [range] = data.idList;
    assert.throws(() => decodeSnapshot(Doc, snapshot([{ ...entry, id: { bunchId: range!.bunchId, counter: range!.startCounter + 1 } }])),
      /visible U\+FFFC element/);

    const marked = createServer(Plain);
    const other = createClient(Plain, { clientId: marked.openClient(), onBatch: (batch) => { marked.receive(batch); } });
    other.state.body.insert(0, `a${EMBED_CHARACTER}`);
    assert.deepEqual(Object.keys(marked.checkpoint().snapshot.data.body), ["idList", "value"]);
  });

  it("reports new and changed embeds to observers, a new value without a change to the string", () => {
    const { writer } = network();
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "ab");
    a.send(); a.sync(); b.sync();
    const events: TextChangeEvent[] = [];
    a.doc.state.body.observe((event) => events.push(event));
    a.doc.state.body.insertEmbed(1, "image", cat);
    assert.deepEqual(plain(events.at(-1)), { beforeLength: 2, afterLength: 3,
      changes: [{ index: 1, deleteCount: 0, insert: [EMBED_CHARACTER] }], embeds: [{ index: 1, embed: { image: cat } }] });
    a.doc.state.body.setEmbed(1, { ...cat, alt: "new" });
    assert.deepEqual(plain(events.at(-1)), { beforeLength: 3, afterLength: 3, changes: [], embeds: [{ index: 1, embed: { image: { ...cat, alt: "new" } } }] });
    a.doc.state.body.insert(0, "x"); // No embed changed: no embeds field.
    assert.equal(Object.hasOwn(events.at(-1)!, "embeds"), false);

    // An embed that replaces a typed U+FFFC is a change, though both read as U+FFFC.
    a.doc.state.body.delete(2);
    a.doc.state.body.insert(2, EMBED_CHARACTER);
    a.send(); a.sync(); b.sync();
    b.doc.transact(() => {
      b.doc.state.body.delete(2);
      b.doc.state.body.insertEmbed(2, "mention", { user: "kim" });
    });
    b.send(); a.sync();
    assert.deepEqual(plain(events.at(-1)), { beforeLength: 4, afterLength: 4,
      changes: [{ index: 2, deleteCount: 1, insert: [EMBED_CHARACTER] }], embeds: [{ index: 2, embed: { mention: { user: "kim" } } }] });
    assert.equal(a.doc.state.body.toString(), `xa${EMBED_CHARACTER}b`);
    b.sync();
    const count = events.length;
    b.doc.state.body.setEmbed(2, { user: "lee" });
    b.send(); a.sync();
    assert.equal(events.length, count + 1);
    assert.deepEqual(plain(events.at(-1)), { beforeLength: 4, afterLength: 4, changes: [], embeds: [{ index: 2, embed: { mention: { user: "lee" } } }] });
  });

  it("undoes and redoes inserting, deleting and changing an embed, with its marks", () => {
    const { writer } = network();
    const { doc } = writer();
    const history = createUndoManager(doc, { captureTimeout: 0 });
    const body = doc.state.body;
    body.insert(0, "ab");
    body.insertEmbed(1, "image", cat);
    body.format(0, 3, "bold", true);
    const before = plain(body.toDelta());
    body.delete(0, 2);
    assert.deepEqual(plain(body.toDelta()), [{ insert: "b", attributes: { bold: true } }]);
    assert.equal(history.undo(), true);
    assert.deepEqual(plain(body.toDelta()), before);
    body.setEmbed(1, { ...cat, alt: "changed" });
    assert.equal(history.undo(), true);
    assert.deepEqual(plain(body.toDelta()), before);
    assert.equal(history.redo(), true);
    assert.deepEqual(plain(body.embedAt(1)), { image: { ...cat, alt: "changed" } });
    assert.equal(history.undo(), true);
    history.undo(); // The bold mark
    assert.equal(history.undo(), true); // The embed
    assert.equal(body.toString(), "ab");
    assert.equal(history.redo(), true);
    assert.deepEqual(plain(body.toDelta()), [{ insert: "a" }, { insert: { image: cat } }, { insert: "b" }]);
  });

  it("does not undo a new value another writer has changed since", () => {
    const { writer } = network();
    const a = writer(), b = writer();
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.doc.state.body.insertEmbed(0, "image", cat);
    a.send(); a.sync(); b.sync();
    a.doc.state.body.setEmbed(0, { ...cat, alt: "a" });
    a.send(); b.sync();
    b.doc.state.body.setEmbed(0, { ...cat, alt: "b" });
    b.send(); a.sync();
    assert.equal(history.undo(), true); // Nothing to revert for the value: the insert goes.
    assert.equal(a.doc.state.body.length, 0);
  });

  it("replays a pending embed and new value over remote changes, and rolls back what the resolver drops", () => {
    const { writer } = network({
      resolve: ({ batch }) => batch.operations.filter((operation) => operation.type !== "text/set" || !isImage(operation.value) ||
        operation.value.alt !== "drop"),
    });
    const a = writer(), b = writer();
    a.doc.state.body.insert(0, "ab");
    a.doc.state.body.insertEmbed(1, "image", cat);
    a.send(); a.sync(); b.sync();
    a.doc.state.body.setEmbed(1, { ...cat, alt: "pending" });
    a.doc.state.body.insertEmbed(0, "mention", { user: "kim" });
    b.doc.state.body.insert(0, "zz");
    b.doc.state.body.setEmbed(1 + 2, { ...cat, alt: "remote" });
    b.send(); a.sync();
    assert.deepEqual(plain(a.doc.state.body.toDelta()), [
      { insert: { mention: { user: "kim" } } }, { insert: "zza" }, { insert: { image: { ...cat, alt: "pending" } } }, { insert: "b" },
    ]);
    a.send(); a.sync(); b.sync();
    assert.deepEqual(plain(b.doc.state.body.toDelta()), plain(a.doc.state.body.toDelta()));

    let transformed = 0;
    a.doc.on("transform", () => { transformed++; });
    a.doc.state.body.setEmbed(4, { ...cat, alt: "drop" });
    a.send(); a.sync();
    assert.deepEqual(plain(a.doc.state.body.embedAt(4)), { image: { ...cat, alt: "pending" } });
    assert.equal(transformed, 1);
  });
});
