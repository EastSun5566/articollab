// @ts-check
/** @typedef {{id: string, original: string, replacement: string} & (
 *   {status: "pending" | "applied"} | {status: "conflict", current: string | null, reason: string}
 * )} TextProposal */
/** @typedef {{
 *   editor: Awaited<ReturnType<typeof import("./editor.js").createRichEditor>>,
 *   sync: { doc: import("@articollab/core").ClientDocument<typeof import("./schema.js").Note.definition> },
 *   network: { fetch: typeof fetch },
 * }} Writer */
/** @typedef {{ proposal: TextProposal | null, error?: string | undefined }} ProposalReply */

/** @param {unknown} value @returns {ProposalReply} */
function readProposalReply(value) {
  if (typeof value === "object" && value !== null && "proposal" in value) {
    const error = "error" in value && typeof value.error === "string" ? value.error : undefined;
    const proposal = value.proposal;
    if (proposal === null) return { proposal, error };
    if (typeof proposal === "object" && proposal !== null && "id" in proposal && typeof proposal.id === "string" &&
        "original" in proposal && typeof proposal.original === "string" &&
        "replacement" in proposal && typeof proposal.replacement === "string" && "status" in proposal) {
      const { id, original, replacement, status } = proposal;
      if (status === "pending" || status === "applied") return { proposal: { id, original, replacement, status }, error };
      if (status === "conflict" && "reason" in proposal && typeof proposal.reason === "string" &&
          "current" in proposal && (typeof proposal.current === "string" || proposal.current === null)) {
        return { proposal: { id, original, replacement, status, reason: proposal.reason, current: proposal.current }, error };
      }
    }
  }
  throw new Error("Unexpected proposal response.");
}

/** Captures the current selection with boundaries bound to its own first and last elements.
 * @param {Writer} writer */
function selectedText(writer) {
  const selection = writer.editor.selectionCursors();
  if (selection === undefined) throw new Error("Finish composing before selecting text.");
  if (selection.cell !== undefined || selection.cells !== undefined) throw new Error("Select text outside tables.");
  const { body } = writer.sync.doc.state;
  const from = body.cursorIndex(selection.from), to = body.cursorIndex(selection.to);
  if (from === undefined || to === undefined || to <= from || to - from > 512) {
    throw new Error("Select nonempty text of at most 512 characters.");
  }
  const runs = body.toDelta(from, to - from);
  const original = runs.map(({ insert }) => (typeof insert === "string" ? insert : "")).join("");
  if (/[\r\n\u2028\u2029]/u.test(original) || runs.some(({ insert, attributes }) => typeof insert !== "string" ||
    (attributes !== undefined && Object.keys(attributes).length > 0))) {
    throw new Error("Select plain text within one paragraph.");
  }
  return { original, start: body.cursorAt(from, "right"), end: body.cursorAt(to, "left") };
}

/** @param {HTMLElement} root @param {string} url @param {string} documentId
 * @param {(label: "A" | "B") => Writer | undefined} getWriter */
export function mountProposalPanel(root, url, documentId, getWriter) {
  const panel = document.createElement("section");
  panel.className = "proposal";
  const heading = document.createElement("h2");
  heading.textContent = "Replacement proposal";
  const hint = document.createElement("p");
  hint.className = "message";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const details = document.createElement("dl");

  /** @param {string} name */
  function row(name) {
    const label = document.createElement("dt");
    label.textContent = name;
    const value = document.createElement("dd");
    details.append(label, value);
    return { label, value };
  }
  const original = row("Original");
  const suggested = row("Suggested replacement");
  const current = row("Current text");
  const field = document.createElement("label");
  const replacement = document.createElement("input");
  replacement.type = "text";
  replacement.required = true;
  field.append("Replacement text ", replacement);

  const actions = document.createElement("div");
  actions.className = "controls";
  /** @param {string} label */
  function button(label) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    actions.append(element);
    return element;
  }
  const propose = button("Propose replacement");
  const approve = button("Approve");
  const revise = button("Revise");
  panel.append(heading, hint, details, field, actions, status);
  root.append(panel);
  const controller = new AbortController();

  /** @type {TextProposal | null} */
  let proposal = null;
  let busy = false;
  function render() {
    const selected = proposal;
    const conflict = selected?.status === "conflict";
    const pending = proposal?.status === "pending";
    details.hidden = proposal === null;
    original.value.textContent = proposal?.original ?? "";
    suggested.value.textContent = proposal?.replacement ?? "";
    current.label.hidden = current.value.hidden = !conflict;
    current.value.textContent = conflict ? selected.current ?? "The original range is no longer available." : "";
    hint.textContent = conflict
      ? "Select the current text in writer B and revise the proposal."
      : "Select text in writer A to propose a replacement. Review and approve it as writer B.";
    field.hidden = pending;
    replacement.disabled = busy || pending;
    propose.hidden = pending || conflict;
    approve.hidden = !pending;
    revise.hidden = !conflict;
    propose.disabled = busy || getWriter("A") === undefined;
    approve.disabled = revise.disabled = busy || getWriter("B") === undefined;
  }

  /** @param {string} path @param {object} [body] @param {Writer} [writer] */
  async function request(path, body, writer) {
    if (busy || controller.signal.aborted) return;
    busy = true;
    render();
    status.textContent = body === undefined ? "Loading proposal…" : "Sending…";
    try {
      const send = writer === undefined ? fetch : writer.network.fetch;
      const response = await send(new URL(path, url), {
        signal: controller.signal,
        ...(body === undefined ? {} : {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId, ...body }),
        }),
      });
      /** @type {ProposalReply} */
      const reply = readProposalReply(await response.json());
      if (!response.ok && response.status !== 409) throw new Error(reply.error ?? "Could not load the proposal.");
      if (reply.proposal?.id !== proposal?.id && reply.proposal !== null) replacement.value = reply.proposal.replacement;
      if (reply.proposal?.status === "applied" && proposal?.status !== "applied") replacement.value = "";
      proposal = reply.proposal;
      status.textContent = reply.error ?? (proposal?.status === "conflict" ? proposal.reason
        : proposal?.status === "applied" ? "Replacement applied."
        : proposal?.status === "pending" ? "Waiting for writer B to approve." : "No proposal yet.");
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      if (!controller.signal.aborted) render();
    }
  }

  /** @param {"A" | "B"} label */
  function submit(label) {
    if (!replacement.reportValidity()) return;
    const writer = getWriter(label);
    if (writer === undefined) return;
    try {
      const target = selectedText(writer);
      void request("/proposal", {
        ...target, replacement: replacement.value,
        ...(label === "B" && proposal !== null ? { replaces: proposal.id } : {}),
      }, writer);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
    }
  }
  propose.addEventListener("click", () => { submit("A"); });
  revise.addEventListener("click", () => { submit("B"); });
  approve.addEventListener("click", () => {
    const writer = getWriter("B");
    if (writer !== undefined && proposal?.status === "pending") {
      void request("/proposal/approve", { id: proposal.id }, writer);
    }
  });

  void request("/proposal");
  return () => { controller.abort(); panel.remove(); };
}
