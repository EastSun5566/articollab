import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createClient, createUndoManager, decodeClientBatch, defineDocument, map, PayloadValidationError, type ServerDocument,
} from "@articollab/core";
import { testRules } from "@articollab/core/testing";
import { checks, resolveNames } from "../policy.ts";
import { createTreeServer } from "../server.ts";
import {
  actions, childrenOf, describeEdit, pathOf, ROOT, Tree, uniqueName, type Kind, type Shape, type State,
} from "../tree.js";

/** Explicit, ordered delivery: tests decide when each writer sends and receives. */
function network(server: ServerDocument<Shape> = createTreeServer()) {
  function writer() {
    let sent = 0, created = 0;
    const notices: string[] = [];
    const clientId = server.openClient();
    const doc = createClient(Tree, { clientId, snapshot: server.snapshot(), onBatch() {} });
    doc.on("transform", (event) => { notices.push(...describeEdit(event)); });
    return {
      doc, notices, history: createUndoManager(doc, { captureTimeout: 0 }),
      create(parent: string, kind: Kind, name: string, id = `${clientId}-${++created}`) {
        doc.act(actions.createNode, { id, parent, kind, name });
        return id;
      },
      move: (id: string, parent: string) => doc.act(actions.moveNode, { id, parent }),
      rename: (id: string, name: string) => doc.act(actions.renameNode, { id, name }),
      remove: (id: string) => doc.act(actions.deleteNode, { id }),
      /** Sends every unsent batch. */
      send() {
        for (const batch of doc.checkpoint().pendingBatches) if (batch.seq > sent) { sent = batch.seq; server.receive(batch); }
      },
      /** Receives every commit it has not seen yet. */
      receive() {
        for (const commit of server.commitsSince(doc.checkpoint().snapshot.serverSeq)!) doc.receive(commit);
      },
      paths: () => allPaths(doc.state),
    };
  }
  /**
   * Sends the writers' edits in this order, until none has more to send. Then all have the same
   * tree, every node can be reached and no folder has a name twice.
   */
  function sync(...writers: ReturnType<typeof writer>[]) {
    do {
      for (const each of writers) each.send();
      for (const each of writers) each.receive();
    } while (writers.some(({ doc }) => doc.checkpoint().pendingBatches.length > 0));
    const { nodes } = server.snapshot().data;
    for (const { doc, paths } of writers) {
      assert.deepEqual(doc.state.nodes.toObject(), nodes);
      assert.equal(paths().length, Object.keys(nodes).length, "every node can be reached from the root");
      assert.equal(new Set(paths().map((path) => path.replace(/\/$/, ""))).size, paths().length, "no name twice in a folder");
    }
  }
  return { server, writer, sync };
}

/** Every node as "folder/" or "file" paths, depth first in display order. */
function allPaths(state: State): string[] {
  const visit = (folder: string): string[] => childrenOf(state, folder).flatMap((id) =>
    [pathOf(state, id)! + (state.nodes.get(id)?.kind === "folder" ? "/" : ""), ...visit(id)]);
  return visit(ROOT);
}

const SEEDED = ["docs/", "docs/notes.md", "src/", "src/index.ts", "README.md"];

describe("Folder tree actions", () => {
  it("lists folders first, then names in natural order, and builds paths", () => {
    const n = network(), w = n.writer();
    assert.deepEqual(w.paths(), SEEDED);
    for (const name of ["file10.txt", "file2.txt", "a"]) w.create(ROOT, "file", name);
    w.create(ROOT, "folder", "zeta");
    assert.deepEqual(childrenOf(w.doc.state, ROOT).map((id) => w.doc.state.nodes.get(id)?.name),
      ["docs", "src", "zeta", "a", "file2.txt", "file10.txt", "README.md"]);
    assert.equal(pathOf(w.doc.state, "seed-notes"), "docs/notes.md");
    assert.equal(pathOf(w.doc.state, "missing"), undefined);
  });

  it("makes names unique within the length limit, without splitting a character", () => {
    assert.equal(uniqueName(new Set(["notes.md", "notes (2).md"]), "notes.md"), "notes (3).md");
    assert.equal(uniqueName(new Set([".env"]), ".env"), ".env (2)");
    assert.equal(uniqueName(new Set(), "x"), "x");
    const long = "n".repeat(97) + ".md";
    assert.equal(uniqueName(new Set([long]), long), "n".repeat(93) + " (2).md");
    const longExtension = "a." + "e".repeat(98);
    assert.equal(uniqueName(new Set([longExtension]), longExtension), "a." + "e".repeat(94) + " (2)");
    // When not even the first character fits before the extension, the whole name is shortened.
    const tight = "😀." + "e".repeat(94);
    assert.equal(uniqueName(new Set([tight]), tight), "😀." + "e".repeat(93) + " (2)");
    const emoji = "x" + "😀".repeat(49) + ".md";
    assert.equal(uniqueName(new Set([emoji]), emoji), "x" + "😀".repeat(46) + " (2).md");
  });

  it("refuses what the page itself can tell is wrong, and sends nothing", async () => {
    const n = network(), w = n.writer();
    for (const name of ["", " padded ", "a/b", "x".repeat(101)]) {
      assert.throws(() => w.create(ROOT, "file", name), PayloadValidationError);
      assert.throws(() => w.rename("seed-notes", name), PayloadValidationError);
    }
    const code = async ({ settled }: ReturnType<typeof w.move>) => (await settled)?.reason?.code;
    assert.equal(await code(w.move("seed-docs", "seed-docs")), "insideItself");
    assert.equal(await code(w.move("seed-docs", "seed-index")), "folderGone", "files hold nothing");
    assert.equal(await code(w.move("missing", ROOT)), "nodeGone");
    assert.equal(await code(w.rename("missing", "x")), "nodeGone");
    assert.equal(await code(w.doc.act(actions.createNode, { id: "x", parent: "missing", kind: "file", name: "x" })), "folderGone");
    assert.equal(await code(w.doc.act(actions.createNode, { id: "seed-docs", parent: ROOT, kind: "file", name: "x" })), "nodeExists");
    w.move("seed-docs", ROOT);
    w.rename("seed-docs", "docs");
    w.remove("missing");
    assert.deepEqual(w.doc.checkpoint().pendingBatches, []);
    const sub = w.create("seed-docs", "folder", "sub");
    assert.equal(await code(w.move("seed-docs", sub)), "insideItself");
    w.create(ROOT, "file", "README.md");
    assert.ok(w.paths().includes("README (2).md"), "a taken name gets a number on the page too");
  });

  it("moves a folder by writing that folder alone", () => {
    const n = network(), w = n.writer();
    w.move("seed-docs", "seed-src");
    assert.deepEqual(w.doc.checkpoint().pendingBatches[0]!.operations,
      [{ type: "map/update", path: "nodes", key: "seed-docs", fields: { parent: "seed-src" } }]);
    n.sync(w);
    assert.deepEqual(w.paths(), ["src/", "src/docs/", "src/docs/notes.md", "src/index.ts", "README.md"]);
  });
});

describe("Folder tree under concurrent edits", () => {
  it("never lets two moves make a cycle: the later one is refused and its writer told", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.move("seed-docs", "seed-src");
    b.move("seed-src", "seed-docs");
    n.sync(a, b);
    assert.deepEqual(a.paths(), ["src/", "src/docs/", "src/docs/notes.md", "src/index.ts", "README.md"]);
    assert.deepEqual([a.notices, b.notices], [[], ["Not moved: “src”. A folder cannot go inside itself."]]);
  });

  it("refuses edits of what another writer deleted first, leaving no orphan", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.remove("seed-docs");
    b.create("seed-docs", "file", "draft.md");
    b.move("seed-readme", "seed-docs");
    b.rename("seed-notes", "late.md");
    b.move("seed-notes", ROOT);
    b.remove("seed-docs");
    n.sync(a, b);
    assert.deepEqual(a.paths(), ["src/", "src/index.ts", "README.md"]);
    assert.deepEqual([a.notices, b.notices], [[], [
      "Not created: “draft.md”. The folder was deleted.", "Not moved: “README.md”. The folder was deleted.",
      "Not renamed: “late.md”. Another writer deleted it.", "Not moved. Another writer deleted it.",
    ]]);
  });

  it("deletes what another writer put in a folder first, along with the folder", () => {
    const n = network(), a = n.writer(), b = n.writer();
    b.move("seed-readme", "seed-docs");
    b.create("seed-docs", "file", "new.md");
    a.remove("seed-docs"); // A has not seen B's edits.
    n.sync(b, a);
    assert.deepEqual(a.paths(), ["src/", "src/index.ts"]);
    assert.deepEqual([a.notices, b.notices], [[], []], "the deleter asked for the folder to go");
  });

  it("numbers a create, rename or move whose name is taken where it lands", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.create(ROOT, "file", "todo.md");
    a.create("seed-docs", "file", "plan.md");
    b.create(ROOT, "file", "todo.md");
    b.rename("seed-index", "plan.md");
    b.move("seed-index", "seed-docs");
    b.rename("seed-readme", "todo.md"); // B's page has numbered this one itself.
    n.sync(a, b);
    assert.deepEqual(a.paths(), ["docs/", "docs/notes.md", "docs/plan (2).md", "docs/plan.md", "src/",
      "todo (2).md", "todo (3).md", "todo.md"]);
    assert.deepEqual(b.notices, ["Renamed to “todo (2).md”: the name was taken.", "Renamed to “plan (2).md”: the name was taken.",
      "Renamed to “todo (3).md”: the name was taken."]);
  });

  it("says nothing when a name the page had numbered is free on the server", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.remove("seed-readme");
    const id = b.create(ROOT, "file", "README.md");
    assert.equal(pathOf(b.doc.state, id), "README (2).md");
    n.sync(a, b);
    assert.deepEqual([pathOf(b.doc.state, id), b.notices], ["README.md", []]);
  });

  it("applies a rename and a concurrent move to the same node, in either order", () => {
    for (const first of [0, 1]) {
      const n = network(), a = n.writer(), b = n.writer();
      a.move("seed-notes", "seed-src");
      b.rename("seed-notes", "log.md");
      n.sync(...(first === 0 ? [a, b] : [b, a]));
      assert.equal(pathOf(a.doc.state, "seed-notes"), "src/log.md");
      assert.deepEqual([a.notices, b.notices], [[], []]);
    }
  });
});

describe("Server policy", () => {
  it("refuses a page that skips the actions and the schemas", () => {
    const n = network();
    const Unchecked = defineDocument({ nodes: map<{ parent: string; kind: string; name: string }>() });
    const attempt = (edit: (nodes: ReturnType<typeof createClient<typeof Unchecked.definition>>["state"]["nodes"]) => void) => {
      const rogue = createClient(Unchecked, { clientId: n.server.openClient(), snapshot: n.server.snapshot(), onBatch() {} });
      rogue.transact(() => { edit(rogue.state.nodes); });
      return n.server.receive(decodeClientBatch(Tree, JSON.parse(JSON.stringify(rogue.checkpoint().pendingBatches[0])))).commit.reason?.code;
    };
    const before = n.server.snapshot().data;
    const file = { kind: "file", name: "x" }, folder = { kind: "folder", name: "x" };
    assert.throws(() => attempt((nodes) => { nodes.set("x", { ...file, parent: ROOT, name: "a/b" }); }), PayloadValidationError);
    assert.equal(attempt((nodes) => { nodes.set("x", { ...file, parent: "missing" }); }), "folderGone");
    assert.equal(attempt((nodes) => { nodes.set("x", { ...file, parent: "seed-readme" }); }), "folderGone");
    assert.equal(attempt((nodes) => { nodes.update("seed-docs", { parent: "seed-docs" }); }), "insideItself");
    assert.equal(attempt((nodes) => {
      nodes.update("seed-docs", { parent: "x" }); // Leads into the cycle without being in it.
      nodes.set("x", { ...folder, parent: "y" }); nodes.set("y", { ...folder, parent: "x" });
    }), "insideItself");
    assert.equal(attempt((nodes) => { nodes.set(ROOT, { ...folder, parent: ROOT }); }), "insideItself", "the root is no node");
    assert.equal(attempt((nodes) => { nodes.delete("seed-docs"); }), "folderNotEmpty");
    assert.equal(attempt((nodes) => { nodes.update("seed-docs", { kind: "file" }); }), "folderNotEmpty");
    assert.deepEqual(n.server.snapshot().data, before);
  });

  it("numbers names in a plain edit against the folder and the edit itself", () => {
    const n = network(), a = n.writer(), { nodes } = a.doc.state;
    a.doc.transact(() => {
      nodes.set("one", { parent: "seed-docs", kind: "file", name: "notes.md" });
      nodes.set("two", { parent: "seed-docs", kind: "file", name: "notes.md" });
      nodes.update("seed-readme", { name: "src" });
      nodes.update("seed-src", { name: "lib" }); // Frees "src".
      nodes.update("seed-notes", { kind: "file" }); // Keeps the name it has.
    });
    n.sync(a);
    assert.deepEqual(a.paths(), ["docs/", "docs/notes (2).md", "docs/notes (3).md", "docs/notes.md", "lib/", "lib/index.ts", "src"]);
    assert.equal(pathOf(a.doc.state, "seed-notes"), "docs/notes.md");
  });
});

describe("Undo in the tree", () => {
  it("brings back a deleted folder with everything in it, numbered if its name was taken since", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const lib = a.create("seed-src", "folder", "lib");
    a.create(lib, "file", "util.ts");
    a.remove("seed-src");
    n.sync(a, b);
    assert.deepEqual(b.paths(), ["docs/", "docs/notes.md", "README.md"]);
    b.create(ROOT, "folder", "src");
    b.send();
    assert.ok(a.history.undo(), "before A hears of B's folder");
    n.sync(a, b);
    assert.deepEqual(a.paths(), ["docs/", "docs/notes.md", "src/", "src (2)/", "src (2)/lib/", "src (2)/lib/util.ts",
      "src (2)/index.ts", "README.md"]);
    assert.deepEqual(a.notices, ["Renamed to “src (2)”: the name was taken."]);
  });

  it("leaves a node that another writer moved, and refuses to undo a folder others have filled", () => {
    const n = network(), a = n.writer(), b = n.writer();
    const folder = a.create(ROOT, "folder", "new"), draft = a.create("seed-docs", "file", "draft.md");
    n.sync(a, b);
    b.move(draft, folder);
    n.sync(b, a);
    assert.ok(a.history.undo(), "the draft is no longer where A put it, so this takes the folder");
    n.sync(a, b);
    assert.equal(pathOf(b.doc.state, draft), "new/draft.md");
    assert.deepEqual(a.notices, ["Not undone: “new”. Another writer put something in the folder."]);
  });

  it("tells a writer whose undo has nowhere to go", () => {
    const n = network(), a = n.writer(), b = n.writer();
    a.rename("seed-notes", "log.md");
    a.move("seed-readme", "seed-src");
    a.remove("seed-index");
    n.sync(a, b);
    b.remove("seed-src");
    b.remove("seed-docs");
    b.send();
    for (let step = 0; step < 3; step++) assert.ok(a.history.undo(), "before A hears of B's edits");
    n.sync(a, b);
    assert.deepEqual(a.notices, ["Not undone: “index.ts”. The folder was deleted.",
      "Not undone. Another writer deleted it.", "Not undone. Another writer deleted it."]);
    assert.deepEqual(a.paths(), []);
  });

  it("keeps the tree valid whatever three writers do offline", () => {
    let undone = 0, edits = 0;
    for (let seed = 1; seed <= 150; seed++) {
      let state = seed;
      const pick = (below: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) % below; };
      const n = network(), writers = [n.writer(), n.writer(), n.writer()];
      for (let step = 0; step < 60; step++) {
        const w = writers[pick(3)]!, ids = [...w.doc.state.nodes.keys()];
        const id = ids[pick(ids.length || 1)] ?? "seed-docs", folder = pick(4) === 0 ? ROOT : ids[pick(ids.length || 1)] ?? ROOT;
        const name = `n${pick(4)}`, kind = pick(12);
        if (kind < 3) w.create(folder, pick(3) === 0 ? "file" : "folder", name);
        else if (kind < 6) w.move(id, folder);
        else if (kind < 7) w.rename(id, name);
        else if (kind < 8) w.remove(id);
        else if (kind < 10) { if (pick(4) === 0 ? w.history.redo() : w.history.undo()) undone++; }
        else if (kind < 11) w.send();
        else w.receive();
        // Its page can show a cycle or an orphan for a moment, and must not hang on one.
        w.paths();
        pathOf(w.doc.state, id);
        edits++;
      }
      n.sync(...writers);
    }
    assert.ok(undone > 500, `${undone} undone of ${edits}`);
  });
});

it("keeps a tree with names of their own, whatever writers send", () => {
  const { actions: made, reasons } = testRules(Tree, {
    server: { actions, checks, resolve: resolveNames },
    start(state) {
      state.nodes.set("docs", { parent: ROOT, kind: "folder", name: "docs" });
      state.nodes.set("img", { parent: "docs", kind: "folder", name: "img" });
      state.nodes.set("logo", { parent: "img", kind: "file", name: "logo.svg" });
    },
    args: {
      createNode: [{ id: "new", parent: "docs", kind: "file", name: "logo.svg" }],
      moveNode: [{ id: "logo", parent: "docs" }],
      renameNode: [{ id: "logo", name: "img" }],
      deleteNode: [{ id: "img" }],
    },
    rules: {
      reachesRoot({ after }) {
        for (const id of after.nodes.keys()) assert.notEqual(pathOf(after, id), undefined, id);
      },
      onlyFoldersHoldNodes({ after }) {
        for (const { parent } of after.nodes.values()) assert.ok(parent === ROOT || after.nodes.get(parent)?.kind === "folder", parent);
      },
      ownNames({ after }) {
        const names = [...after.nodes.values()].map(({ parent, name }) => `${parent}/${name}`);
        assert.equal(new Set(names).size, names.length, names.join(", "));
      },
    },
  });
  // The random edits got as far as every action and check.
  for (const name of Object.keys(actions)) assert.ok((made[name] ?? 0) > 0, name);
  for (const name of Object.keys(checks)) assert.ok((reasons[name] ?? 0) > 0, name);
});
