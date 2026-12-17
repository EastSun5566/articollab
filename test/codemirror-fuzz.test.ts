import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Window } from "happy-dom";

import { createClient, createServer, defineDocument, text, type ClientBatch, type DocumentOperation } from "@articollab/core";

// A DOM for @codemirror/view: it reads it when it is first imported.
const window = new Window();
Object.assign(globalThis, {
  window, document: window.document, MutationObserver: window.MutationObserver,
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => { callback(Date.now()); }, 0),
  cancelAnimationFrame: clearTimeout,
});
const { EditorView } = await import("@codemirror/view");
const { selectionIndices, textFormatting, textSync } = await import("@articollab/codemirror");

const Note = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {} },
    embeds: { image: {} },
  }),
});
type Batch = ClientBatch<DocumentOperation<typeof Note.definition>>;
type Body = ReturnType<typeof createClient<typeof Note.definition>>["state"]["body"];

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** The formatting the editor should keep for a Text, computed from its delta and paragraphs. */
function expected(body: Body) {
  const marks: { from: number; to: number; attributes: unknown }[] = [];
  const embeds: { from: number; embed: unknown }[] = [];
  let offset = 0;
  for (const { insert, attributes } of body.toDelta()) {
    const length = typeof insert === "string" ? insert.length : 1;
    if (typeof insert !== "string") embeds.push({ from: offset, embed: insert });
    if (attributes !== undefined && Object.keys(attributes).length !== 0) {
      const last = marks.at(-1);
      if (last !== undefined && last.to === offset && JSON.stringify(last.attributes) === JSON.stringify(attributes)) last.to += length;
      else marks.push({ from: offset, to: offset + length, attributes });
    }
    offset += length;
  }
  const elements = Array.from(body);
  const lines = body.blocks().filter(({ attributes }) => Object.keys(attributes).length !== 0)
    .map(({ index, attributes }) => ({ from: elements.slice(0, index).join("").length, attributes }));
  return JSON.parse(JSON.stringify({ marks, lines, embeds })) as unknown;
}

const views: InstanceType<typeof EditorView>[] = [];
after(() => { for (const view of views) view.destroy(); });

/**
 * Two writers edit at random, each in a CodeMirror editor: typed text at UTF-16 offsets (sometimes
 * inside a surrogate pair), formatting and embeds through the Text, compositions that confirm or
 * cancel while the other writer's changes arrive, whole lines moved as a drop or a move-line command
 * writes them, which the server follows with `followMoves()`, text dragged within lines when `drops`
 * is set, and random delivery. After every step outside a composition the editor shows its Text
 * and the Text's formatting; at the end both converge.
 */
async function run(seed: number, steps: number, drops = false) {
  let state = seed >>> 0;
  const pick = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const server = createServer(Note, { resolve: ({ batch, concurrent }) => concurrent?.followMoves("body", batch.operations) ?? batch.operations });
  const outbox: Batch[] = [];
  const writers = [0, 1].map((index) => {
    let produced = 0;
    const doc = createClient(Note, { clientId: server.openClient(), onBatch(batch) { produced++; outbox.push(batch); } });
    const unsent: string[] = [];
    const errors: unknown[] = [];
    const parent = window.document.createElement("div");
    window.document.body.append(parent);
    const view = new EditorView({
      doc: "",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's HTMLElement.
      parent: parent as unknown as HTMLElement,
      extensions: [textSync(doc, "body", { onUnsentComposition(draft) { unsent.push(draft); }, onError(error) { errors.push(error); } })],
    });
    views.push(view);
    let seen = 0;
    const own = () => outbox.filter((batch) => batch.clientId === doc.checkpoint().clientId);
    return {
      index, doc, view, unsent, errors, composition: undefined as { at: number; end: number; batches: number } | undefined,
      send() { for (const batch of own()) { outbox.splice(outbox.indexOf(batch), 1); server.receive(batch); } },
      receive() { for (const commit of server.commitsSince(seen) ?? []) { doc.receive(commit); seen = commit.serverSeq; } },
      get made() { return produced; },
    };
  });
  const trace: string[] = [];
  const context = () => `seed ${seed}: ${trace.slice(-8).join(" | ")}`;
  const event = (writer: (typeof writers)[number], type: string, init: Record<string, unknown> = {}) => {
    const Event = type.startsWith("composition") ? window.CompositionEvent : window.KeyboardEvent;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- happy-dom implements the DOM's events.
    writer.view.contentDOM.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, ...init }) as unknown as Event);
  };
  const check = (writer: (typeof writers)[number]) => {
    // No edit turns an embed into a plain U+FFFC character.
    Array.from(writer.doc.state.body).forEach((element, index) => {
      if (element === "\ufffc") assert.notEqual(writer.doc.state.body.embedAt(index), undefined, `plain U+FFFC at ${index}: ${context()}`);
    });
    assert.equal(writer.view.state.doc.toString(), writer.doc.state.body.toString(), context());
    assert.deepEqual(JSON.parse(JSON.stringify(textFormatting(writer.view.state))), expected(writer.doc.state.body), context());
    assert.deepEqual(writer.errors, [], context());
  };
  const candidate = (writer: (typeof writers)[number]) => {
    const composition = writer.composition!;
    const insert = ["ㄏ", "ㄏㄠ", "好", "你好", "😀"][pick(5)]!;
    trace.push(`candidate ${insert}`);
    writer.view.dispatch({ changes: { from: composition.at, to: composition.end, insert }, userEvent: "input.type.compose",
      selection: { anchor: composition.at + insert.length } });
    composition.end = composition.at + insert.length;
  };
  const values = ["a", "bc", "😀", " ", "x\ny", "\n", "中", "é"];
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(2)]!;
    if (writer.composition !== undefined) {
      const action = pick(6);
      if (action <= 1) candidate(writer);
      else if (action === 2) {
        const cancel = pick(4) === 0;
        trace.push(cancel ? "cancel" : "confirm");
        const batches = writer.composition.batches;
        writer.composition = undefined;
        if (cancel) event(writer, "keydown", { key: "Escape" });
        event(writer, "compositionend");
        await settle();
        if (cancel) assert.equal(writer.made, batches, context());
        check(writer);
      } else if (pick(2) === 0) writer.send(); else writer.receive();
      if (writer.composition !== undefined) assert.equal(writer.made, writer.composition.batches, `nothing is written while composing: ${context()}`);
      continue;
    }
    const length = writer.view.state.doc.length;
    const from = pick(length + 1), to = pick(3) === 0 ? Math.min(length, from + pick(5)) : from;
    writer.view.dispatch({ selection: { anchor: from, head: to } });
    const body = writer.doc.state.body;
    const action = pick(9);
    if (action <= 1) {
      const insert = values[pick(values.length)]!;
      trace.push(`${step}/${writer.index} type ${JSON.stringify(insert)} at ${from}-${to}`);
      writer.view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    } else if (action === 2) {
      trace.push(`${step}/${writer.index} delete ${from}-${to}`);
      writer.view.dispatch({ changes: { from: Math.max(0, from - 1), to: Math.max(to, from) } });
    } else if (action === 3) {
      const indices = selectionIndices(writer.view.state)!;
      const [key, value] = ([["bold", true], ["italic", true], ["link", "https://example.com"]] as const)[pick(3)]!;
      const count = Math.max(indices.end - indices.start, Math.min(2, body.length - indices.start));
      trace.push(`${step}/${writer.index} ${key} ${indices.start}+${count}`);
      if (count > 0) body.format(indices.start, count, key, pick(3) === 0 ? null : value);
    } else if (action === 4) {
      const { start, end } = selectionIndices(writer.view.state)!;
      const heading = pick(2) === 0;
      trace.push(`${step}/${writer.index} ${heading ? "heading" : "list"} ${start}-${end}`);
      if (heading) body.formatBlocks(start, end - start, "heading", pick(3) === 0 ? null : 1 + pick(2));
      else body.formatBlocks(start, end - start, "list", pick(3) === 0 ? null : "bullet");
    } else if (action === 5) {
      const { start } = selectionIndices(writer.view.state)!;
      trace.push(`${step}/${writer.index} image at ${start}`);
      body.insertEmbed(start, "image", `https://example.com/${step}.png`);
    } else if (action === 6) {
      // An input method composes over the selection.
      const { from: at, to: end } = writer.view.state.selection.main;
      trace.push(`${step}/${writer.index} compose ${at}-${end}`);
      // The candidates replace the range; the caret starts at it, since happy-dom's selection across lines misleads CodeMirror's DOM reading.
      writer.view.dispatch({ selection: { anchor: at } });
      event(writer, "compositionstart");
      writer.composition = { at, end, batches: writer.made };
      candidate(writer);
      continue;
    } else if (action === 7 && drops && pick(2) === 0 && writer.view.state.doc.length >= 2) {
      // As a drop writes text dragged within the editor, which never starts or ends inside a surrogate pair.
      const doc = writer.view.state.doc;
      const start = pick(doc.length), end = start + 1 + pick(Math.min(6, doc.length - start));
      const spots = Array.from({ length: doc.length + 1 }, (_, index) => index).filter((index) => index < start || index > end);
      const at = spots[pick(spots.length)];
      const splits = (offset: number) => offset > 0 && offset < doc.length && /[\udc00-\udfff]/u.test(doc.sliceString(offset, offset + 1));
      if (at === undefined || [start, end, at].some(splits)) continue;
      trace.push(`${step}/${writer.index} drop ${start}-${end} at ${at}`);
      const changes = writer.view.state.changes([{ from: start, to: end }, { from: at, insert: doc.sliceString(start, end) }]);
      writer.view.dispatch({ changes, selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) }, userEvent: "move.drop" });
    } else if (action === 7 && writer.view.state.doc.lines >= 2) {
      // Lines start to start + count - 1 go before line target, or to the end.
      const doc = writer.view.state.doc, total = doc.lines;
      const start = 1 + pick(total), count = 1 + pick(Math.min(2, total - start + 1));
      const targets = Array.from({ length: total + 1 }, (_, index) => index + 1).filter((line) => line < start || line > start + count);
      if (targets.length === 0) continue;
      const target = targets[pick(targets.length)]!;
      const moved = doc.sliceString(doc.line(start).from, doc.line(start + count - 1).to);
      trace.push(`${step}/${writer.index} move lines ${start}+${count} to ${target}`);
      if (start + count - 1 < total && target <= total) {
        // As a drop writes it: the lines with their line break, put at the start of another line.
        const changes = writer.view.state.changes([
          { from: doc.line(start).from, to: doc.line(start + count).from }, { from: doc.line(target).from, insert: moved + "\n" },
        ]);
        const at = doc.line(target).from;
        writer.view.dispatch({ changes, selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) }, userEvent: "move.drop" });
      } else {
        // As a move-line command writes it: the lines between change places, the cursor in the moved ones.
        const lines = Array.from({ length: total }, (_, index) => doc.line(index + 1).text);
        const block = lines.splice(start - 1, count);
        const before = target > start ? target - 1 - count : target - 1;
        lines.splice(before, 0, ...block);
        const head = Math.min(start, target), tail = Math.max(start + count, target) - 1;
        const first = doc.line(head).from, last = doc.line(tail).to;
        const insert = lines.slice(head - 1, tail).join("\n");
        const cursor = first + lines.slice(head - 1, before).reduce((sum, line) => sum + line.length + 1, 0);
        writer.view.dispatch({ changes: { from: first, to: last, insert }, selection: { anchor: cursor }, userEvent: "move.line" });
      }
    } else if (pick(2) === 0) { trace.push(`${step}/${writer.index} send`); writer.send(); }
    else { trace.push(`${step}/${writer.index} receive`); writer.receive(); }
    await settle();
    for (const each of writers) if (each.composition === undefined) check(each);
  }
  for (const writer of writers) {
    if (writer.composition === undefined) continue;
    writer.composition = undefined;
    event(writer, "compositionend");
  }
  await settle();
  for (const writer of writers) writer.send();
  for (const writer of writers) writer.receive();
  await settle();
  const [a, b] = writers;
  check(a!);
  check(b!);
  assert.equal(a!.view.state.doc.toString(), b!.view.state.doc.toString(), `seed ${seed}`);
  assert.deepEqual(textFormatting(a!.view.state), textFormatting(b!.view.state), `seed ${seed}`);
}

// More seeds locally with CODEMIRROR_FUZZ_SEEDS=300. Seed 3 marks typing the server placed in the
// writer's own copy. Seeds 128, 272, 545 and 557 move a line past lines with the same text, with
// formatting or images in them.
const count = Number(process.env.CODEMIRROR_FUZZ_SEEDS ?? 0);
const seeds = count > 0 ? Array.from({ length: count }, (_, index) => index + 1) : [1, 3, 7, 42, 128, 272, 545, 557, 2026];

describe("CodeMirror sync under random edits", () => {
  for (const seed of seeds) it(`shows the Text and its formatting and converges for seed ${seed}`, async () => { await run(seed, 300); });
  for (const seed of seeds) {
    it(`keeps the formatting of text dragged within lines for seed ${seed}`, async () => { await run(seed, 300, true); });
  }
});
