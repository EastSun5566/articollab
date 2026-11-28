// @ts-check
import { createElement } from "react";
import { createUndoManager } from "@articollab/core";
import { connectSync, createHttpTransport } from "@articollab/sync";
import { createOfflineSwitch } from "../shared/sync-ui.js";
import { App } from "./app.js";
import { editingSchema, Todos } from "./schema.js";

/**
 * Connects two writers to the list `list` on the host at `url` and renders them into `root`. The
 * sync clients are made here, outside React, so that StrictMode or a re-render never opens a second
 * writer session.
 * @param {Element} root @param {string | URL} url @param {string} [list]
 */
export async function mountTodos(root, url, list = "groceries") {
  /** @type {import("./app.js").Writer[]} */
  const writers = [];
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const label of ["Writer A", "Writer B"]) {
    const network = createOfflineSwitch();
    const sync = await connectSync(Todos, {
      // Each list is its own document on the host.
      transport: createHttpTransport({ url: new URL(`/sync/${encodeURIComponent(list)}/`, url), fetch: network.fetch }),
      presence: { schema: editingSchema },
    });
    names.set(sync.doc.checkpoint().clientId, label);
    writers.push({ label, sync, network, history: createUndoManager(sync.doc) });
  }
  // Loaded here: react-dom looks for the DOM as soon as it is imported.
  const { createRoot } = await import("react-dom/client");
  const app = createRoot(root);
  app.render(createElement(App, { writers, names, list, listsUrl: new URL("/lists", url).href }));
  return {
    writers,
    destroy() {
      app.unmount();
      for (const { sync, history } of writers) { history.destroy(); sync.close(); }
    },
  };
}
