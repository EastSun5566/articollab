// @ts-check
import { connectSync, createHttpTransport } from "@articollab/sync";
import { describeSync } from "../shared/sync-ui.js";
import { MAX_NOTE, Notes } from "./schema.js";

/** @typedef {{ holder: string | null, hosts: { name: string, running: boolean, requests: number }[] }} Status */

/** @param {unknown} value @returns {Status} */
function readStatus(value) {
  if (typeof value !== "object" || value === null || !("holder" in value) || !("hosts" in value) || !Array.isArray(value.hosts)) {
    throw new Error("Unexpected status");
  }
  const holder = typeof value.holder === "string" ? value.holder : null;
  /** @type {readonly unknown[]} */
  const hosts = value.hosts;
  return { holder, hosts: hosts.flatMap((host) => typeof host === "object" && host !== null && "name" in host &&
    typeof host.name === "string" && "running" in host && typeof host.running === "boolean" && "requests" in host &&
    typeof host.requests === "number" ? [{ name: host.name, running: host.running, requests: host.requests }] : []) };
}

/**
 * Two writers on the same list, both through the front, which hands each request to host A or B in
 * turn. The panel shows which host holds the document and lets you stop either one.
 * @param {HTMLElement} root @param {string} url
 */
export async function mountSeveralServers(root, url) {
  const panel = document.createElement("section");
  panel.className = "hosts";
  const holding = document.createElement("p");
  holding.setAttribute("role", "status");
  const list = document.createElement("ul");
  panel.append(holding, list);
  const columns = document.createElement("div");
  columns.className = "writers";
  root.append(panel, columns);

  /** @type {import("@articollab/sync").SyncClient<typeof Notes.definition>[]} */
  const writers = [];
  /** @type {(() => void)[]} */
  const cleanups = [];
  for (const label of ["Writer 1", "Writer 2"]) {
    const sync = await connectSync(Notes, { transport: createHttpTransport({ url: new URL("/sync/notes/", url) }) });
    writers.push(sync);
    const section = document.createElement("section");
    section.setAttribute("aria-label", label);
    const heading = document.createElement("h2");
    const badge = document.createElement("span");
    badge.className = "badge";
    heading.append(label + " ", badge);
    const notes = document.createElement("ol");
    const form = document.createElement("form");
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = MAX_NOTE;
    input.setAttribute("aria-label", label + " note");
    const add = document.createElement("button");
    add.type = "submit";
    add.textContent = "Add";
    form.append(input, add);
    section.append(heading, notes, form);
    columns.append(section);
    const render = () => {
      notes.replaceChildren(...sync.doc.state.notes.toArray().map((note) => {
        const item = document.createElement("li");
        item.textContent = note;
        return item;
      }));
      const shown = describeSync(sync.status, sync.push, false);
      badge.textContent = shown.text;
      badge.dataset.state = shown.state;
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (text === "") return;
      sync.doc.state.notes.push(text);
      input.value = "";
    });
    const stopChange = sync.doc.on("change", render), stopStatus = sync.on("status", render), stopPush = sync.on("push", render);
    cleanups.push(() => { stopChange(); stopStatus(); stopPush(); sync.close(); });
    render();
  }

  const controller = new AbortController();
  /** @param {Status} status */
  function show(status) {
    const forwarding = status.hosts.some((host) => host.running && host.name !== status.holder);
    holding.textContent = status.holder === null ? "No host holds the document right now."
      : `Host ${status.holder} holds the document${forwarding ? ": the other host forwards its requests there." : "."}`;
    list.replaceChildren(...status.hosts.map((host) => {
      const item = document.createElement("li");
      item.textContent = `Host ${host.name}: ${host.running ? "running" : "stopped"}, ${host.requests} requests from the front `;
      const stop = document.createElement("button");
      stop.type = "button";
      stop.textContent = `Stop host ${host.name}`;
      stop.disabled = !host.running || status.hosts.filter((each) => each.running).length < 2;
      stop.addEventListener("click", () => {
        stop.disabled = true;
        void fetch(new URL(`/hosts/${host.name}/stop`, url), { method: "POST", signal: controller.signal }).then(refresh, () => {});
      });
      item.append(stop);
      return item;
    }));
  }
  async function refresh() {
    try { show(readStatus(await (await fetch(new URL("/status", url), { signal: controller.signal })).json())); }
    catch { /* The next refresh tries again. */ }
  }
  const timer = setInterval(() => { void refresh(); }, 500);
  await refresh();
  return {
    writers,
    destroy() {
      clearInterval(timer);
      controller.abort();
      for (const cleanup of cleanups) cleanup();
    },
  };
}
