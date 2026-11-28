// @ts-check
import { COLUMNS } from "./board.js";

/** @typedef {import("./board.js").Column} Column */
/** @typedef {{
 *   fetch: typeof fetch,
 *   selected: () => { column: Column, card: import("./board.js").Card } | undefined,
 * }} Writer */
/** @typedef {{id: string, title: string, fromColumn: Column, toColumn: Column} & (
 *   {status: "pending" | "applied"} | {status: "conflict", currentColumn: Column | null, reason: string}
 * )} MoveProposal */

/** @param {unknown} value @returns {value is Column} */
function isColumn(value) {
  return COLUMNS.some((column) => column === value);
}

/** @param {unknown} value @returns {MoveProposal | null} */
function readProposal(value) {
  if (value === null) return null;
  if (typeof value === "object" && "id" in value && typeof value.id === "string" &&
      "title" in value && typeof value.title === "string" && "fromColumn" in value && isColumn(value.fromColumn) &&
      "toColumn" in value && isColumn(value.toColumn) && "status" in value) {
    const { id, title, fromColumn, toColumn, status } = value;
    if (status === "pending" || status === "applied") return { id, title, fromColumn, toColumn, status };
    if (status === "conflict" && "currentColumn" in value && (value.currentColumn === null || isColumn(value.currentColumn)) &&
        "reason" in value && typeof value.reason === "string") {
      return { id, title, fromColumn, toColumn, status, currentColumn: value.currentColumn, reason: value.reason };
    }
  }
  throw new Error("Unexpected proposal response.");
}

/** @param {HTMLElement} root @param {string} url @param {string} documentId
 * @param {ReadonlyMap<string, Writer>} writers @param {Record<Column, string>} columnNames */
export function mountMoveProposal(root, url, documentId, writers, columnNames) {
  const panel = document.createElement("section");
  panel.className = "proposal";
  const heading = document.createElement("h2");
  heading.id = "move-proposal-heading";
  heading.textContent = "Move proposal";
  panel.setAttribute("aria-labelledby", heading.id);
  const hint = document.createElement("p");
  const summary = document.createElement("p");
  const status = document.createElement("p");
  status.setAttribute("role", "status");

  const form = document.createElement("form");
  form.setAttribute("aria-labelledby", heading.id);
  form.method = "post";
  form.action = new URL("/proposal", url).href;
  const label = document.createElement("label");
  label.htmlFor = "move-destination";
  label.textContent = "Destination column";
  const destination = document.createElement("select");
  destination.id = label.htmlFor;
  destination.name = "toColumn";
  for (const column of COLUMNS) destination.add(new Option(columnNames[column], column));
  destination.value = "doing";
  const submit = document.createElement("button");
  submit.type = "submit";
  form.append(label, destination, submit);
  const approve = document.createElement("button");
  approve.type = "button";
  approve.textContent = "Approve";
  panel.append(heading, hint, summary, form, approve, status);
  root.append(panel);

  const controller = new AbortController();
  /** @type {MoveProposal | null} */
  let proposal = null;
  let busy = false;

  function render() {
    const selected = proposal;
    const conflict = selected?.status === "conflict";
    const pending = selected?.status === "pending";
    hint.textContent = conflict
      ? "Select a card in Writer B, choose its destination, then revise the proposal."
      : pending ? "Writer B can approve. A move into Doing requires an open slot."
      : "Select a card in Writer A and choose its destination. Approval can move a card into Doing when fewer than two cards are there.";
    summary.hidden = selected === null;
    summary.textContent = selected === null ? "" :
      `“${selected.title}” · ${columnNames[selected.fromColumn]} → ${columnNames[selected.toColumn]}` +
      (conflict ? ` · ${selected.reason} Current column: ${selected.currentColumn === null ? "unavailable" : columnNames[selected.currentColumn]}.` : "");
    form.hidden = pending;
    submit.textContent = conflict ? "Revise" : "Propose move";
    submit.disabled = busy || !writers.has(conflict ? "B" : "A");
    destination.disabled = submit.disabled;
    approve.hidden = !pending;
    approve.disabled = busy || !writers.has("B");
  }

  /** @param {string} path @param {{writer: Writer, body: object}} [action] */
  async function request(path, action) {
    if (busy || controller.signal.aborted) return;
    busy = true;
    render();
    status.textContent = action === undefined ? "Loading proposal…" : "Sending…";
    try {
      const send = action?.writer.fetch ?? fetch;
      const response = await send(new URL(path, url), {
        signal: controller.signal,
        ...(action === undefined ? {} : {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId, ...action.body }),
        }),
      });
      /** @type {unknown} */
      const reply = await response.json();
      if (controller.signal.aborted) return;
      if (typeof reply !== "object" || reply === null || !("proposal" in reply)) throw new Error("Unexpected proposal response.");
      proposal = readProposal(reply.proposal);
      const error = "error" in reply && typeof reply.error === "string" ? reply.error : undefined;
      status.textContent = error ?? (proposal?.status === "conflict" ? "Revise and approve again to move the card."
        : proposal?.status === "applied" ? "Move applied."
        : proposal?.status === "pending" ? "Waiting for Writer B to approve."
        : response.ok ? "No proposal yet." : "Could not load the proposal.");
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      if (!controller.signal.aborted) render();
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy || proposal?.status === "pending") return;
    const revising = proposal?.status === "conflict" ? proposal : undefined;
    const writer = writers.get(revising === undefined ? "A" : "B");
    if (writer === undefined) return;
    const selected = writer.selected();
    if (selected === undefined) {
      status.textContent = `Select a card in Writer ${revising === undefined ? "A" : "B"} first.`;
      return;
    }
    const toColumn = destination.value;
    if (!isColumn(toColumn) || selected.column === toColumn) {
      status.textContent = "Choose a destination different from the card’s current column.";
      destination.focus();
      return;
    }
    void request("/proposal", { writer, body: {
      cardId: selected.card.id, fromColumn: selected.column, toColumn,
      ...(revising === undefined ? {} : { replaces: revising.id }),
    } });
  });
  approve.addEventListener("click", () => {
    const writer = writers.get("B");
    if (writer !== undefined && proposal?.status === "pending") {
      void request("/proposal/approve", { writer, body: { id: proposal.id } });
    }
  });

  void request("/proposal");
  return () => { controller.abort(); panel.remove(); };
}
