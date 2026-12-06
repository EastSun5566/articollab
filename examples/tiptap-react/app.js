// @ts-check
import { createElement as h, useEffect, useState } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Image } from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { StarterKit } from "@tiptap/starter-kit";
import { useCollection, usePeers, useSyncStatus, useUndoState } from "@articollab/react";
import {
  ArticollabText, highlightsAt, isComposing, resolveSelection, selectionCursors, setHighlights, setRemoteSelections, starterKitMapping,
  taskListMapping,
} from "@articollab/tiptap";
import { MAX_COMMENT, MAX_QUOTE } from "./schema.js";
import { selectionOf } from "../shared/presence.js";
import { describeSync } from "../shared/sync-ui.js";

/** @typedef {import("./schema.js").Shape} Shape */
/** @typedef {import("@articollab/sync").PresenceSyncClient<Shape, import("../shared/presence.js").SelectionPresence>} Sync */
/** @typedef {import("@tiptap/core").Editor} Editor */
/** @typedef {import("@tiptap/core").ChainedCommands} Chain */
/** @typedef {import("./schema.js").Thread} Thread */
/** @typedef {import("./schema.js").Comment} Comment */
/** A thread being written: the text it is about. @typedef {{ readonly range: import("@articollab/core").CursorRange, readonly quote: string }} Draft */

/**
 * One writer: a sync client with presence, its undo manager, and a network switch to go offline.
 * @typedef {{ readonly label: string, readonly clientId: string, readonly sync: Sync, readonly history: import("@articollab/core").UndoManager,
 *   readonly network: { readonly offline: boolean, set(offline: boolean): void } }} Writer
 */

/**
 * The Text takes headings 1 to 3 and indents up to 8: others come back within them. Task lists are its list "task" lines,
 * checked or not. Inline images and horizontal rules are its embeds.
 */
const mapping = { ...starterKitMapping, heading: { node: "heading", levels: [1, 2, 3] },
  ...(starterKitMapping.lists === undefined ? {} : { lists: { ...starterKitMapping.lists, maxIndent: 8, task: taskListMapping } }),
  embeds: { image: { node: "image" }, rule: { node: "horizontalRule" } } };
const LANGUAGES = ["js", "ts", "py", "sh"];

/** Toolbar buttons: name, label, title, what it runs and whether it is active. */
/** @type {readonly (readonly [string, string, string, (chain: Chain) => Chain, (editor: Editor) => boolean])[]} */
const TOOLS = [
  ["bold", "B", "Bold (Ctrl+B)", (chain) => chain.toggleBold(), (editor) => editor.isActive("bold")],
  ["italic", "I", "Italic (Ctrl+I)", (chain) => chain.toggleItalic(), (editor) => editor.isActive("italic")],
  ["strike", "S", "Strikethrough (Ctrl+Shift+S)", (chain) => chain.toggleStrike(), (editor) => editor.isActive("strike")],
  ["underline", "U", "Underline (Ctrl+U)", (chain) => chain.toggleUnderline(), (editor) => editor.isActive("underline")],
  ["code", "Code", "Code (Ctrl+E)", (chain) => chain.toggleCode(), (editor) => editor.isActive("code")],
  ["heading1", "H1", "Heading 1 (Ctrl+Alt+1)", (chain) => chain.toggleHeading({ level: 1 }), (editor) => editor.isActive("heading", { level: 1 })],
  ["heading2", "H2", "Heading 2 (Ctrl+Alt+2)", (chain) => chain.toggleHeading({ level: 2 }), (editor) => editor.isActive("heading", { level: 2 })],
  ["heading3", "H3", "Heading 3 (Ctrl+Alt+3)", (chain) => chain.toggleHeading({ level: 3 }), (editor) => editor.isActive("heading", { level: 3 })],
  ["bullets", "• List", "Bullet list (Ctrl+Shift+8)", (chain) => chain.toggleBulletList(), (editor) => editor.isActive("bulletList")],
  ["numbers", "1. List", "Numbered list (Ctrl+Shift+7)", (chain) => chain.toggleOrderedList(), (editor) => editor.isActive("orderedList")],
  ["tasks", "☐ Tasks", "Task list (Ctrl+Shift+9)", (chain) => chain.toggleTaskList(), (editor) => editor.isActive("taskList")],
  ["quote", "Quote", "Quote (Ctrl+Shift+B)", (chain) => chain.toggleBlockquote(), (editor) => editor.isActive("blockquote")],
  ["codeBlock", "{ }", "Code block (Ctrl+Alt+C)", (chain) => chain.toggleCodeBlock(), (editor) => editor.isActive("codeBlock")],
  ["rule", "Rule", "Horizontal rule (type ---)", (chain) => chain.setHorizontalRule(), (editor) => editor.isActive("horizontalRule")],
];

/** Another writer's caret, labeled. @param {string} label */
function caret(label) {
  const element = document.createElement("span");
  element.className = "remote-caret";
  element.dataset.label = label;
  element.setAttribute("aria-hidden", "true");
  return element;
}

/** Whether the writer may send edits: not after a failure or a history gap. @param {Sync} sync */
const canEdit = (sync) => sync.status !== "failed" && sync.status !== "gap" && sync.status !== "closed";

/** One writer's editor, toolbar and controls. @param {{ writer: Writer, names: ReadonlyMap<string, string> }} props */
function WriterPane({ writer, names }) {
  const { label, sync, history, network } = writer;
  const [message, report] = useState("");
  const [offline, setOffline] = useState(network.offline);
  const { status, push } = useSyncStatus(sync);
  const { canUndo, canRedo } = useUndoState(history);
  const peers = usePeers(sync);
  const badge = describeSync(status, push, offline);
  const threads = useCollection(sync.doc, "threads");
  /** The thread the writer is looking at, and the one being written. */
  const [activeThread, setActiveThread] = useState(/** @type {string | null} */ (null));
  const [draft, setDraft] = useState(/** @type {Draft | null} */ (null));

  const editor = useEditor({
    extensions: [
      // Undo goes through the Text, and a trailing paragraph would be added by every writer.
      StarterKit.configure({ undoRedo: false, trailingNode: false, heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
      // An embed is one element of a line, so images are inline.
      Image.configure({ inline: true }),
      // A task item holds a paragraph, then nested lists, like a list item.
      TaskList, TaskItem.configure({ nested: true }),
      ArticollabText.configure({
        document: sync.doc, path: "body", history, mapping, canEdit: () => canEdit(sync),
        onError(error) { report("Stopped: " + (error instanceof Error ? error.message : String(error)) + ". Reload to continue."); },
        onUnsentComposition(text) { report("The composition could not be saved (" + sync.status + "). Copy it from here: " + text); },
        remoteSelections: { selectionClass: "remote-selection", caret },
      }),
    ],
    editorProps: { attributes: { "aria-label": label + " text", class: "rich-text" } },
  }, [sync, history]);

  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      tools: Object.fromEntries(TOOLS.map(([name, , , , isActive]) => [name, isActive(current)])),
      link: current.isActive("link"),
      image: current.isActive("image"),
      language: current.isActive("codeBlock") ? String(current.getAttributes("codeBlock").language ?? "") : null,
    }),
  });

  // Share this writer's selection; the editor shows the Text again after a composition, which shares it too.
  useEffect(() => {
    const share = () => {
      if (isComposing(editor.view)) return;
      try { sync.presence.set({ selection: selectionCursors(editor.state) ?? null }); } catch { /* Closed. */ }
    };
    share();
    editor.on("transaction", share);
    return () => { editor.off("transaction", share); };
  }, [editor, sync]);

  // Draw the other writers' selections where their text is.
  useEffect(() => {
    setRemoteSelections(editor.view, [...peers].flatMap(([clientId, state]) => {
      const selection = selectionOf(state);
      return selection === null ? [] : [{ label: names.get(clientId) ?? clientId, selection }];
    }));
  }, [editor, peers, names]);

  // Mark the text of each open thread; the active one stands out.
  useEffect(() => {
    setHighlights(editor.view, Object.entries(threads).flatMap(([id, thread]) => thread.resolved ? [] :
      [{ id, range: thread.range, class: id === activeThread ? "comment comment-active" : "comment" }]));
  }, [editor, threads, activeThread]);

  // Clicking commented text, or moving the caret into it, shows its thread.
  useEffect(() => {
    const follow = () => { const ids = highlightsAt(editor.state); if (ids.length > 0) setActiveThread(ids.at(-1) ?? null); };
    editor.on("selectionUpdate", follow);
    return () => { editor.off("selectionUpdate", follow); };
  }, [editor]);

  /** The selected text as a range, with what it reads; undefined when nothing is selected. */
  const selectedRange = () => {
    if (isComposing(editor.view)) return undefined;
    const body = sync.doc.state.body, cursors = selectionCursors(editor.state);
    const place = cursors === undefined ? undefined : body.rangeIndex(cursors);
    if (place === undefined || place.count === 0) return undefined;
    const quote = [...body.values()].slice(place.index, place.index + Math.min(place.count, MAX_QUOTE)).join("");
    return { range: body.rangeAt(place.index, place.count), quote };
  };
  const comment = () => {
    const selected = selectedRange();
    if (selected === undefined) { report("Select the text to comment on first."); return; }
    report("");
    setDraft(selected);
  };

  /** Runs a toolbar command on the selection; nothing while an input method composes. @param {(chain: Chain) => Chain} command */
  const run = (command) => {
    if (isComposing(editor.view)) return;
    if (!command(editor.chain().focus()).run()) report("Not available here.");
    else report("");
  };
  const link = () => {
    if (editor.isActive("link")) { run((chain) => chain.extendMarkRange("link").unsetLink()); return; }
    if (editor.state.selection.empty) { report("Select some text first."); return; }
    const href = prompt("Link address (the server keeps only http: and https: links)", "https://");
    if (href === null || href === "") return;
    // Tiptap's link extension refuses addresses such as javascript:, as the server would.
    report(editor.chain().focus().setLink({ href }).run() ? "" : "Not a link address Tiptap accepts: use http: or https:.");
  };
  /** Inserts an image, or with one selected, gives it a new description: a new value of the same element. */
  const image = () => {
    if (editor.isActive("image")) {
      const alt = prompt("Image description", String(editor.getAttributes("image").alt ?? ""));
      if (alt !== null) run((chain) => chain.updateAttributes("image", { alt: alt === "" ? null : alt }));
      return;
    }
    const src = prompt("Image address (the server keeps only http: and https: images)", "https://");
    if (src !== null && src !== "") run((chain) => chain.setImage({ src }));
  };
  /** @param {string} language */
  const setLanguage = (language) => {
    if (editor.isActive("codeBlock")) run((chain) => chain.updateAttributes("codeBlock", { language: language === "" ? null : language }));
    else run((chain) => (language === "" ? chain.setCodeBlock() : chain.setCodeBlock({ language })));
  };

  return h("section", { className: "writer", "aria-label": label },
    h("h2", null, label, " ", h("span", { className: "badge", "data-state": badge.state }, badge.text)),
    h("div", { className: "toolbar", role: "toolbar", "aria-label": label + " formatting" },
      ...TOOLS.map(([name, text, title, command]) => h("button", {
        key: name, type: "button", className: "tool-" + name, title, "aria-pressed": active.tools[name] === true,
        // Keep the editor's selection: a click would otherwise move focus first.
        onMouseDown: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); },
        onClick: () => { run(command); },
      }, text)),
      h("button", { key: "link", type: "button", className: "tool-link", title: "Link", "aria-pressed": active.link,
        onMouseDown: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); }, onClick: link }, "Link"),
      h("button", { key: "image", type: "button", className: "tool-image", title: "Insert an image, or describe the selected one",
        "aria-pressed": active.image,
        onMouseDown: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); }, onClick: image }, "Image"),
      h("select", { key: "language", className: "language", "aria-label": label + " code language", value: active.language ?? "",
        onChange: (/** @type {{ target: HTMLSelectElement }} */ event) => { setLanguage(event.target.value); } },
      h("option", { value: "" }, active.language === null ? "Code block…" : "Plain"),
      ...LANGUAGES.map((language) => h("option", { key: language, value: language }, language))),
      h("button", { key: "comment", type: "button", className: "tool-comment", title: "Comment on the selected text",
        onMouseDown: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); }, onClick: comment }, "Comment"),
      h("button", { key: "undo", type: "button", disabled: !canUndo, title: "Undo (Ctrl+Z)", onClick: () => { run((chain) => chain.undo()); } }, "Undo"),
      h("button", { key: "redo", type: "button", disabled: !canRedo, title: "Redo (Ctrl+Shift+Z)", onClick: () => { run((chain) => chain.redo()); } }, "Redo")),
    h("div", { className: "editor" }, h(EditorContent, { editor })),
    h("p", { className: "presence" }, peers.size === 0 ? "No other writer is here." :
      [...peers.keys()].map((clientId) => names.get(clientId) ?? clientId).join(", ") + " is here."),
    h("div", { className: "controls" },
      h("label", null, h("input", { type: "checkbox", checked: offline, onChange: () => {
        network.set(!offline);
        setOffline(!offline);
        if (offline) sync.sync().catch(() => {}); // Back online: catch up now, like the browser's online event.
      } }), " Offline")),
    h("p", { className: "message", "aria-live": "polite" }, message),
    h(Comments, { writer, names, threads, active: activeThread, setActive: setActiveThread, draft, setDraft, report, selectedRange,
      select(/** @type {Thread} */ thread) {
        const place = resolveSelection(editor.state, thread.range);
        if (place !== undefined && place.from < place.to) editor.chain().focus().setTextSelection(place).run();
      } }));
}

/** A new ID for a thread or a comment. */
const newId = () => crypto.randomUUID();

/**
 * The writer's comment threads: open ones in the order of their text, then those whose text was
 * deleted, then resolved ones. The server checks every change; one it refuses is undone here.
 * @param {{ writer: Writer, names: ReadonlyMap<string, string>, threads: Readonly<Record<string, Thread>>,
 *   active: string | null, setActive: (id: string | null) => void, draft: Draft | null, setDraft: (draft: Draft | null) => void,
 *   report: (message: string) => void, selectedRange: () => Draft | undefined, select: (thread: Thread) => void }} props
 */
function Comments({ writer, names, threads, active, setActive, draft, setDraft, report, selectedRange, select }) {
  const { label, sync } = writer;
  const comments = useCollection(sync.doc, "comments");
  // Re-render as the text changes, so threads stay in the order of their text.
  useCollection(sync.doc, "body");
  const [text, setText] = useState("");
  const me = writer.clientId;
  /** Makes a change as one batch; false when this writer cannot edit now. @param {() => void} change */
  const write = (change) => {
    if (!canEdit(sync)) { report("This writer cannot edit now."); return false; }
    try { sync.doc.transact(change); return true; }
    catch (error) { report(error instanceof Error ? error.message : String(error)); return false; }
  };
  const post = () => {
    const body = text.trim();
    if (draft === null || body === "") return;
    const thread = newId(), createdAt = Date.now();
    if (write(() => {
      sync.doc.state.threads.set(thread, { range: draft.range, quote: draft.quote, author: me, createdAt, resolved: false });
      sync.doc.state.comments.set(newId(), { thread, author: me, body, createdAt });
    })) { setDraft(null); setText(""); setActive(thread); }
  };

  const open = [], deleted = [], resolved = [];
  for (const [id, thread] of Object.entries(threads)) {
    const place = sync.doc.state.body.rangeIndex(thread.range);
    if (thread.resolved) resolved.push({ id, thread, index: 0 });
    else if (place !== undefined && place.count === 0) deleted.push({ id, thread, index: 0 });
    // A thread on text that has not arrived yet goes last.
    else open.push({ id, thread, index: place?.index ?? Infinity });
  }
  open.sort((left, right) => left.index - right.index || left.thread.createdAt - right.thread.createdAt);
  /** @param {{ id: string, thread: Thread }} entry */
  const card = ({ id, thread }) => h(ThreadCard, {
    key: id, id, thread, doc: sync.doc, me, names, write, report, selectedRange, active: id === active,
    comments: Object.entries(comments).filter(([, each]) => each.thread === id).toSorted(([, a], [, b]) => a.createdAt - b.createdAt),
    onSelect() { setActive(id); select(thread); },
  });

  return h("section", { className: "comments", "aria-label": label + " comments" },
    h("h3", null, "Comments"),
    draft === null ? (open.length + deleted.length + resolved.length === 0 ? h("p", { className: "message" }, "Select text and click Comment.") : null)
      : h("form", { className: "draft", onSubmit: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); post(); } },
        h("blockquote", null, draft.quote),
        h("textarea", { "aria-label": label + " new comment", value: text, maxLength: MAX_COMMENT, required: true,
          onChange: (/** @type {{ target: HTMLTextAreaElement }} */ event) => { setText(event.target.value); } }),
        h("div", { className: "controls" },
          h("button", { type: "submit" }, "Post"),
          h("button", { type: "button", onClick: () => { setDraft(null); setText(""); } }, "Cancel"))),
    open.length === 0 ? null : h("ol", { className: "threads" }, open.map(card)),
    deleted.length === 0 ? null : h("div", null, h("h4", null, "Original text deleted"), h("ol", { className: "threads" }, deleted.map(card))),
    resolved.length === 0 ? null : h("details", null, h("summary", null, "Resolved (" + String(resolved.length) + ")"),
      h("ol", { className: "threads" }, resolved.map(card))));
}

/** A button in a thread that acts without selecting it. @param {string} text @param {() => void} action @param {string} [title] */
const button = (text, action, title) => h("button", {
  type: "button", title, onClick: (/** @type {{ stopPropagation(): void }} */ event) => { event.stopPropagation(); action(); },
}, text);

/**
 * One thread: the text it is about, its comments, and a reply box. Clicking it selects its text.
 * @param {{ id: string, thread: Thread, doc: Sync["doc"], me: string, names: ReadonlyMap<string, string>, active: boolean,
 *   comments: readonly (readonly [string, Comment])[], write: (change: () => void) => boolean, report: (message: string) => void,
 *   selectedRange: () => Draft | undefined, onSelect: () => void }} props
 */
function ThreadCard({ id, thread, doc, me, names, active, comments, write, report, selectedRange, onSelect }) {
  const [reply, setReply] = useState("");
  const name = (/** @type {string} */ clientId) => names.get(clientId) ?? clientId;
  const mine = thread.author === me;
  const deleted = !thread.resolved && doc.state.body.rangeIndex(thread.range)?.count === 0;
  const send = () => {
    const body = reply.trim();
    if (body === "") return;
    if (write(() => { doc.state.comments.set(newId(), { thread: id, author: me, body, createdAt: Date.now() }); })) setReply("");
  };
  /** Moves the thread to the selected text, once its own text is gone. */
  const reattach = () => {
    const selected = selectedRange();
    if (selected === undefined) { report("Select the text this thread is about first."); return; }
    write(() => { doc.state.threads.set(id, { ...thread, range: selected.range, quote: selected.quote }); });
  };
  const remove = () => {
    write(() => {
      for (const [commentId] of comments) doc.state.comments.delete(commentId);
      doc.state.threads.delete(id);
    });
  };
  return h("li", { className: "thread", "data-active": active, "data-thread-id": id, onClick: onSelect },
    h("blockquote", null, thread.quote),
    h("ul", { className: "thread-comments" }, comments.map(([commentId, comment]) => h("li", { key: commentId },
      h("strong", null, name(comment.author)), " ", h("span", { className: "comment-body" }, comment.body),
      comment.author === me ? [" ", button("Delete", () => { write(() => { doc.state.comments.delete(commentId); }); }, "Delete this comment")] : null))),
    h("form", {
      className: "reply", onClick: (/** @type {{ stopPropagation(): void }} */ event) => { event.stopPropagation(); },
      onSubmit: (/** @type {{ preventDefault(): void }} */ event) => { event.preventDefault(); send(); },
    },
    h("input", { type: "text", "aria-label": "Reply to " + thread.quote, placeholder: "Reply", value: reply, maxLength: MAX_COMMENT,
      onChange: (/** @type {{ target: HTMLInputElement }} */ event) => { setReply(event.target.value); } }),
    h("button", { type: "submit" }, "Reply")),
    h("div", { className: "controls" },
      button(thread.resolved ? "Reopen" : "Resolve", () => { write(() => { doc.state.threads.set(id, { ...thread, resolved: !thread.resolved }); }); }),
      mine && deleted ? button("Attach to selection", reattach, "Move this thread to the selected text") : null,
      mine && comments.every(([, comment]) => comment.author === me) ? button("Delete thread", remove) : null));
}

/** Two writers side by side. @param {{ writers: readonly Writer[], names: ReadonlyMap<string, string> }} props */
export function App({ writers, names }) {
  return h("div", { className: "editors" }, writers.map((writer) => h(WriterPane, { key: writer.label, writer, names })));
}
