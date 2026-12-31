// @ts-check
import { createUndoManager } from "@articollab/core";
import { connectSync, createWebSocketTransport } from "@articollab/sync";
import { Note } from "./schema.js";
import { mountProposalPanel } from "./proposal-panel.js";
import { mountVersionsPanel } from "./versions-panel.js";
import { selectionOf, selectionSchema } from "../shared/presence.js";
import { createOfflineSwitch, describeSync } from "../shared/sync-ui.js";
import { openWriterStore, readDocumentId } from "../shared/writer-store.js";

const DATABASE = "articollab-rich-editor";
const WRITERS = ["A", "B"];

/** @param {URL} url @param {import("@articollab/sync").IndexedDbCheckpointStore} store */
async function startWriter(url, store) {
  const network = createOfflineSwitch();
  const transport = createWebSocketTransport({ url, WebSocket: network.WebSocket });
  const offlineKey = `articollab-rich-editor:offline:${store.key}`;
  try {
    // A stale switch must not prevent registration if the saved writer has been cleared.
    const savedStore = sessionStorage.getItem(offlineKey) === "1" ? {
      ...store,
      async load() {
        const checkpoint = await store.load();
        if (checkpoint === undefined) sessionStorage.removeItem(offlineKey);
        else network.set(true);
        return checkpoint;
      },
    } : store;
    const sync = await connectSync(Note, { pollInterval: 1000, presence: { schema: selectionSchema },
      transport, store: savedStore });
    return { sync, network, offlineKey };
  } catch (error) {
    transport.close?.();
    store.close();
    throw error;
  }
}

/** @param {readonly import("./editor.js").RemoteStatus[]} statuses @param {readonly string[]} labels */
function describePresence(statuses, labels) {
  return labels.map((label) => {
    const status = statuses.find((entry) => entry.label === label);
    if (status === undefined) return label + " has not shared a position.";
    return status.resolved ? label + "'s caret is shown." : label + "'s position is in content this writer has not synced yet.";
  }).join(" ");
}

/** @param {{details: HTMLPreElement, sync: {doc: {checkpoint(): unknown}}}} pane */
function inspect(pane) {
  try { pane.details.textContent = JSON.stringify(pane.sync.doc.checkpoint(), null, 2); }
  catch (error) { pane.details.textContent = "Checkpoint unavailable: " + String(error); }
  pane.details.hidden = false;
}

/** Toolbar buttons: command, label, title. */
const TOOLS = /** @type {const} */ ([
  ["bold", "B", "Bold (Ctrl+B)"], ["italic", "I", "Italic (Ctrl+I)"], ["code", "Code", "Code (Ctrl+E)"], ["link", "Link", "Link (Ctrl+K)"],
  ["image", "Image", "Insert an image, or describe the selected one"], ["rule", "Rule", "Horizontal rule"],
  ["heading1", "H1", "Heading 1 (Ctrl+Alt+1)"], ["heading2", "H2", "Heading 2 (Ctrl+Alt+2)"], ["heading3", "H3", "Heading 3 (Ctrl+Alt+3)"],
  ["bullets", "• List", "Bullet list (Ctrl+Shift+8)"], ["numbers", "1. List", "Numbered list (Ctrl+Shift+7)"],
  ["tasks", "☐ Tasks", "Task list (Ctrl+Shift+9)"],
  ["quote", "Quote", "Quote"], ["codeBlock", "{ }", "Code block"], ["table", "Table", "Insert a table"], ["undo", "Undo", "Undo (Ctrl+Z)"], ["redo", "Redo", "Redo (Ctrl+Shift+Z)"],
]);

/** The buttons shown while the selection is in a table. */
const TABLE_TOOLS = /** @type {const} */ ([
  ["addRow", "+ Row", "Add a row below"], ["addColumn", "+ Column", "Add a column to the right"],
  ["rowUp", "Row ↑", "Move the row up"], ["rowDown", "Row ↓", "Move the row down"], ["headerRow", "Header row", "Make the first row a header, or an ordinary row"],
  ["deleteRow", "− Row", "Delete the row"], ["deleteColumn", "− Column", "Delete the column"], ["deleteTable", "Delete table", "Delete the table"],
]);

/** Mounts two writers into `root`, synced with the host at `url`.
 * @param {HTMLElement} root @param {string} url
 */
export async function mountRichEditors(root, url) {
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = "Opening two writer sessions…";
  const columns = document.createElement("div");
  columns.className = "editors";
  root.append(status, columns);
  /** @type {{sync: import("@articollab/sync").PresenceSyncClient<typeof Note.definition,
   *   import("../shared/presence.js").SelectionPresence>,
   * label: string, network: ReturnType<typeof createOfflineSwitch>, editor: ReturnType<typeof import("./editor.js").createRichEditor>, details: HTMLPreElement, cleanup: () => void,
   * history: import("@articollab/core").UndoManager}[]} */
  const panes = [];
  let destroyed = false, failed = false;
  /** @type {(() => void) | undefined} */
  let destroyProposal;
  /** @type {(() => void) | undefined} */
  let destroyVersions;
  const socketUrl = new URL("/sync/socket", url);
  socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
  /** @type {unknown} */
  let failure;
  /** Writer labels by client ID, for naming remote carets. @type {Map<string, string>} */
  const labels = new Map();

  /** A binding failure stops the page; the sync clients keep their checkpoints. @param {unknown} error */
  function stop(error) {
    if (!failed) { failed = true; failure = error; }
    for (const pane of panes) { pane.sync.close(); queueMicrotask(() => { pane.editor.setReadOnly(true); }); }
    status.textContent = "Stopped: " + (failure instanceof Error ? failure.message : String(failure)) +
      ". Inspect and preserve the current checkpoints. Completed edits were not rolled back.";
    status.dataset.state = "error";
  }
  /** Shares the pane's main selection as cursors. @param {(typeof panes)[number]} pane */
  function publish(pane) {
    if (destroyed || failed || pane.editor.isComposing()) return;
    try { pane.sync.presence.set({ selection: pane.editor.selectionCursors() ?? null }); }
    catch (error) { stop(error); }
  }
  /** Draws the other writers' selections, but not under an input-method composition.
   * @param {(typeof panes)[number]} pane @param {HTMLElement} presenceStatus @param {readonly string[]} others */
  function showPeers(pane, presenceStatus, others) {
    if (destroyed || failed || pane.editor.isComposing()) return;
    const statuses = pane.editor.setRemote([...pane.sync.presence.peers].flatMap(([clientId, state]) => {
      const selection = selectionOf(state);
      return selection === null ? [] : [{ label: labels.get(clientId) ?? clientId, selection }];
    }));
    const text = describePresence(statuses, others);
    if (presenceStatus.textContent !== text) presenceStatus.textContent = text;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    destroyProposal?.();
    destroyVersions?.();
    for (const pane of panes) { pane.sync.close(); pane.cleanup(); pane.history.destroy(); pane.editor.destroy(); }
  }
  try {
    // Loaded here: prosemirror-view looks for the DOM as soon as it is imported.
    const { createRichEditor } = await import("./editor.js");
    const documentId = await readDocumentId(url);
    for (const label of WRITERS) {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = "Writer " + label;
      const store = await openWriterStore({ database: DATABASE, documentId, label, slots: 1 });
      if (store === undefined) {
        const message = document.createElement("p");
        message.textContent = "Open in another tab.";
        section.append(heading, message);
        columns.append(section);
        continue;
      }
      const { sync, network, offlineKey } = await startWriter(socketUrl, store);
      if (destroyed || failed) { sync.close(); break; }
      const { clientId, pendingBatches } = sync.doc.checkpoint();
      const badge = document.createElement("span");
      badge.className = "badge";
      heading.append(" ", badge);
      const identity = document.createElement("p");
      identity.className = "identity";
      identity.textContent = clientId;
      /** @type {Map<import("./editor.js").Command, HTMLButtonElement>} */
      const tools = new Map();
      /** @param {string} name @param {typeof TOOLS | typeof TABLE_TOOLS} buttons */
      const createToolbar = (name, buttons) => {
        const element = document.createElement("div");
        element.className = "toolbar";
        element.setAttribute("role", "toolbar");
        element.setAttribute("aria-label", "Writer " + label + " " + name);
        for (const [key, text, title] of buttons) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = text;
          button.title = title;
          button.className = "tool-" + key;
          // Keep the editor's selection: a click would otherwise move focus first.
          button.addEventListener("mousedown", (event) => { event.preventDefault(); });
          tools.set(key, button);
          element.append(button);
        }
        return element;
      };
      const toolbar = createToolbar("formatting", TOOLS), tableToolbar = createToolbar("table", TABLE_TOOLS);
      tableToolbar.hidden = true;
      const parent = document.createElement("div");
      parent.className = "editor";
      const message = document.createElement("p");
      message.className = "message";
      message.setAttribute("aria-live", "polite");
      const controls = document.createElement("div");
      controls.className = "controls";
      const offlineLabel = document.createElement("label");
      const offline = document.createElement("input");
      offline.type = "checkbox";
      offline.checked = network.offline;
      offlineLabel.append(offline, " Offline");
      const discard = document.createElement("button"), show = document.createElement("button");
      discard.type = show.type = "button";
      discard.textContent = "Discard blocked edits"; show.textContent = "Inspect checkpoint";
      discard.hidden = true;
      const details = document.createElement("pre");
      details.hidden = true;
      const unsent = document.createElement("pre");
      unsent.hidden = true;
      unsent.setAttribute("role", "alert");
      const presenceStatus = document.createElement("p");
      presenceStatus.className = "presence";
      presenceStatus.setAttribute("aria-live", "polite");
      presenceStatus.textContent = "Waiting for other writers' positions…";
      controls.append(offlineLabel, discard, show);
      // Shown after coming back past the server's history: see examples/README.md.
      const resumed = document.createElement("p");
      resumed.className = "message resumed";
      resumed.hidden = true;
      section.append(heading, identity, toolbar, tableToolbar, parent, presenceStatus, controls, message, resumed, unsent, details);
      if (pendingBatches.length > 0) {
        const recovered = document.createElement("p");
        recovered.className = "message";
        recovered.textContent = `Restored ${pendingBatches.length} unsent ${pendingBatches.length === 1 ? "edit" : "edits"}.`;
        section.append(recovered);
      }
      columns.append(section);
      const index = panes.length;
      labels.set(clientId, "Writer " + label);
      const others = WRITERS.filter((other) => other !== label).map((other) => "Writer " + other);

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let refreshing;
      let readOnly = true; // The editor starts read-only until the writer is ready.
      /** @type {ReturnType<typeof createRichEditor> | undefined} */
      let editor;
      function syncChanged() {
        refresh();
        const next = failed || ["blocked", "gap", "failed", "closed"].includes(sync.status);
        if (next === readOnly) return;
        readOnly = next;
        queueMicrotask(() => { if (!destroyed) editor?.setReadOnly(readOnly); });
      }
      // At most every 250 ms: checkpoint() copies the document.
      function refresh() {
        const shown = describeSync(sync.status, sync.push, network.offline);
        badge.textContent = shown.text;
        badge.dataset.state = shown.state;
        discard.hidden = sync.status !== "blocked";
        if (sync.status === "failed") {
          message.textContent = "Sync failed: " + (sync.error instanceof Error ? sync.error.message : String(sync.error)) +
            ". Inspect and preserve the checkpoint.";
          return;
        }
        refreshing ??= setTimeout(() => {
          refreshing = undefined;
          const pending = sync.doc.checkpoint().pendingBatches.length;
          message.textContent = pending === 0 ? "All edits are saved on the server."
            : `${pending} ${pending === 1 ? "edit is" : "edits are"} waiting to be sent.`;
        }, 250);
      }
      const history = createUndoManager(sync.doc, { paths: ["body", "tables", "tableCells"] });
      /** Runs a toolbar command or shortcut; undo throws while this writer's edits are blocked.
       * @param {import("./editor.js").Command} name */
      function command(name) {
        if (readOnly || editor === undefined || editor.isComposing()) return;
        try {
          if (name === "undo") history.undo();
          else if (name === "redo") history.redo();
          else if (name === "link") {
            const address = prompt("Link address (the server keeps only http: and https: links)", "https://");
            if (address !== null && address !== "" && !editor.link(address)) message.textContent = "Select some text first.";
          } else if (name === "image") {
            const selected = editor.selectedImage();
            if (selected !== undefined) {
              const alt = prompt("Image description", typeof selected.alt === "string" ? selected.alt : "");
              if (alt !== null) editor.describeImage(alt);
            } else {
              const src = prompt("Image address (the server keeps only http: and https: images)", "https://");
              if (src !== null && src !== "" && !editor.insertImage(src)) message.textContent = "An image cannot go here.";
            }
          } else {
            // Each of these is its own undo step, also right after typing or another button.
            history.stopCapturing();
            editor.run(name);
            history.stopCapturing();
          }
        } catch (error) { message.textContent = "Not changed: " + (error instanceof Error ? error.message : String(error)); }
        refresh();
      }
      const created = editor = createRichEditor(parent, sync.doc, {
        label: "Writer " + label + " text",
        // The confirmed text of a composition is its own undo step.
        history,
        canEdit: () => !destroyed && !failed && sync.status !== "failed" && sync.status !== "gap",
        onError: stop,
        onChange(change) {
          const pane = panes[index];
          if (pane === undefined) return;
          tableToolbar.hidden = !created.inTable();
          publish(pane);
          if (!change.doc) return;
          details.hidden = true;
          refresh();
          // Other writers' carets may now be in text this writer has.
          queueMicrotask(() => { showPeers(pane, presenceStatus, others); });
        },
        onCommand: command,
        onUnsentComposition(text) {
          unsent.hidden = false;
          unsent.textContent = "The composition could not be saved (" + sync.status + "). Copy the unsent text here:\n" + text;
        },
      });
      const toolClicks = [...tools].map(([name, button]) => {
        const listener = () => { command(name); };
        button.addEventListener("click", listener);
        return () => { button.removeEventListener("click", listener); };
      });
      const updateHistory = () => {
        tools.get("undo")?.toggleAttribute("disabled", !history.canUndo);
        tools.get("redo")?.toggleAttribute("disabled", !history.canRedo);
      };
      const stopHistory = history.on("change", updateHistory);
      updateHistory();
      const stopStatus = sync.on("status", syncChanged), stopPush = sync.on("push", syncChanged);
      // The server no longer had the changes this writer missed: it started again from the server's text.
      const stopRebase = sync.doc.on("change", (event) => {
        if (event.origin !== "rebase") return;
        resumed.hidden = false;
        resumed.textContent = "Back after the server's history moved on: this writer started again from the server's text, " +
          "and kept the edits it had not sent.";
      });
      const stopPeers = sync.presence.on("change", () => { const pane = panes[index]; if (pane !== undefined) showPeers(pane, presenceStatus, others); });
      const onOffline = () => {
        try {
          if (offline.checked) sessionStorage.setItem(offlineKey, "1");
          else sessionStorage.removeItem(offlineKey);
        } catch (error) {
          offline.checked = network.offline;
          stop(error);
          return;
        }
        network.set(offline.checked);
        refresh();
        if (!offline.checked) sync.sync().catch(() => {}); // Like the browser's online event.
      };
      const onDiscard = () => { sync.rejectPending().catch(() => {}).finally(syncChanged); };
      const onShow = () => { const pane = panes[index]; if (pane !== undefined) inspect(pane); };
      offline.addEventListener("change", onOffline); discard.addEventListener("click", onDiscard); show.addEventListener("click", onShow);
      panes.push({ label, sync, network, editor, details, history,
        cleanup() {
          stopStatus(); stopPush(); stopRebase(); stopPeers(); stopHistory();
          for (const removeClick of toolClicks) removeClick();
          clearTimeout(refreshing);
          offline.removeEventListener("change", onOffline); discard.removeEventListener("click", onDiscard); show.removeEventListener("click", onShow);
        },
      });
      syncChanged();
    }
    if (!destroyed && !failed) {
      for (const pane of panes) {
        publish(pane);
        const section = pane.details.parentElement, presence = section?.querySelector(".presence");
        if (presence instanceof HTMLElement) {
          showPeers(pane, presence, WRITERS.filter((label) => label !== pane.label).map((label) => "Writer " + label));
        }
      }
      status.textContent = panes.length === 0 ? "Both writers are open in another tab." : "Ready.";
      if (panes.length > 0) {
        destroyProposal = mountProposalPanel(root, url, documentId, (label) =>
          failed || destroyed ? undefined : panes.find((pane) => pane.label === label));
        destroyVersions = mountVersionsPanel(root, url, documentId);
      }
    }
  } catch (error) { stop(error); }
  return { destroy };
}
