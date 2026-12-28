// @ts-check
import { baseKeymap, chainCommands, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, NodeSelection, Plugin, Selection, TextSelection } from "prosemirror-state";
import { addColumnAfter, addRowAfter, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, moveTableRow, selectedRect,
  tableEditing, toggleHeader } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { basicMapping, isComposing, remoteSelections, selectionCursors, setRemoteSelections, textSync, textToDoc } from "@articollab/prosemirror";
import { editorSchema } from "./editor-schema.js";
import { tables } from "./schema.js";

/** @typedef {"bold" | "italic" | "code" | "link" | "image" | "rule" | "heading1" | "heading2" | "heading3" | "bullets" | "numbers" | "tasks" | "quote" | "codeBlock" | "table" | "undo" | "redo" | TableCommand} Command */
/** What the toolbar does to the table around the selection.
 * @typedef {"addRow" | "addColumn" | "rowUp" | "rowDown" | "headerRow" | "deleteRow" | "deleteColumn" | "deleteTable"} TableCommand */
/** @typedef {import("@articollab/prosemirror").RemoteSelection} RemoteSelection */
/** @typedef {import("@articollab/prosemirror").RemoteSelectionStatus} RemoteStatus */

const { nodes, marks } = editorSchema;
/** @param {string} name */
const nodeType = (name) => { const type = nodes[name]; if (type === undefined) throw new Error("Missing node " + name); return type; };
/** @param {string} name */
const markType = (name) => { const type = marks[name]; if (type === undefined) throw new Error("Missing mark " + name); return type; };

/** Whether the selection is inside a node of `type`. @param {EditorState} state @param {import("prosemirror-model").NodeType} type */
function inside(state, type) {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) if ($from.node(depth).type === type) return true;
  return false;
}

/** Toggles the selection's paragraphs between `type` and a plain paragraph.
 * @param {import("prosemirror-model").NodeType} type @param {Record<string, unknown>} [attrs] @returns {import("prosemirror-state").Command} */
function toggleBlock(type, attrs = {}) {
  return (state, dispatch) => {
    const parent = state.selection.$from.parent;
    const active = parent.type === type && Object.entries(attrs).every(([key, value]) => parent.attrs[key] === value);
    return active ? setBlockType(nodeType("paragraph"))(state, dispatch) : setBlockType(type, attrs)(state, dispatch);
  };
}

/** The list item and task item types: what each kind of list holds. */
const ITEMS = new Map([[nodeType("bullet_list"), nodeType("list_item")], [nodeType("ordered_list"), nodeType("list_item")],
  [nodeType("task_list"), nodeType("task_item")]]);

/** The innermost list around the selection, and its depth. @param {EditorState} state */
function innermostList(state) {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) if (ITEMS.has($from.node(depth).type)) return { node: $from.node(depth), depth };
  return undefined;
}

/** Puts the selection in a list of `type`, takes it out of one, or switches the kind of the innermost list.
 * @param {import("prosemirror-model").NodeType} type @returns {import("prosemirror-state").Command} */
function toggleList(type) {
  return (state, dispatch) => {
    const item = ITEMS.get(type);
    if (item === undefined) return false;
    const list = innermostList(state);
    if (list?.node.type === type) return liftListItem(item)(state, dispatch);
    if (list === undefined) return wrapInList(type)(state, dispatch);
    // Same content, other item nodes: every position stays where it was, and so does the selection.
    if (dispatch !== undefined) {
      /** @type {import("prosemirror-model").Node[]} */
      const items = [];
      list.node.forEach((each) => { items.push(item.create(item === nodeType("task_item") ? { checked: false } : null, each.content)); });
      const start = state.selection.$from.before(list.depth);
      const tr = state.tr.replaceWith(start, start + list.node.nodeSize, type.create(null, items));
      dispatch(tr.setSelection(Selection.fromJSON(tr.doc, state.selection.toJSON())).scrollIntoView());
    }
    return true;
  };
}

/** Runs a list item command on a list item or a task item, whichever holds the selection.
 * @param {(type: import("prosemirror-model").NodeType) => import("prosemirror-state").Command} command */
const eitherItem = (command) => chainCommands(command(nodeType("list_item")), command(nodeType("task_item")));

/** Puts in a table of three rows and columns, the first row a header, with the caret in its first cell.
 * @type {import("prosemirror-state").Command} */
function insertTable(state, dispatch) {
  if (isInTable(state)) return false;
  /** @param {string} name */
  const row = (name) => nodeType("table_row").create(null, Array.from({ length: 3 }, () => nodeType(name).createAndFill()).filter((cell) => cell !== null));
  const table = nodeType("table").create(null, [row("table_header"), row("table_cell"), row("table_cell")]);
  const at = state.selection.from, tr = state.tr.replaceSelectionWith(table);
  /** The new table is the first that starts at the selection or after it. @type {number | undefined} */
  let start;
  tr.doc.nodesBetween(Math.max(0, tr.mapping.map(at, -1) - 1), tr.doc.content.size, (node, position) => {
    if (node === table) start ??= position;
    return start === undefined;
  });
  if (start === undefined) return false;
  // Give ArrowDown a place to go from the last row, in the same undo step as the table.
  if (tr.doc.lastChild === table) tr.insert(tr.doc.content.size, nodeType("paragraph").create());
  dispatch?.(tr.setSelection(TextSelection.near(tr.doc.resolve(start + 1))).scrollIntoView());
  return true;
}

/** Moves the selected row up or down by one. What others type in it meanwhile moves with it.
 * @param {-1 | 1} by @returns {import("prosemirror-state").Command} */
const moveRow = (by) => (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { top, map } = selectedRect(state);
  return top + by >= 0 && top + by < map.height && moveTableRow({ from: top, to: top + by })(state, dispatch);
};

/** Tab in the last cell adds a row and goes on there. @type {import("prosemirror-state").Command} */
const nextCell = chainCommands(goToNextCell(1), (state, dispatch, view) => {
  if (!addRowAfter(state, dispatch)) return false;
  if (view !== undefined) goToNextCell(1)(view.state, dispatch);
  return true;
});

/** @type {Record<Exclude<Command, "link" | "image" | "undo" | "redo">, import("prosemirror-state").Command>} */
const commands = {
  bold: toggleMark(markType("strong")),
  italic: toggleMark(markType("em")),
  code: toggleMark(markType("code")),
  heading1: toggleBlock(nodeType("heading"), { level: 1 }),
  heading2: toggleBlock(nodeType("heading"), { level: 2 }),
  heading3: toggleBlock(nodeType("heading"), { level: 3 }),
  bullets: toggleList(nodeType("bullet_list")),
  numbers: toggleList(nodeType("ordered_list")),
  tasks: toggleList(nodeType("task_list")),
  quote: (state, dispatch) => (inside(state, nodeType("blockquote")) ? lift(state, dispatch) : wrapIn(nodeType("blockquote"))(state, dispatch)),
  codeBlock: toggleBlock(nodeType("code_block")),
  // A rule splits the paragraph it is put in, as a line of its own.
  rule: (state, dispatch) => {
    if (isInTable(state)) return false;
    dispatch?.(state.tr.replaceSelectionWith(nodeType("horizontal_rule").create()).scrollIntoView());
    return true;
  },
  table: insertTable,
  addRow: addRowAfter,
  addColumn: addColumnAfter,
  rowUp: moveRow(-1),
  rowDown: moveRow(1),
  headerRow: toggleHeader("row"),
  deleteRow,
  deleteColumn,
  deleteTable,
};

/** Keys do nothing while a composition is open: the input method owns them. @param {import("prosemirror-state").Command} command
 * @returns {import("prosemirror-state").Command} */
const unlessComposing = (command) => (state, dispatch, editorView) =>
  (editorView === undefined || !isComposing(editorView)) && command(state, dispatch, editorView);
/** @param {Record<string, import("prosemirror-state").Command>} bindings */
const guarded = (bindings) => keymap(Object.fromEntries(Object.entries(bindings).map(([key, command]) => [key, unlessComposing(command)])));

/** Another writer's caret, labeled. @param {string} label */
function caret(label) {
  const element = document.createElement("span");
  element.className = "remote-caret";
  element.dataset.label = label;
  element.setAttribute("aria-hidden", "true");
  return element;
}

/**
 * Shows a task item with a checkbox, which checks it as an edit of the item's `checked` attribute:
 * one Text change to that line's `checked`, undone like any other.
 * @param {(view: import("prosemirror-view").EditorView) => boolean} canCheck
 * @returns {import("prosemirror-view").NodeViewConstructor}
 */
function taskItemView(canCheck) {
  return (node, view, getPos) => {
    const dom = document.createElement("li");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.contentEditable = "false";
    box.setAttribute("aria-label", "Done");
    const contentDOM = document.createElement("div");
    dom.append(box, contentDOM);
    let current = node;
    const show = () => { box.checked = current.attrs.checked === true; dom.dataset.checked = String(box.checked); };
    show();
    // Keeps the editor's focus and selection.
    box.addEventListener("mousedown", (event) => { event.preventDefault(); });
    // The box has toggled itself by now: write it, or put it back when the writer cannot edit.
    box.addEventListener("change", () => {
      const position = getPos();
      if (position === undefined || !canCheck(view)) { show(); return; }
      view.dispatch(view.state.tr.setNodeAttribute(position, "checked", box.checked));
    });
    return {
      dom, contentDOM,
      update(next) { if (next.type !== current.type) return false; current = next; show(); return true; },
      stopEvent: (event) => event.target === box,
      ignoreMutation: (mutation) => mutation.target === box || (mutation.type === "attributes" && mutation.target === dom),
    };
  };
}

/**
 * A ProseMirror editor on the Text at `body`, kept in step by `textSync`. Undo, redo and links go to
 * `onCommand`, which owns the undo manager and asks for the address. Import this module once there is a
 * DOM: prosemirror-view looks for it as soon as it is loaded.
 * @param {HTMLElement} parent
 * @param {import("@articollab/core").ClientDocument<typeof import("./schema.js").Note.definition>} doc
 * @param {{ label: string, history: import("@articollab/core").UndoManager, canEdit: () => boolean, onError: (error: unknown) => void,
 *   onChange: (change: { doc: boolean }) => void, onCommand: (command: "link" | "undo" | "redo") => void,
 *   onUnsentComposition: (text: string) => void }} options
 */
export function createRichEditor(parent, doc, options) {
  // The Text takes headings 1 to 3 and indents up to 8: deeper ones come back within them. Task
  // lists are its list "task" lines, checked or not. Inline images and horizontal rules are the
  // Text's image and rule embeds.
  /** @type {import("@articollab/prosemirror").TextMapping} */
  const mapping = { ...basicMapping, heading: { node: "heading", levels: [1, 2, 3] },
    ...(basicMapping.lists === undefined ? {} : { lists: { ...basicMapping.lists, maxIndent: 8, task: { list: "task_list", item: "task_item" } } }),
    embeds: { image: { node: "image" }, rule: { node: "horizontal_rule" } } };
  /** @param {"link" | "undo" | "redo"} command */
  const delegate = (command) => () => { options.onCommand(command); return true; };
  const keys = guarded({
    "Mod-z": delegate("undo"), "Mod-Shift-z": delegate("redo"), "Mod-y": delegate("redo"), "Mod-k": delegate("link"),
    "Mod-b": commands.bold, "Mod-i": commands.italic, "Mod-e": commands.code,
    "Mod-Alt-1": commands.heading1, "Mod-Alt-2": commands.heading2, "Mod-Alt-3": commands.heading3,
    "Mod-Shift-8": commands.bullets, "Mod-Shift-7": commands.numbers, "Mod-Shift-9": commands.tasks,
    Enter: eitherItem(splitListItem), Tab: chainCommands(nextCell, eitherItem(sinkListItem)),
    "Shift-Tab": chainCommands(goToNextCell(-1), eitherItem(liftListItem)),
  });
  let editable = false, destroyed = false, wasComposing = false;
  /** A read-only change that waits for the composition to end. @type {boolean | undefined} */
  let pendingReadOnly;
  /** Reports changes, and applies a read-only change that waited for a composition. */
  const watch = new Plugin({
    view: () => ({
      update(current, previous) {
        if (pendingReadOnly !== undefined && !isComposing(current)) {
          const value = pendingReadOnly;
          pendingReadOnly = undefined;
          queueMicrotask(() => { setReadOnly(value); });
        }
        const changed = previous.doc !== current.state.doc, composing = isComposing(current);
        // A composition that ended moves the caret to its text, even when the editor already shows it.
        const ended = wasComposing && !composing;
        wasComposing = composing;
        if (changed || ended || !previous.selection.eq(current.state.selection)) options.onChange({ doc: changed || ended });
      },
    }),
  });
  const view = new EditorView(parent, {
    state: EditorState.create({
      doc: textToDoc(doc.state.body, editorSchema, mapping, { tables, document: doc }),
      plugins: [
        textSync(doc, "body", { mapping, tables, history: options.history, canEdit: options.canEdit, onError: options.onError,
          onUnsentComposition: options.onUnsentComposition }),
        remoteSelections({ selectionClass: "remote-selection", caret }),
        keys, guarded(baseKeymap), tableEditing(), watch,
      ],
    }),
    editable: () => editable,
    // A box is checked only while the editor takes edits, and not during a composition.
    nodeViews: { task_item: taskItemView((current) => current.editable && !isComposing(current)) },
    attributes: { "aria-label": options.label, class: "rich-text" },
  });
  /** @param {boolean} value */
  function setReadOnly(value) {
    if (destroyed) return;
    if (isComposing(view)) { pendingReadOnly = value; return; }
    editable = !value;
    view.setProps({ editable: () => editable });
  }

  return {
    get view() { return view; },
    /** @param {Exclude<Command, "link" | "image" | "undo" | "redo">} command */
    run(command) {
      if (isComposing(view)) return false;
      const ran = commands[command](view.state, view.dispatch.bind(view));
      view.focus();
      return ran;
    },
    /** Adds a link to the selection, or removes the one it has. @param {string} href */
    link(href) {
      const type = markType("link"), { from, to, empty } = view.state.selection;
      if (empty || isComposing(view)) return false;
      const tr = view.state.doc.rangeHasMark(from, to, type)
        ? view.state.tr.removeMark(from, to, type) : view.state.tr.addMark(from, to, type.create({ href }));
      view.dispatch(tr);
      return true;
    },
    /** The selected image's attributes, or undefined when no image is selected. */
    selectedImage() {
      const { selection } = view.state;
      return selection instanceof NodeSelection && selection.node.type === nodeType("image") ? selection.node.attrs : undefined;
    },
    /** Puts an image at the selection; false where an image cannot go, as in a code block. @param {string} src */
    insertImage(src) {
      const type = nodeType("image");
      if (isComposing(view) || !view.state.selection.$from.parent.type.contentMatch.matchType(type)) return false;
      view.dispatch(view.state.tr.replaceSelectionWith(type.create({ src })));
      view.focus();
      return true;
    },
    /** Gives the selected image a new description, which the Text stores as a new value of the same element. @param {string} alt */
    describeImage(alt) {
      const { selection } = view.state;
      if (isComposing(view) || !(selection instanceof NodeSelection) || selection.node.type !== nodeType("image")) return false;
      view.dispatch(view.state.tr.setNodeMarkup(selection.from, null, { ...selection.node.attrs, alt: alt === "" ? null : alt }));
      view.focus();
      return true;
    },
    /** Whether the selection is in a table. */
    inTable: () => isInTable(view.state),
    selectionCursors: () => selectionCursors(view.state),
    /** Replaces the other writers' selections. @param {readonly RemoteSelection[]} selections */
    setRemote: (selections) => setRemoteSelections(view, selections),
    isComposing: () => isComposing(view),
    setReadOnly,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view.destroy();
    },
  };
}
