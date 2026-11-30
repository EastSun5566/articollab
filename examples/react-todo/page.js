// @ts-check
import { createElement } from "react";
import { createUndoManager } from "@articollab/core";
import { connectSync, createHttpTransport } from "@articollab/sync";
import { createOfflineSwitch } from "../shared/sync-ui.js";
import { App } from "./app.js";
import { editingSchema, Todos } from "./schema.js";

/**
 * Signs in as `user` and returns the session token with the user's name and permission.
 * @param {string | URL} url @param {string} user
 * @returns {Promise<{ token: string, name: string, canEdit: boolean }>}
 */
async function signIn(url, user) {
  const response = await fetch(new URL("/login", url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user }),
  });
  /** @type {unknown} */
  const body = await response.json();
  if (!response.ok || typeof body !== "object" || body === null || !("token" in body) || typeof body.token !== "string" ||
    !("name" in body) || typeof body.name !== "string" || !("canEdit" in body) || typeof body.canEdit !== "boolean") {
    throw new Error(`Could not sign in as ${user}`);
  }
  return { token: body.token, name: body.name, canEdit: body.canEdit };
}

/**
 * Signs in `users[0]` and `users[1]`, connects them as two writers to the list `list` on the host at
 * `url` and renders them into `root`. The sync clients are made here, outside React, so that
 * StrictMode or a re-render never opens a second writer session.
 * @param {Element} root @param {string | URL} url @param {string} [list] @param {readonly [string, string]} [users]
 */
export async function mountTodos(root, url, list = "groceries", users = ["ana", "ben"]) {
  /** @type {import("./app.js").Writer[]} */
  const writers = [];
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const [index, label] of ["Writer A", "Writer B"].entries()) {
    const { token, name, canEdit } = await signIn(url, users[index] ?? "ana");
    const network = createOfflineSwitch();
    const sync = await connectSync(Todos, {
      // Each list is its own document on the host. The session goes with every request: both
      // writers share this page's cookies, so the header tells them apart.
      transport: createHttpTransport({
        url: new URL(`/sync/${encodeURIComponent(list)}/`, url), fetch: network.fetch,
        headers: () => ({ Authorization: `Bearer ${token}` }),
      }),
      presence: { schema: editingSchema },
    });
    names.set(sync.doc.checkpoint().clientId, `${label} (${name})`);
    writers.push({ label, name, canEdit, sync, network, history: createUndoManager(sync.doc) });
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
