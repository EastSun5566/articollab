import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Schema, type Node } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";

import { createUndoManager } from "@articollab/core";
import { basicMapping, textToDoc, undo } from "@articollab/prosemirror";
import { TextShape, type Line } from "../packages/prosemirror/dist/mapping.js";
import { editorSchema, network, taskMapping, taskSchema } from "./prosemirror-helpers.ts";

const nodes = taskSchema.nodes;
const shape = new TextShape(taskSchema, taskMapping);
const line = (content: string, attributes: Line["attributes"] = {}): Line =>
  ({ runs: content === "" ? [] : [{ text: content, marks: {} }], attributes });
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const attributes = (lines: readonly Line[]) => lines.map((each) => plain(each.attributes));

const networks: ReturnType<typeof network>[] = [];
after(() => { for (const each of networks) each.destroy(); });
const open = () => { const made = network(taskSchema); networks.push(made); return made; };
const writer = (made: ReturnType<typeof network>, options = {}) => made.writer({ mapping: taskMapping, ...options });

/** The position of the `index`th task item in the document. */
function itemAt(doc: Node, index: number): { pos: number; node: Node } {
  const found: { pos: number; node: Node }[] = [];
  doc.descendants((node, pos) => { if (node.type === nodes.task_item) found.push({ pos, node }); });
  return found[index]!;
}

describe("Task lists in the mapping", () => {
  it("builds task lists in the standard shape, nested with other lists, and reads them back", () => {
    const cases: Line[][] = [
      [line("buy milk", { list: "task" }), line("post letter", { checked: true, list: "task" })],
      [line("a", { list: "task" }), line("a1", { indent: 1, list: "bullet" }), line("a2", { checked: true, indent: 2, list: "task" }),
        line("b", { checked: true, list: "task" })],
      [line("one", { list: "bullet" }), line("two", { list: "task" }), line("three", { list: "ordered" })],
      [line("quoted", { checked: true, list: "task", quote: true }), line("")],
    ];
    for (const lines of cases) {
      const doc = shape.doc(lines);
      doc.check();
      assert.deepEqual(plain(shape.lines(doc)), plain(lines), JSON.stringify(lines));
    }
    const doc = shape.doc(cases[2]!);
    assert.deepEqual(doc.content.content.map((node) => node.type.name), ["bullet_list", "task_list", "ordered_list"]);
    assert.equal(itemAt(shape.doc(cases[0]!), 1).node.attrs.checked, true);
  });

  it("shows checked only on task items, and task lines as paragraphs to a mapping without task lists", () => {
    assert.deepEqual(attributes(shape.lines(shape.doc([line("x", { checked: true, list: "bullet" })]))), [{ list: "bullet" }]);
    const without = new TextShape(taskSchema, basicMapping);
    const doc = without.doc([line("x", { checked: true, list: "task" })]);
    assert.equal(doc.firstChild?.type.name, "paragraph");
    // A task list in the editor that the mapping lacks is read as its paragraphs.
    assert.deepEqual(attributes(without.lines(shape.doc([line("x", { checked: true, list: "task" })]))), [{}]);
    assert.deepEqual(shape.keys().blocks, ["heading", "code", "quote", "list", "indent", "checked"]);
    assert.deepEqual(without.keys().blocks, ["heading", "code", "quote", "list", "indent"]);
  });

  it("reads and writes the item attribute the mapping names", () => {
    const schema = new Schema({
      nodes: editorSchema.spec.nodes.append({
        todo: { content: "todo_item+", group: "block" },
        todo_item: { attrs: { done: { default: false } }, content: "paragraph block*" },
      }),
      marks: editorSchema.spec.marks,
    });
    const own = new TextShape(schema, { ...basicMapping, lists: { ...basicMapping.lists!, task: { list: "todo", item: "todo_item", checked: "done" } } });
    const lines = [line("a", { checked: true, list: "task" }), line("b", { list: "task" })];
    const doc = own.doc(lines);
    assert.deepEqual(doc.firstChild?.content.content.map((item) => plain(item.attrs)), [{ done: true }, { done: false }]);
    assert.deepEqual(plain(own.lines(doc)), plain(lines));
  });

  it("refuses task items that cannot hold nested lists, or nodes the schema lacks", () => {
    const flat = new Schema({
      nodes: editorSchema.spec.nodes.append({
        task_list: { content: "task_item+", group: "block" },
        task_item: { attrs: { checked: { default: false } }, content: "paragraph+" },
      }),
      marks: editorSchema.spec.marks,
    });
    assert.throws(() => new TextShape(flat, taskMapping), /task_item node for task list items must take a paragraph, then a bullet_list nested in it.*nested: true/);
    assert.throws(() => new TextShape(editorSchema, taskMapping), /no task_list node/);
    // Each kind of list nests in each kind of item, so both items must take all three lists.
    const narrow = (item: string, task: string) => new Schema({
      nodes: editorSchema.spec.nodes.update("list_item", { content: item }).append({
        task_list: { content: "task_item+", group: "block" },
        task_item: { attrs: { checked: { default: false } }, content: task },
      }),
      marks: editorSchema.spec.marks,
    });
    assert.throws(() => new TextShape(narrow("paragraph (bullet_list | ordered_list)*", "paragraph block*"), taskMapping),
      /list_item node for list items must take a paragraph, then a task_list/);
    assert.throws(() => new TextShape(narrow("paragraph block*", "paragraph (bullet_list | task_list)*"), taskMapping),
      /task_item node for task list items must take a paragraph, then a ordered_list/);
    const doc = new TextShape(narrow("paragraph block*", "paragraph block*"), taskMapping)
      .doc([line("a", { list: "bullet" }), line("b", { indent: 1, list: "task" }), line("c", { indent: 2, list: "ordered" })]);
    doc.check();
  });
});

describe("Task lists in the editor", () => {
  it("writes a task list, and a checked item as checked alone", () => {
    const made = open();
    const a = writer(made);
    a.type("buy milk");
    a.run(wrapInList(nodes.task_list!));
    a.run(splitListItem(nodes.task_item!));
    a.type("post letter");
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes: each }) => plain(each)), [{ list: "task" }, { list: "task" }]);
    a.outbox.splice(0);
    const { pos } = itemAt(a.state.doc, 1);
    a.view.dispatch(a.state.tr.setNodeAttribute(pos, "checked", true));
    assert.deepEqual(a.outbox.flatMap((batch) => batch.operations.map((operation) => operation.type)), ["text/block"]);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes: each }) => plain(each)), [{ list: "task" }, { checked: true, list: "task" }]);
    a.view.dispatch(a.state.tr.setNodeAttribute(pos, "checked", false));
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes: each }) => plain(each)), [{ list: "task" }, { list: "task" }]);
    assert.equal(a.doc.state.body.toString(), "buy milk\npost letter");
  });

  it("shows another writer's check, and nests task items with Tab", () => {
    const made = open();
    const a = writer(made), b = writer(made);
    a.type("one");
    a.run(wrapInList(nodes.task_list!));
    a.run(splitListItem(nodes.task_item!));
    a.type("two");
    a.run(sinkListItem(nodes.task_item!));
    made.sync();
    assert.deepEqual(b.doc.state.body.blocks().map(({ attributes: each }) => plain(each)), [{ list: "task" }, { indent: 1, list: "task" }]);
    b.view.dispatch(b.state.tr.setNodeAttribute(itemAt(b.state.doc, 1).pos, "checked", true));
    made.sync();
    assert.equal(itemAt(a.state.doc, 1).node.attrs.checked, true);
    assert.equal(itemAt(a.state.doc, 0).node.attrs.checked, false);
    assert.equal(JSON.stringify(a.state.doc.toJSON()), JSON.stringify(textToDoc(a.doc.state.body, taskSchema, taskMapping).toJSON()));
  });

  it("keeps both a check and a change of list kind made at the same time", () => {
    const made = open();
    const a = writer(made), b = writer(made);
    a.type("item");
    a.run(wrapInList(nodes.task_list!));
    made.sync();
    a.view.dispatch(a.state.tr.setNodeAttribute(itemAt(a.state.doc, 0).pos, "checked", true));
    b.run(liftListItem(nodes.task_item!));
    b.run(wrapInList(nodes.bullet_list!));
    made.sync();
    for (const each of [a, b]) {
      assert.deepEqual(each.doc.state.body.blocks().map(({ attributes: attrs }) => plain(attrs)), [{ checked: true, list: "bullet" }]);
      assert.equal(each.state.doc.firstChild?.type.name, "bullet_list");
    }
    // Back to a task list, the item is checked.
    a.run(liftListItem(nodes.list_item!));
    a.run(wrapInList(nodes.task_list!));
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes: attrs }) => plain(attrs)), [{ list: "task" }],
      "the editor writes the line it shows: a new task item is not checked");
  });

  it("undoes a check", () => {
    const made = open();
    const a = writer(made);
    const history = createUndoManager(a.doc, { captureTimeout: 0 });
    a.type("task");
    a.run(wrapInList(nodes.task_list!));
    a.view.dispatch(a.state.tr.setNodeAttribute(itemAt(a.state.doc, 0).pos, "checked", true));
    assert.equal(a.run(undo(history)), true);
    assert.equal(itemAt(a.state.doc, 0).node.attrs.checked, false);
    assert.deepEqual(a.doc.state.body.blocks().map(({ attributes: attrs }) => plain(attrs)), [{ list: "task" }]);
  });
});
