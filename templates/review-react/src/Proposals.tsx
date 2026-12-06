import { useState } from "react";
import type { Editor } from "@tiptap/react";
import type { ClientDocument } from "@articollab/core";
import { useCollection } from "@articollab/react";
import { selectionCursors } from "@articollab/tiptap";
import { approve, describe, proposeMove, proposeReplacement, rangeOf, writerOf } from "./proposals.ts";
import { COLUMN_NAMES, COLUMNS, type Column, type Proposal, type Shape } from "./schema.ts";

type Props = { readonly doc: ClientDocument<Shape>; readonly editor: Editor; readonly documentId: string };

/**
 * Proposals are part of the document, so everyone sees them, and a writer can propose offline. Approval
 * asks the server, which checks the document as it is then and applies the change in the same batch
 * that marks the proposal applied.
 */
export function Proposals({ doc, editor, documentId }: Props) {
  const proposals = useCollection(doc, "proposals");
  const [replacement, setReplacement] = useState("");
  const [message, setMessage] = useState("");

  /** Proposes replacing the editor's selection, or revises the proposal `replaces` with it. */
  function replaceSelection(replaces?: string) {
    const selection = selectionCursors(editor.state);
    const range = selection === undefined ? "Select the text to replace." : rangeOf(doc, selection);
    if (typeof range === "string") { setMessage(range); return; }
    try {
      proposeReplacement(doc, range, replacement.trim(), replaces);
      setMessage("");
      setReplacement("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <section aria-label="Proposals">
      <h2>Proposals</h2>
      <form className="row" onSubmit={(event) => { event.preventDefault(); replaceSelection(); }}>
        <input value={replacement} onChange={(event) => { setReplacement(event.target.value); }}
          placeholder="Replacement text" aria-label="Replacement text" />
        <button type="submit">Propose replacement</button>
      </form>
      <p className="hint">Select text in the note, enter what should replace it, and propose. Someone else approves it.</p>
      {message !== "" && <p className="message" role="status">{message}</p>}
      <ul className="proposals">
        {Object.entries(proposals).map(([key, proposal]) => (
          <Item key={key} id={key} proposal={proposal} doc={doc} documentId={documentId}
            onMessage={setMessage} onRevise={() => { replaceSelection(key); }} />
        ))}
      </ul>
    </section>
  );
}

function Item({ id, proposal, doc, documentId, onMessage, onRevise }: {
  id: string; proposal: Proposal; doc: ClientDocument<Shape>; documentId: string;
  onMessage: (message: string) => void; onRevise: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const mine = proposal.by === writerOf(doc);
  // For a revised move: the columns the card is not in, the one refused last.
  const others = proposal.kind === "move" && proposal.status === "conflict"
    ? COLUMNS.filter((column) => column !== proposal.current).sort((left, right) => Number(left === proposal.toColumn) - Number(right === proposal.toColumn))
    : [];
  const [target, setTarget] = useState<Column | undefined>(undefined);
  const to = target !== undefined && others.includes(target) ? target : others[0];

  return (
    <li className="proposal" data-status={proposal.status}>
      <span>{describe(proposal)}</span>
      <span className="by">{mine ? "by you" : `by ${proposal.by}`}</span>
      <span className="state">{proposal.status === "conflict"
        ? `Conflict: ${proposal.reason}${proposal.current === null ? "" : ` Now: “${proposal.kind === "move" ? COLUMN_NAMES[proposal.current as Column] : proposal.current}”.`}` // oxlint-disable-line typescript/no-unsafe-type-assertion -- A move's current is a column.
        : proposal.status === "applied" ? "Applied" : "Waiting for approval"}</span>
      <span className="row">
        {proposal.status === "pending" && !mine && (
          <button type="button" disabled={busy} onClick={() => {
            setBusy(true);
            void approve(documentId, id).then((result) => { onMessage(result.ok ? "" : result.error); },
              () => { onMessage("Could not reach the server. Approving again is safe."); })
              .finally(() => { setBusy(false); });
          }}>Approve</button>
        )}
        {proposal.status === "conflict" && proposal.kind === "replace" && (
          <button type="button" onClick={onRevise}>Revise with selection</button>
        )}
        {proposal.status === "conflict" && proposal.kind === "move" && proposal.current !== null && to !== undefined && (
          <>
            <select value={to} onChange={(event) => { setTarget(event.target.value as Column); }} aria-label="Revised destination">
              {others.map((column) => <option key={column} value={column}>{COLUMN_NAMES[column]}</option>)}
            </select>
            <button type="button" onClick={() => {
              try { proposeMove(doc, proposal.cardId, to, id); onMessage(""); }
              catch (error) { onMessage(error instanceof Error ? error.message : String(error)); }
            }}>Revise</button>
          </>
        )}
        {mine && proposal.status !== "applied" && (
          <button type="button" onClick={() => { doc.state.proposals.delete(id); }}>Withdraw</button>
        )}
      </span>
    </li>
  );
}
