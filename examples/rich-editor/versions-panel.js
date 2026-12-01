// @ts-check
/** @typedef {{ number: number, name: string, serverSeq: number, savedAt: string }} Version */

/** @param {unknown} value @returns {value is Version} */
function isVersion(value) {
  return typeof value === "object" && value !== null &&
    "number" in value && typeof value.number === "number" && "name" in value && typeof value.name === "string" &&
    "serverSeq" in value && typeof value.serverSeq === "number" && "savedAt" in value && typeof value.savedAt === "string";
}

/** The error a reply carries, if any. @param {unknown} body */
function errorOf(body) {
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : undefined;
}

/**
 * Saves named versions of the document on the server, previews them, and restores one as a new
 * change that both writers receive.
 * @param {HTMLElement} root @param {string} url @param {string} documentId
 */
export function mountVersionsPanel(root, url, documentId) {
  const panel = document.createElement("section");
  panel.className = "versions";
  const heading = document.createElement("h2");
  heading.textContent = "Versions";
  const hint = document.createElement("p");
  hint.className = "message";
  hint.textContent = "Save the text as a named version. Restoring one is a new change: both writers receive it, and edits made meanwhile merge with it.";
  const form = document.createElement("form");
  form.className = "controls";
  const field = document.createElement("label");
  const name = document.createElement("input");
  name.type = "text";
  name.required = true;
  name.maxLength = 80;
  field.append("Version name ", name);
  const save = document.createElement("button");
  save.type = "submit";
  save.textContent = "Save version";
  form.append(field, save);
  const list = document.createElement("ol");
  const preview = document.createElement("figure");
  preview.hidden = true;
  const caption = document.createElement("figcaption");
  const text = document.createElement("pre");
  text.setAttribute("aria-label", "Version preview");
  preview.append(caption, text);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.append(heading, hint, form, list, preview, status);
  root.append(panel);
  const controller = new AbortController();
  let busy = false;

  /** @param {string} path @param {object} [body] */
  async function call(path, body) {
    const response = await fetch(new URL(path, url), {
      signal: controller.signal,
      ...(body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId, ...body }),
      }),
    });
    /** @type {unknown} */
    const reply = await response.json();
    if (!response.ok) throw new Error(errorOf(reply) ?? "The server could not answer.");
    return reply;
  }

  /** Runs one request at a time, and shows its outcome. @param {() => Promise<string>} work */
  async function run(work) {
    if (busy || controller.signal.aborted) return;
    busy = true;
    for (const button of panel.querySelectorAll("button")) button.disabled = true;
    try { status.textContent = await work(); }
    catch (error) { if (!controller.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error); }
    finally {
      busy = false;
      if (!controller.signal.aborted) for (const button of panel.querySelectorAll("button")) button.disabled = false;
    }
  }

  /** @param {readonly Version[]} versions */
  function render(versions) {
    list.replaceChildren(...versions.map((version) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${version.name} (commit ${version.serverSeq}, ${new Date(version.savedAt).toLocaleTimeString()}) `;
      /** @param {string} title @param {() => Promise<string>} work */
      const button = (title, work) => {
        const element = document.createElement("button");
        element.type = "button";
        element.textContent = title;
        element.setAttribute("aria-label", `${title} ${version.name}`);
        element.addEventListener("click", () => { void run(work); });
        return element;
      };
      item.append(label,
        button("Preview", async () => {
          const reply = await call(`/versions/${version.number}`);
          const body = typeof reply === "object" && reply !== null && "text" in reply && typeof reply.text === "string" ? reply.text : "";
          caption.textContent = `Preview of ${version.name}`;
          text.textContent = body;
          preview.hidden = false;
          return `Showing ${version.name}.`;
        }),
        button("Restore", async () => {
          const reply = await call(`/versions/${version.number}/restore`, {});
          const serverSeq = typeof reply === "object" && reply !== null && "serverSeq" in reply ? reply.serverSeq : null;
          return typeof serverSeq === "number"
            ? `Restored ${version.name} as commit ${serverSeq}.`
            : `The text already reads as ${version.name}.`;
        }));
      return item;
    }));
  }

  async function refresh() {
    const reply = await call("/versions");
    const versions = typeof reply === "object" && reply !== null && "versions" in reply && Array.isArray(reply.versions)
      ? reply.versions.filter(isVersion) : [];
    render(versions);
    return versions;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
      await call("/versions", { name: name.value });
      const saved = name.value.trim();
      name.value = "";
      await refresh();
      return `Saved ${saved}.`;
    });
  });

  void run(async () => (await refresh()).length === 0 ? "No versions yet." : "");
  return () => { controller.abort(); panel.remove(); };
}
