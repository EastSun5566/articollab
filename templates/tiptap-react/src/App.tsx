import { useEffect } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import type { PresenceSyncClient, SyncStatus } from "@articollab/sync";
import { usePeers, useSyncStatus } from "@articollab/react";
import { ArticollabText, isComposing, selectionCursors, setRemoteSelections } from "@articollab/tiptap";
import type { Shape } from "./schema.ts";
import { selectionOf, type Presence } from "./presence.ts";

type Sync = PresenceSyncClient<Shape, Presence>;

/** The note's editor, the writer's sync status, and the other writers' carets. */
export function App({ sync, documentId }: { sync: Sync; documentId: string }) {
  const { status } = useSyncStatus(sync);
  const peers = usePeers(sync);

  const editor = useEditor({
    extensions: [
      // Articollab keeps the undo history and the document's shape, so turn these two off.
      StarterKit.configure({ undoRedo: false, trailingNode: false, link: { openOnClick: false } }),
      ArticollabText.configure({ document: sync.doc, path: "body", remoteSelections: { caret } }),
    ],
    editorProps: { attributes: { class: "editor", "aria-label": "Note" } },
  }, [sync]);

  // Share this writer's selection, so the others can draw its caret.
  useEffect(() => {
    const share = () => {
      if (isComposing(editor.view)) return;
      sync.presence.set({ selection: selectionCursors(editor.state) ?? null });
    };
    share();
    editor.on("transaction", share);
    return () => { editor.off("transaction", share); };
  }, [editor, sync]);

  // Draw the other writers' selections where their text is.
  useEffect(() => {
    setRemoteSelections(editor.view, [...peers].flatMap(([clientId, state]) => {
      const selection = selectionOf(state);
      return selection === null ? [] : [{ label: `Writer ${clientId}`, selection }];
    }));
  }, [editor, peers]);

  return (
    <main>
      <header>
        <h1>{documentId}</h1>
        <span className="status" data-status={status}>{statusText(status)}</span>
        <span className="peers">{peers.size === 1 ? "1 other writer" : `${peers.size} other writers`}</span>
      </header>
      <EditorContent editor={editor} />
      <p className="hint">Open this page in another window and type in both. Try <code>/another-note</code> for a new document.</p>
    </main>
  );
}

function statusText(status: SyncStatus): string {
  switch (status) {
    case "idle": return "Saved";
    case "syncing": return "Saving…";
    case "retrying": return "Offline: your edits are kept and sent when the connection returns";
    // Only once authorize() in server/ returns readOnly for someone.
    case "read-only": return "You can only read now: your unsent edits are kept";
    case "blocked": return "An edit could not be applied after a change from elsewhere";
    default: return `Stopped (${status}): reload the page`;
  }
}

/** Another writer's caret, labeled. */
function caret(label: string): HTMLElement {
  const element = document.createElement("span");
  element.className = "remote-caret";
  element.dataset.label = label;
  element.setAttribute("aria-hidden", "true");
  return element;
}
