import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { connectSync, createWebSocketTransport, openIndexedDbStore } from "@articollab/sync";
import { Review } from "./schema.ts";
import { presenceSchema } from "./presence.ts";
import { App } from "./App.tsx";
import { watchRefusals } from "./refusals.ts";
import { startOrRecover, type CheckpointRecovery } from "./checkpoint-recovery.ts";

// Each path is a document: /welcome, /meeting-notes, … Names starting with "." are the server's own files.
const documentId = decodeURIComponent(location.pathname.slice(1)) || "welcome";
if (!/^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,199}$/.test(documentId)) throw new Error(`Not a document name: ${documentId}`);

const root = createRoot(document.getElementById("root")!);
let leaving = false;
let close: (() => void) | undefined;
addEventListener("pagehide", () => {
  leaving = true;
  close?.();
}, { once: true });
addEventListener("pageshow", (event) => {
  if (event.persisted && leaving) location.reload();
});

try {
  // Unsent edits and this writer's session survive a reload. With slots, each open tab is its own writer.
  const store = await openIndexedDbStore({ database: "articollab-review", key: documentId, slots: 8 });
  close = () => store.close();
  if (leaving) {
    store.close();
  } else {
    const recovery = await startOrRecover(Review, store, async () => {
      if (leaving) return;
      try {
        const socket = new URL(`/sync/${encodeURIComponent(documentId)}/socket`, location.href);
        socket.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        // Made once, outside React, so StrictMode or a re-render never opens a second writer.
        const sync = await connectSync(Review, {
          transport: createWebSocketTransport({ url: socket }),
          store,
          presence: { schema: presenceSchema },
        });
        close = () => sync.close();
        const refusals = watchRefusals(sync.doc);
        if (leaving) sync.close();
        else root.render(<StrictMode><App sync={sync} refusals={refusals} documentId={documentId} /></StrictMode>);
      } catch (error) {
        showStartupError("Could not start syncing", error);
      }
    });
    if (recovery !== undefined && !leaving) {
      root.render(<RecoveryScreen recovery={recovery} filename={`${documentId}-slot-${store.slot}-checkpoint.json`} />);
    }
  }
} catch (error) {
  showStartupError("Could not open the saved draft", error);
}

function showStartupError(title: string, error: unknown): void {
  if (leaving) return;
  root.render(<main>
    <h1>{title}</h1>
    <p role="alert">{error instanceof Error ? error.message : "An unexpected error occurred."}</p>
    <button type="button" onClick={() => location.reload()}>Reload</button>
  </main>);
}

function RecoveryScreen({ recovery, filename }: { recovery: CheckpointRecovery; filename: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function download(): void {
    if (leaving) return;
    const file = new Blob([JSON.stringify(recovery.saved)], { type: "application/json" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function discard(): void {
    if (leaving) return;
    const started = recovery.discard(() => window.confirm("Permanently discard this writer's saved draft and start fresh?"));
    if (started === undefined) return;
    setBusy(true);
    setError(undefined);
    void started.catch((cause: unknown) => {
      if (leaving) return;
      setError(cause instanceof Error ? cause.message : "The browser could not delete the saved checkpoint.");
      setBusy(false);
    });
  }

  return <main>
    <h1>Recover your saved draft</h1>
    <p>{recovery.reason} The draft for <strong>{documentId}</strong> is still saved in this browser.</p>
    <p>Download a copy to keep the edits for recovery with a compatible version of the app.</p>
    <p><button type="button" onClick={download} disabled={busy}>Download checkpoint</button></p>
    <p><button type="button" onClick={discard} disabled={busy}>Discard and start fresh</button></p>
    {busy && <p role="status">Starting a new writer…</p>}
    {error !== undefined && <p role="alert">{error}</p>}
  </main>;
}
