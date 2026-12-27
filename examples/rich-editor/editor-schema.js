// @ts-check
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { tableNodes } from "prosemirror-tables";
import { withTableIds } from "@articollab/prosemirror";

/**
 * The editor's schema: ProseMirror's basic nodes and marks, with inline images and horizontal rules,
 * plus lists, task lists and tables. A task item holds a paragraph, then nested lists, like a list
 * item, and a cell holds paragraphs. `withTableIds` lets the nodes of a table keep their IDs.
 */
export const editorSchema = new Schema({
  nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block").append({
    task_list: {
      content: "task_item+", group: "block",
      parseDOM: [{ tag: "ul[data-type=tasks]" }], toDOM: () => ["ul", { "data-type": "tasks" }, 0],
    },
    task_item: {
      attrs: { checked: { default: false, validate: "boolean" } }, content: "paragraph block*", defining: true,
      parseDOM: [{ tag: "li[data-checked]", getAttrs: (dom) => ({ checked: dom.getAttribute("data-checked") === "true" }) }],
      toDOM: (node) => ["li", { "data-checked": String(node.attrs.checked) }, 0],
    },
  }).append(withTableIds(tableNodes({ tableGroup: "block", cellContent: "paragraph+", cellAttributes: {} }))),
  marks: basic.spec.marks,
});
