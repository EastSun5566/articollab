import { useEffect, useLayoutEffect, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import type { PresenceSyncClient, SyncStatus } from "@articollab/sync";
import { usePeers, useSyncStatus } from "@articollab/react";
import { ArticollabText, isComposing, selectionCursors, setRemoteSelections } from "@articollab/tiptap";
import type { Shape } from "./schema.ts";
import { selectionOf, type Presence } from "./presence.ts";
import { downloadCheckpoint, syncStopped } from "./checkpoint-recovery.ts";
import { Board } from "./Board.tsx";
import { Proposals } from "./Proposals.tsx";
import type { Refusals } from "./refusals.ts";

type Sync = PresenceSyncClient<Shape, Presence>;

/** The note's editor with the other writers' carets, the board, the proposals, and the writer's sync status. */
export function App({ sync, refusals, documentId }: { sync: Sync; refusals: Refusals; documentId: string }) {
  const { status, readOnly } = useSyncStatus(sync);
  const stopped = syncStopped(status);
  const editable = !stopped && !readOnly && status !== "blocked" && sync.doc.replayConflict === null;
  const [unsent, setUnsent] = useState<string>();
  const peers = usePeers(sync);

  const editor = useEditor({
    editable,
    extensions: [
      // Articollab keeps the undo history and the document's shape, so turn these two off.
      StarterKit.configure({ undoRedo: false, trailingNode: false, link: { openOnClick: false } }),
      ArticollabText.configure({
        document: sync.doc, path: "body", remoteSelections: { caret },
        // Check at the time of the edit, even before React renders a stopped client.
        canEdit: () => !syncStopped(sync.status),
        onUnsentComposition: setUnsent,
      }),
    ],
    editorProps: { attributes: { class: "editor", "aria-label": "Note" } },
  }, [sync]);

  useLayoutEffect(() => { editor.setEditable(editable, false); }, [editor, editable]);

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
      {stopped && (
        <div role="alert">
          <p>Editing has stopped. Your latest edits may only be on this page. Download the draft before reloading or leaving.</p>
          <button type="button" onClick={() => downloadCheckpoint(sync.doc.checkpoint(), `${documentId}-draft.json`)}>
            Download draft
          </button>
        </div>
      )}
      {unsent !== undefined && <p role="alert">Copy this input separately. It could not be added to the draft. <strong>{unsent}</strong></p>}
      <EditorContent editor={editor} />
      <fieldset disabled={!editable} aria-label="Review tools">
        <Proposals doc={sync.doc} editor={editor} documentId={documentId} />
        <Board doc={sync.doc} refusals={refusals} />
      </fieldset>
      <p className="hint">Open this page in another browser, or a private window, to approve as someone else. Try <code>/another-document</code> for a new document.</p>
    </main>
  );
}

function statusText(status: SyncStatus): string {
  switch (status) {
    case "idle": return "Saved";
    // Blocked only until the edits that depend on a refused one are cancelled, see refusals.ts.
    case "syncing": case "blocked": return "Saving…";
    case "retrying": return "Offline: your edits are kept and sent when the connection returns";
    // Only once authorize() in server/ returns readOnly for someone.
    case "read-only": return "You can only read now: your unsent edits are kept";
    case "failed": return "Sync failed";
    case "gap": return "Sync history unavailable";
    case "closed": return "Sync closed";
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
