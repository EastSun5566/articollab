// @ts-check
import { Compartment, EditorState, Transaction } from "@codemirror/state";

/** @typedef {"bold" | "italic" | "link" | "heading1" | "heading2" | "list" | "undo" | "redo"} Command */
/** @typedef {import("@articollab/codemirror").RemoteSelection} RemoteSelection */
/** Whether a selection resolved here, with its element indices when it did.
 * @typedef {{ readonly label: string, readonly resolved: false } |
 *   { readonly label: string, readonly resolved: true, readonly from: number, readonly to: number }} RemoteStatus */
/** @typedef {import("@articollab/core").ClientDocument<typeof import("./schema.js").Note.definition>} NoteDocument */

/**
 * A CodeMirror editor for the note's Text, through `@articollab/codemirror`. This file adds what
 * this example's editor does beyond the binding: a toolbar's marks and paragraphs, Enter in lists
 * and headings, decorations for the formatting, and callbacks for the page.
 * @param {HTMLElement} parent
 * @param {NoteDocument} doc
 * @param {{label: string, history: import("@articollab/core").UndoManager, canEdit: () => boolean,
 *   onError: (error: unknown) => void, onLocalEdit: () => void, onComposition: () => void, onSelection: () => void,
 *   onUnsentComposition: (text: string) => void, onShortcut: (command: Command) => void,
 *   onRemote: (statuses: readonly RemoteStatus[]) => void}} options
 */
export async function createTextEditor(parent, doc, options) {
  // Loaded here: @codemirror/view looks for the DOM as soon as it is imported.
  const { Decoration, EditorView, keymap } = await import("@codemirror/view");
  const { isComposing, remoteSelections, selectionCursors, selectionIndices, setRemoteSelections, textSync } =
    await import("@articollab/codemirror");
  const text = doc.state.body;
  const readOnly = new Compartment();
  /** @type {readonly RemoteSelection[]} */
  let remote = [];
  /** @type {boolean | undefined} */
  let pendingReadOnly;
  let composing = false, destroyed = false;

  /** The remote selections as element indices, for the page's description. @returns {RemoteStatus[]} */
  function statuses() {
    return remote.map(({ label, selection }) => {
      const from = text.cursorIndex(selection.from), to = text.cursorIndex(selection.to);
      return from === undefined || to === undefined ? { label, resolved: false } : { label, resolved: true, from, to: Math.max(from, to) };
    });
  }

  /** @param {Command} command */
  const run = (command) => () => {
    if (isComposing(view)) return false;
    options.onShortcut(command);
    return true;
  };

  const view = new EditorView({
    parent,
    doc: text.toString(),
    extensions: [
      textSync(doc, "body", {
        history: options.history, canEdit: options.canEdit, onError: options.onError,
        onUnsentComposition: options.onUnsentComposition,
        decorate: {
          mark(attributes) {
            const classes = ["bold", "italic", "link"].filter((key) => attributes[key] !== undefined).map((key) => "cm-format-" + key);
            const link = attributes.link;
            return Decoration.mark({ class: classes.join(" "), ...(typeof link === "string" ? { attributes: { title: link } } : {}) });
          },
          line(attributes) {
            const classes = [
              ...(attributes.heading === 1 || attributes.heading === 2 ? ["cm-heading-" + String(attributes.heading)] : []),
              ...(attributes.list === "bullet" ? ["cm-list-bullet"] : []),
            ];
            return classes.length === 0 ? null : Decoration.line({ class: classes.join(" ") });
          },
        },
      }),
      remoteSelections(),
      readOnly.of([EditorState.readOnly.of(true), EditorView.editable.of(false)]),
      keymap.of([
        { key: "Enter", run: () => !isComposing(view) && enter() },
        { key: "Mod-Alt-1", run: run("heading1") }, { key: "Mod-Alt-2", run: run("heading2") }, { key: "Mod-Shift-8", run: run("list") },
        { key: "Mod-b", run: run("bold") }, { key: "Mod-i", run: run("italic") }, { key: "Mod-k", run: run("link") },
        { key: "Mod-z", run: run("undo"), shift: run("redo") }, { key: "Mod-y", run: run("redo") },
      ]),
      EditorView.contentAttributes.of({ "aria-label": options.label }),
      EditorView.lineWrapping,
      EditorView.updateListener.of((update) => {
        if (destroyed) return;
        if (update.docChanged && update.transactions.some((tr) => tr.docChanged && tr.annotation(Transaction.remote) !== true)) {
          options.onLocalEdit();
        }
        if (update.docChanged || update.selectionSet) options.onSelection();
        if (update.docChanged && remote.length !== 0) options.onRemote(statuses());
        const now = isComposing(update.view);
        if (composing && !now) {
          composing = false;
          if (pendingReadOnly !== undefined) {
            const value = pendingReadOnly;
            pendingReadOnly = undefined;
            queueMicrotask(() => { setReadOnly(value); });
          }
          options.onComposition();
        } else if (now) composing = true;
      }),
    ],
  });

  /** The paragraphs the selection touches, from the Text. */
  function touched() {
    const indices = selectionIndices(view.state);
    if (indices === undefined) return undefined;
    const { start, end } = indices;
    const blocks = text.blocks().filter((block) => block.index + block.length >= start &&
      (start === end ? block.index <= start : block.index < end));
    return { start, end, blocks };
  }

  /**
   * Enter: a new paragraph. In a list item it continues the list; in an empty one it ends the list instead.
   * At the start of a paragraph, the paragraph's attributes move down with its text, since they belong
   * to the line break that starts it, which now starts the empty paragraph above.
   * @returns {boolean} whether it handled the key
   */
  function enter() {
    if (destroyed || !options.canEdit() || doc.replayConflict !== null) return false;
    const found = touched();
    if (found === undefined) return false;
    const { from, to } = view.state.selection.main;
    const block = found.blocks.find((entry) => entry.index <= found.start && found.start <= entry.index + entry.length);
    const list = block?.attributes.list;
    if (list !== undefined && block !== undefined && block.length === 0 && from === to) {
      text.formatBlocks(found.start, 0, "list", null);
      return true;
    }
    const atStart = block !== undefined && from === to && found.start === block.index && block.length !== 0;
    const before = view.state.doc;
    view.dispatch({ changes: { from, to, insert: "\n" }, selection: { anchor: from + 1 }, userEvent: "input" });
    if (view.state.doc === before) return true; // Refused: nothing was written.
    const next = selectionIndices(view.state)?.start;
    if (next === undefined) return true;
    if (atStart && block.attributes.heading !== undefined) {
      text.formatBlocks(next, 0, "heading", block.attributes.heading);
      text.formatBlocks(found.start, 0, "heading", null);
    }
    if (list !== undefined) text.formatBlocks(next, 0, "list", list);
    return true;
  }

  /** @param {boolean} value */
  function setReadOnly(value) {
    if (destroyed) return;
    if (isComposing(view)) { pendingReadOnly = value; return; }
    view.dispatch({ effects: readOnly.reconfigure([EditorState.readOnly.of(value), EditorView.editable.of(!value)]) });
  }

  return {
    view,
    isComposing: () => isComposing(view),
    selectionCursors: () => selectionCursors(view.state),
    /**
     * Sets `key` to `value` on the selected text, or removes it if the whole selection already has that value.
     * @param {"bold" | "italic" | "link"} key @param {string | true} value
     * @returns {boolean} whether there was a selection to format
     */
    toggleMark(key, value) {
      const indices = selectionIndices(view.state);
      if (indices === undefined || indices.start === indices.end) return false;
      const { start, end } = indices;
      let everywhere = true;
      for (let index = start; index < end && everywhere; index++) everywhere = text.attributesAt(index)[key] === value;
      if (key === "link") text.format(start, end - start, "link", everywhere ? null : String(value));
      else text.format(start, end - start, key, everywhere ? null : true);
      return true;
    },
    /** Sets a paragraph attribute on the paragraphs the selection touches, or removes it if they all have it.
     * @param {{ key: "heading", value: 1 | 2 } | { key: "list", value: "bullet" }} attribute */
    toggleBlock(attribute) {
      const found = touched();
      if (found === undefined) return;
      const everywhere = found.blocks.every(({ attributes }) => attributes[attribute.key] === attribute.value);
      const count = found.end - found.start;
      if (attribute.key === "heading") text.formatBlocks(found.start, count, "heading", everywhere ? null : attribute.value);
      else text.formatBlocks(found.start, count, "list", everywhere ? null : attribute.value);
    },
    enter,
    /** Replaces the other writers' selections and draws those whose text has arrived.
     * @param {readonly RemoteSelection[]} selections */
    setRemote(selections) {
      remote = selections;
      setRemoteSelections(view, selections);
      const result = statuses();
      options.onRemote(result);
      return result;
    },
    setReadOnly,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view.destroy();
    },
  };
}
