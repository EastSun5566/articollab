import { useState } from "react";
import type { SyncClient } from "@articollab/sync";
import type { Shape } from "./schema.ts";

/**
 * The way out for a blocked writer. When the server refuses a move, a later edit that builds on it,
 * such as placing another card after the moved one, can never apply. The writer cannot edit, not even
 * after a reload, until it gives up what the server has not accepted. Only the writer can decide that.
 */
export function Blocked({ sync, blocked }: { sync: SyncClient<Shape>; blocked: boolean }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!blocked && !busy) return null;

  async function discard(): Promise<void> {
    const count = sync.doc.checkpoint().pendingBatches.length;
    if (!window.confirm(`Discard ${count === 1 ? "1 edit that is" : `${count} edits that are`} not saved?`)) return;
    setBusy(true);
    setFailed(false);
    try {
      await sync.rejectPending();
    } catch {
      // The connection failed. The edits are kept, and the button tries again.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="message" role="alert">
      One of your edits was undone, and later ones depend on it. To go on editing, discard the ones that are not saved.{" "}
      <button type="button" onClick={() => { void discard(); }} disabled={busy}>Discard unsaved edits</button>
      {failed && " Could not reach the server. Try again."}
    </div>
  );
}
