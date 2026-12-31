import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { ClientBatch, ClientDocument, DocumentOperation } from "@articollab/core";
import { Window } from "happy-dom";
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { EditorState, TextSelection } from "prosemirror-state";

type Api = typeof import("@articollab/core");
type ProseMirrorApi = typeof import("@articollab/prosemirror");

export interface ProseMirrorResult {
  readonly size: number;
  readonly scenario: "local-keystroke" | "remote-keystroke";
  readonly unit: "ms/op";
  readonly samples: readonly number[];
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

const pasteFixtures = ["tail-deletion", "scattered-deletions"] as const;

export function fragmentedPasteSettings(smoke: boolean) {
  return smoke ? { sizes: [32], samples: 3, warmups: 1 } : { sizes: [2_048, 8_192], samples: 5, warmups: 1 };
}

export function prosemirrorSettings(smoke: boolean) {
  return smoke ? { sizes: [500], keystrokes: 5, warmups: 1 } : { sizes: [5_000, 50_000], keystrokes: 50, warmups: 10 };
}

function summarize(size: number, scenario: ProseMirrorResult["scenario"], samples: number[]): ProseMirrorResult {
  const sorted = samples.toSorted((a, b) => a - b);
  return { size, scenario, unit: "ms/op", samples, median: sorted[Math.floor(sorted.length / 2)]!, min: sorted[0]!, max: sorted.at(-1)! };
}

async function editorSetup() {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document });
  const { EditorView } = await import("prosemirror-view");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The built entrypoints of the sources typed here.
  const api = await import(import.meta.resolve("@articollab/core")) as Api;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- As above.
  const prosemirror = await import(import.meta.resolve("@articollab/prosemirror")) as ProseMirrorApi;
  const schema = new Schema({ nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block"), marks: basic.spec.marks });
  const Note = api.defineDocument({
    body: api.text({ marks: { bold: { expand: "after" }, italic: { expand: "after" }, code: { expand: "after" }, link: { expand: "none" } },
      blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} } }),
  });
  const editor = (doc: ClientDocument<typeof Note.definition>, fromText = false) => {
    const initialDoc = fromText ? prosemirror.textToDoc(doc.state.body, schema, prosemirror.basicMapping) : undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
    return new EditorView(window.document.createElement("div") as unknown as HTMLElement, {
      state: EditorState.create({
        schema,
        ...(initialDoc === undefined ? {} : { doc: initialDoc }),
        plugins: [prosemirror.textSync(doc, "body")],
      }),
    });
  };
  return { api, Note, editor };
}

/**
 * Two writers with ProseMirror editors on one Text of about `size` characters, in paragraphs of
 * about 100 with every tenth a heading. Measures a keystroke in the middle: the local transaction
 * with its write to the Text, and the other writer receiving it into its editor.
 */
export async function prosemirrorBench(smoke: boolean): Promise<ProseMirrorResult[]> {
  const { api, Note, editor } = await editorSetup();
  const config = prosemirrorSettings(smoke);
  const results: ProseMirrorResult[] = [];
  for (const size of config.sizes) {
    const server = api.createServer(Note);
    const writer = () => {
      const doc = api.createClient(Note, { clientId: server.openClient(), onBatch: (batch) => { server.receive(batch); } });
      const view = editor(doc);
      let seen = 0;
      return { doc, view, receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } } };
    };
    const a = writer(), b = writer();
    const paragraph = "lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore";
    const lines = Math.max(1, Math.round(size / (paragraph.length + 1)));
    a.doc.transact(() => {
      a.doc.state.body.insert(0, Array.from({ length: lines }, () => paragraph).join("\n"));
      for (let line = 0; line < lines; line += 10) a.doc.state.body.formatBlocks(line * (paragraph.length + 1), 0, "heading", 2);
    });
    b.receive();
    assert.equal(b.view.state.doc.childCount, lines);
    const middle = Math.floor(a.view.state.doc.content.size / 2);
    a.view.dispatch(a.view.state.tr.setSelection(TextSelection.near(a.view.state.doc.resolve(middle))));
    const local: number[] = [], remote: number[] = [];
    for (let round = 0; round < config.warmups + config.keystrokes; round++) {
      const started = performance.now();
      a.view.dispatch(a.view.state.tr.insertText("x"));
      const typed = performance.now();
      b.receive();
      const received = performance.now();
      if (round >= config.warmups) { local.push(typed - started); remote.push(received - typed); }
    }
    assert.equal(JSON.stringify(a.view.state.doc.toJSON()), JSON.stringify(b.view.state.doc.toJSON()));
    a.view.destroy();
    b.view.destroy();
    results.push(summarize(size, "local-keystroke", local), summarize(size, "remote-keystroke", remote));
  }
  return results;
}

/** Measures one insertion into the original paste in a fresh editor pair per sample. */
export async function fragmentedPasteBench(smoke: boolean) {
  const { api, Note, editor } = await editorSetup();
  const config = fragmentedPasteSettings(smoke);
  const paragraph = "A short line of text.\n";
  const bunchId = JSON.stringify(["client-1", "body", 1]);
  const range = (startCounter: number, count: number, isDeleted: boolean) => ({ bunchId, startCounter, count, isDeleted });

  return config.sizes.flatMap((size) => pasteFixtures.flatMap((fixture) => {
    const value = paragraph.repeat(Math.ceil(size / paragraph.length)).slice(0, size);
    // Both checkpoints represent one paste followed by deletion of half its IDs.
    const checkpoint = api.decodeServerCheckpoint(Note, {
      format: api.SAVED_DATA_FORMAT,
      snapshot: {
        serverSeq: 2,
        data: {
          body: {
            idList: fixture === "tail-deletion"
              ? [range(0, size, false), range(size, size, true)]
              : Array.from({ length: 2 * size }, (_, counter) => range(counter, 1, counter % 2 === 1)),
            value,
          },
        },
      },
      lastClientNumber: 1,
      clients: [],
      history: [],
    });
    const { snapshot } = checkpoint;
    const ranges = snapshot.data.body.idList;
    const deletedIds = ranges.filter(({ isDeleted }) => isDeleted).reduce((sum, { count }) => sum + count, 0);
    const fixtureStats = {
      visibleIds: ranges.reduce((sum, { count }) => sum + count, 0) - deletedIds,
      deletedIds,
      savedRanges: ranges.length,
      bunches: new Set(ranges.map((item) => item.bunchId)).size,
      snapshotSha256: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    };
    const expected = value.slice(0, 1) + "y" + value.slice(1);
    const local: number[] = [];
    const remote: number[] = [];
    for (let round = 0; round < config.warmups + config.samples; round++) {
      const server = api.createServer(Note, { checkpoint, maxHistory: 0 });
      const batches: ClientBatch<DocumentOperation<typeof Note.definition>>[] = [];
      const a = api.createClient(Note, { clientId: server.openClient(), snapshot, onBatch(batch) { batches.push(batch); } });
      const b = api.createClient(Note, { clientId: server.openClient(), snapshot, onBatch() { assert.fail("Peer echoed the commit"); } });
      const aView = editor(a, true);
      const views = [aView];
      try {
        const bView = editor(b, true);
        views.push(bView);
        const transaction = aView.state.tr.insertText("y", 2);
        const localStarted = performance.now();
        aView.dispatch(transaction);
        const localMs = performance.now() - localStarted;

        assert.equal(batches.length, 1);
        const batch = batches[0]!;
        assert.deepEqual(batch.operations.map(({ type }) => type), ["text/insert"]);
        const { commit } = server.receive(batch);
        assert.equal(commit.serverSeq, snapshot.serverSeq + 1);

        const remoteStarted = performance.now();
        b.receive(commit);
        const remoteMs = performance.now() - remoteStarted;

        a.receive(commit);
        assert.equal(batches.length, 1);
        assert.equal(server.snapshot().data.body.value, expected);
        for (const [doc, view] of [[a, aView], [b, bView]] as const) {
          assert.equal(view.state.doc.textBetween(0, view.state.doc.content.size, "\n"), expected);
          assert.equal(doc.state.body.toString(), expected);
          const saved = doc.checkpoint();
          assert.equal(saved.snapshot.serverSeq, commit.serverSeq);
          assert.equal(saved.pendingBatches.length, 0);
          assert.equal(doc.replayConflict, null);
        }
        if (round >= config.warmups) {
          local.push(localMs);
          remote.push(remoteMs);
        }
      } finally {
        for (const view of views) view.destroy();
      }
    }

    return [summarize(size, "local-keystroke", local), summarize(size, "remote-keystroke", remote)]
      .map((result) => ({ ...result, fixture, fixtureStats }));
  }));
}
