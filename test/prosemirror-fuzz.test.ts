import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import type { Node, Schema } from "prosemirror-model";
import { EditorState, NodeSelection, Selection, TextSelection, type Command } from "prosemirror-state";

import { selectionCursors, textToDoc, type TextMapping } from "@articollab/prosemirror";
import { followMovesSafely, json, network, ruleMapping, taskSchema } from "./prosemirror-helpers.ts";
import { fuzzSeeds, seededRandom } from "./random.ts";

// Loaded after the helpers set up a DOM.
const { getSchema } = await import("@tiptap/core");
const { StarterKit } = await import("@tiptap/starter-kit");
const { Image } = await import("@tiptap/extension-image");
const { TaskItem, TaskList } = await import("@tiptap/extension-list");
const { starterKitMapping, taskListMapping } = await import("@articollab/tiptap");

/** An editor schema with its mapping, and the commands a writer runs at random. */
interface Variant { readonly schema: Schema; readonly mapping: TextMapping; readonly commands: readonly (readonly [string, Command])[] }

let images = 0;

/** The commands for a schema whose nodes and marks have these names. */
function variant(schema: Schema, mapping: TextMapping, names: {
  item: string; bullets: string; numbers: string; code: string; quote: string; br: string; strong: string; em: string; hr: string;
}, extra: readonly (readonly [string, Command])[] = []): Variant {
  const node = (name: string) => schema.nodes[name]!, mark = (name: string) => schema.marks[name]!;
  const commands: (readonly [string, Command])[] = [
    ["enter", (state, dispatch) => splitListItem(node(names.item))(state, dispatch) || baseKeymap.Enter!(state, dispatch)],
    ["backspace", baseKeymap.Backspace!],
    ["delete", baseKeymap.Delete!],
    ["bold", toggleMark(mark(names.strong))],
    ["italic", toggleMark(mark(names.em))],
    ["code", toggleMark(mark("code"))],
    ["link", toggleMark(mark("link"), { href: "https://example.com" })],
    ["heading", setBlockType(node("heading"), { level: 2 })],
    ["paragraph", setBlockType(node("paragraph"))],
    ["code block", setBlockType(node(names.code))],
    ["bullets", wrapInList(node(names.bullets))],
    ["numbers", wrapInList(node(names.numbers))],
    ["sink", sinkListItem(node(names.item))],
    ["lift item", liftListItem(node(names.item))],
    ["quote", wrapIn(node(names.quote))],
    ["lift", lift],
    // Shift+Enter: a hard break, which starts another line.
    ["hard break", (state, dispatch) => {
      if (!state.selection.$from.parent.type.contentMatch.matchType(node(names.br))) return false;
      dispatch?.(state.tr.replaceSelectionWith(node(names.br).create()).scrollIntoView());
      return true;
    }],
    // An inline image, which the Text holds as an embed.
    ["image", (state, dispatch) => {
      if (!state.selection.$from.parent.type.contentMatch.matchType(node("image"))) return false;
      const src = `https://example.com/${++images}.png`;
      dispatch?.(state.tr.replaceSelectionWith(node("image").create({ src })).scrollIntoView());
      return true;
    }],
    // A horizontal rule, which the Text holds as an embed on a line of its own.
    ["rule", (state, dispatch) => {
      dispatch?.(state.tr.replaceSelectionWith(node(names.hr).create()).scrollIntoView());
      return true;
    }],
    // A new alt text for the first image from the selection on, or else the last one: a new value for its embed.
    ["image alt", (state, dispatch) => {
      const found: { node: Node; position: number }[] = [];
      state.doc.descendants((each, position) => { if (each.type.name === "image") found.push({ node: each, position }); });
      const image = found.find(({ position }) => position >= state.selection.from) ?? found.at(-1);
      if (image === undefined) return false;
      dispatch?.(state.tr.setNodeMarkup(image.position, null, { ...image.node.attrs, alt: `alt ${++images}` }));
      return true;
    }],
    // A drag of the block at the selection's start: past the block at its end, or else to the top or the end.
    ["drag block", (state, dispatch) => {
      const { doc } = state, from = state.selection.$from.index(0), to = state.selection.$to.index(0);
      const target = from < to ? to + 1 : from > to ? to : from === 0 ? doc.childCount : 0;
      if (target === from || target === from + 1) return false;
      const position = (index: number) => { let at = 0; for (let child = 0; child < index; child++) at += doc.child(child).nodeSize; return at; };
      const dragged = doc.child(from);
      // As prosemirror-view drops a dragged node: deleted, put at the drop position, and selected.
      const tr = state.tr.setSelection(NodeSelection.create(doc, position(from)));
      tr.deleteSelection();
      const at = tr.mapping.map(position(target));
      tr.replaceRangeWith(at, at, dragged);
      if (tr.doc.nodeAt(at)?.eq(dragged) === true) tr.setSelection(NodeSelection.create(tr.doc, at));
      dispatch?.(tr.setMeta("uiEvent", "drop"));
      return true;
    }],
    ...extra,
  ];
  return { schema, mapping, commands };
}

/** Task list commands: make one, split, nest and lift its items, and check or uncheck the item at the selection. */
function taskCommands(schema: Schema, list: string, item: string): (readonly [string, Command])[] {
  const type = schema.nodes[item]!;
  return [
    ["tasks", wrapInList(schema.nodes[list]!)],
    ["enter task", splitListItem(type)],
    ["sink task", sinkListItem(type)],
    ["lift task", liftListItem(type)],
    ["check", (state, dispatch) => {
      const { $from } = state.selection;
      for (let depth = $from.depth; depth > 0; depth--) {
        const node = $from.node(depth);
        if (node.type !== type) continue;
        dispatch?.(state.tr.setNodeAttribute($from.before(depth), "checked", node.attrs.checked !== true));
        return true;
      }
      return false;
    }],
  ];
}

const tiptapSchema = getSchema([StarterKit.configure({ undoRedo: false, trailingNode: false }), Image.configure({ inline: true }),
  TaskList, TaskItem.configure({ nested: true })]);
const variants: Record<string, Variant> = {
  ProseMirror: variant(taskSchema, { ...ruleMapping, lists: { ...ruleMapping.lists!, task: { list: "task_list", item: "task_item" } } }, {
    item: "list_item", bullets: "bullet_list", numbers: "ordered_list", code: "code_block", quote: "blockquote", br: "hard_break",
    strong: "strong", em: "em", hr: "horizontal_rule",
  }, taskCommands(taskSchema, "task_list", "task_item")),
  Tiptap: variant(tiptapSchema, {
    ...starterKitMapping, lists: { ...starterKitMapping.lists!, task: taskListMapping },
    embeds: { image: { node: "image" }, rule: { node: "horizontalRule" } },
  }, {
    item: "listItem", bullets: "bulletList", numbers: "orderedList", code: "codeBlock", quote: "blockquote", br: "hardBreak",
    strong: "bold", em: "italic", hr: "horizontalRule",
  }, [
    ...taskCommands(tiptapSchema, "taskList", "taskItem"),
    ["strike", toggleMark(tiptapSchema.marks.strike!)],
    ["underline", toggleMark(tiptapSchema.marks.underline!)],
    ["code block js", setBlockType(tiptapSchema.nodes.codeBlock!, { language: "js" })],
    ["code block py", setBlockType(tiptapSchema.nodes.codeBlock!, { language: "py" })],
  ]),
};

/** An open input method composition: its candidate is at `at` to `end`, and replaced `replaced`. */
type Composition = {
  at: number; end: number; text: string; replaced: string; multiline: boolean; batches: number;
  /** The marks of the replaced text. */
  marks: string[];
  /** Whether commits arrived since it started. */
  received: boolean;
};

const marksIn = (doc: EditorState["doc"], from: number, to: number): string[] => {
  const found: string[] = [];
  doc.nodesBetween(from, to, (node) => { if (node.isInline) found.push(JSON.stringify(node.marks)); });
  return found;
};

const networks: ReturnType<typeof network>[] = [];
afterEach(() => { for (const each of networks.splice(0)) each.destroy(); });

/**
 * Runs `steps` random edits by two writers with random delivery. After every step that is not inside
 * a composition, the editor that was updated in place must equal a full rebuild from its Text, and
 * the writers must converge at the end. Writers also drag blocks, which the server follows with
 * `followMoves()`, and compose: candidates stay local while the other writer's changes arrive, then
 * they confirm or cancel.
 */
function run(seed: number, steps: number, { schema, mapping, commands }: Variant) {
  const pick = seededRandom(seed);
  const made = network(schema, followMovesSafely);
  networks.push(made);
  const writers = [0, 1].map(() => {
    const unsent: string[] = [];
    let batches = 0;
    const writer = made.writer({ mapping, onUnsentComposition(text) { unsent.push(text); } });
    const send = writer.send.bind(writer);
    return Object.assign(writer, {
      unsent, composition: undefined as Composition | undefined,
      get made() { return batches + writer.outbox.length; },
      send() { batches += writer.outbox.length; send(); },
    });
  });
  const trace: string[] = [];
  const context = () => `seed ${seed}: ${trace.slice(-6).join(" | ")}`;
  /** The editor, updated in place, equals a rebuild of the whole Text. */
  const rebuilt = (writer: (typeof writers)[number]) => {
    assert.equal(json(writer.state), JSON.stringify(textToDoc(writer.doc.state.body, schema, mapping).toJSON()), context());
  };
  function candidate(writer: (typeof writers)[number], composition: Composition) {
    const text = ["ㄏ", "ㄏㄠ", "好", "你好"][pick(4)]!;
    trace.push(`candidate ${text}`);
    const tr = writer.state.tr.insertText(text, composition.at, composition.end);
    writer.view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(composition.at + text.length))));
    composition.end = composition.at + text.length;
    composition.text = text;
  }
  function finish(writer: (typeof writers)[number], cancelled: boolean) {
    const composition = writer.composition!;
    writer.composition = undefined;
    trace.push(cancelled ? "cancel" : "confirm");
    const unsent = writer.unsent.length;
    const doc = writer.state.doc, batchesBefore = writer.outbox.length;
    writer.finish(cancelled);
    const body = writer.doc.state.body;
    if (cancelled) assert.equal(writer.made, composition.batches, context());
    else if (writer.unsent.length !== unsent) {
      // Only when changes arrived meanwhile, and it replaced lines or changed the marks of what it kept.
      const marks = marksIn(doc, composition.at, composition.end);
      assert.ok(composition.multiline || (composition.received && composition.marks.some((mark) => !marks.includes(mark))), `unsent ${context()}`);
    } else if (composition.received) {
      // What it kept of the replaced text can be deleted meanwhile, and stays so: all else is written,
      // with the line break between the paragraphs it joined or kept apart. Joining paragraphs can
      // write the rest of the joined one again, on either side of the caret.
      const written = writer.outbox.slice(batchesBefore).flatMap((batch) => batch.operations)
        .map((operation) => (operation.type === "text/insert" ? operation.value : "")).join("").replaceAll("\n", "");
      const { text } = composition, replaced = composition.replaced.replaceAll("\n", "");
      const { parent, parentOffset } = writer.state.selection.$from;
      const left = parent.textBetween(0, parentOffset), right = parent.textBetween(parentOffset, parent.content.size);
      const heads = composition.multiline && left.endsWith(text) ? ["", left.slice(0, left.length - text.length)] : [""];
      const tails = composition.multiline ? ["", right] : [""];
      /** Whether `part` is `text` without what it kept of the start and end of the replaced text. */
      const wrote = (part: string) => Array.from({ length: Math.max(0, text.length - part.length + 1) }, (_, at) => [text.slice(0, at), text.slice(at + part.length)] as const)
        .some(([start, end]) => start + part + end === text && replaced.startsWith(start) && replaced.endsWith(end));
      assert.ok(heads.some((head) => tails.some((tail) => written.length >= head.length + tail.length && written.startsWith(head) && written.endsWith(tail)
        && wrote(written.slice(head.length, written.length - tail.length)))), `wrote ${written} ${context()}`);
    }
    else if (composition.text !== composition.replaced) {
      // The confirmed text is in the Text, just before the caret.
      const caret = body.cursorIndex(selectionCursors(writer.state)!.from)!;
      assert.equal(Array.from(body).slice(caret - composition.text.length, caret).join(""), composition.text, context());
    }
    rebuilt(writer);
  }
  for (let step = 0; step < steps; step++) {
    const writer = writers[pick(2)]!;
    if (writer.composition !== undefined) {
      const action = pick(6);
      if (action <= 1) candidate(writer, writer.composition);
      else if (action === 2) finish(writer, pick(4) === 0);
      else if (pick(2) === 0) writer.send();
      else {
        const { serverSeq } = writer.doc.checkpoint().snapshot;
        writer.receive();
        writer.composition.received ||= writer.doc.checkpoint().snapshot.serverSeq !== serverSeq;
      }
      // Nothing is written while composing.
      if (writer.composition !== undefined) assert.equal(writer.made, writer.composition.batches, context());
      continue;
    }
    const doc = writer.state.doc, size = doc.content.size;
    // Never inside an emoji's surrogate pair, where a browser cannot put the caret.
    const near = (position: number) => {
      const selection = Selection.near(doc.resolve(position)), { $from } = selection;
      const before = $from.parent.textBetween(0, $from.parentOffset).at(-1) ?? "";
      return /[\uD800-\uDBFF]/u.test(before) ? Selection.near(doc.resolve($from.pos - 1)) : selection;
    };
    const from = near(pick(size + 1));
    const to = pick(3) === 0 ? near(pick(size + 1)) : from;
    writer.view.dispatch(writer.state.tr.setSelection(TextSelection.between(
      doc.resolve(Math.min(from.from, to.from)), doc.resolve(Math.max(from.from, to.from)))));
    const action = pick(5);
    // An input method composes in a paragraph's text, or over a selected inline image, never on a selected rule.
    if (action === 4 && writer.state.selection.$from.parent.inlineContent && writer.state.selection.$to.parent.inlineContent) {
      const { from: at, to: end } = writer.state.selection;
      trace.push(`${step} compose`);
      writer.binding.startComposition(writer.state);
      const replaced = writer.state.doc.textBetween(at, end, "\n");
      // Across lines, including the lines of one code block.
      const composition = writer.composition = { at, end, text: "", replaced, multiline: replaced.includes("\n"), batches: writer.made,
        marks: marksIn(writer.state.doc, at, end), received: false };
      candidate(writer, composition);
      continue;
    }
    if (action === 0) {
      const text = ["a", "bc", "😀", " ", "x\ny"][pick(5)]!;
      trace.push(`${step} type ${JSON.stringify(text)}`);
      writer.type(text);
    } else if (action <= 2) {
      const [name, command] = commands[pick(commands.length)]!;
      trace.push(`${step} ${name}`);
      try { writer.run(command); } catch (error) {
        // prosemirror-commands can throw for a rare document and selection, before it changes anything.
        // Only a command that throws without the plugins too is ProseMirror's own.
        const bare = EditorState.create({ doc: writer.state.doc, selection: writer.state.selection });
        assert.throws(() => command(bare, () => {}), `${String(error)} ${context()}`);
        trace.push("thrown by ProseMirror");
      }
    } else if (pick(2) === 0) { trace.push(`${step} send`); writer.send(); } else { trace.push(`${step} receive`); writer.receive(); }
    rebuilt(writer);
  }
  for (const writer of writers) if (writer.composition !== undefined) finish(writer, false);
  for (const writer of writers) writer.send();
  for (const writer of writers) writer.receive();
  const [a, b] = writers;
  assert.equal(json(a!.state), json(b!.state), `seed ${seed}`);
  rebuilt(a!);
}

// Seeds 1 and 2 confirm a composition that kept
// text another writer deleted, and one that changed only marks.
const seeds = fuzzSeeds(20);

for (const [name, editor] of Object.entries(variants)) {
  describe(`${name} sync under random edits`, () => {
    for (const seed of seeds) it(`matches a full rebuild and converges seed=${seed}`, () => { run(seed, 300, editor); });
  });
}
