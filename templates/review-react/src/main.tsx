import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { decodeClientCheckpoint } from "@articollab/core";
import { connectSync, createWebSocketTransport, openIndexedDbStore } from "@articollab/sync";
import { Review } from "./schema.ts";
import { presenceSchema } from "./presence.ts";
import { App } from "./App.tsx";

// Each path is a document: /welcome, /meeting-notes, … Names starting with "." are the server's own files.
const documentId = decodeURIComponent(location.pathname.slice(1)) || "welcome";
if (!/^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,199}$/.test(documentId)) throw new Error(`Not a document name: ${documentId}`);

// Unsent edits and this writer's session survive a reload. With slots, each open tab is its own writer.
const store = await openIndexedDbStore({ database: "articollab-review", key: documentId, slots: 8 });
// Unsent edits made under another schema version, or a checkpoint this schema cannot read, would be
// refused by the server: start this tab's writer afresh instead.
const saved = await store.load();
if (saved !== undefined && !fromThisVersion(saved)) {
  console.warn("Discarding unsent edits made by an earlier version of this app.");
  await store.clear();
}
const socket = new URL(`/sync/${encodeURIComponent(documentId)}/socket`, location.href);
socket.protocol = location.protocol === "https:" ? "wss:" : "ws:";
// Made once, outside React, so StrictMode or a re-render never opens a second writer.
const sync = await connectSync(Review, {
  transport: createWebSocketTransport({ url: socket }),
  store,
  presence: { schema: presenceSchema },
});
addEventListener("pagehide", () => { sync.close(); });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App sync={sync} documentId={documentId} />
  </StrictMode>,
);

function fromThisVersion(saved: unknown): boolean {
  try {
    return decodeClientCheckpoint(Review, saved).pendingBatches.every((batch) => batch.version === Review.version);
  } catch {
    return false;
  }
}
