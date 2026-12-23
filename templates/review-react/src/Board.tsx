import { useState, useSyncExternalStore, type ReactNode } from "react";
import type { ClientDocument } from "@articollab/core";
import { useCollection } from "@articollab/react";
import { addCard, hasRoom, moveCard } from "./board.ts";
import { proposeMove } from "./proposals.ts";
import type { Refusals } from "./refusals.ts";
import { COLUMN_NAMES, COLUMNS, isTitle, type Column, type Shape } from "./schema.ts";

/**
 * Three columns of cards. The arrows move a card at once; "Propose" asks someone else to approve the
 * move first. An arrow into a full Doing is off, but another writer can fill Doing at the same time.
 * The server then refuses the move, and the board says why.
 */
export function Board({ doc, refusals }: { doc: ClientDocument<Shape>; refusals: Refusals }) {
  const order = useCollection(doc, "order");
  const cards = useCollection(doc, "cards");
  const refusal = useSyncExternalStore(refusals.subscribe, refusals.current);
  const [title, setTitle] = useState("");

  return (
    <section aria-label="Board">
      <h2>Board</h2>
      <form className="row" onSubmit={(event) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!isTitle(trimmed)) return;
        addCard(doc, trimmed);
        setTitle("");
      }}>
        <input value={title} onChange={(event) => { setTitle(event.target.value); }} placeholder="New card" aria-label="New card title" />
        <button type="submit" disabled={!isTitle(title.trim())}>Add card</button>
      </form>
      {refusal !== undefined && (
        <p className="message" role="alert">{refusal} <button type="button" onClick={refusals.dismiss}>Dismiss</button></p>
      )}
      <div className="board">
        {COLUMNS.map((column, index) => (
          <div key={column} className="column" aria-label={COLUMN_NAMES[column]}>
            <h3>{COLUMN_NAMES[column]}</h3>
            {order.filter((id) => cards[id]?.column === column).map((id) => (
              <Card key={id} doc={doc} id={id} title={cards[id]?.title ?? ""} column={column}
                left={COLUMNS[index - 1]} right={COLUMNS[index + 1]} />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

function Card({ doc, id, title, column, left, right }: {
  doc: ClientDocument<Shape>; id: string; title: string; column: Column; left: Column | undefined; right: Column | undefined;
}) {
  const others = COLUMNS.filter((other) => other !== column);
  const [target, setTarget] = useState<Column>(others[0]!);
  const to = others.includes(target) ? target : others[0]!;
  return (
    <div className="card" aria-label={title}>
      <span>{title}</span>
      <span className="row">
        {left !== undefined && <Arrow doc={doc} id={id} title={title} to={left}>←</Arrow>}
        {right !== undefined && <Arrow doc={doc} id={id} title={title} to={right}>→</Arrow>}
        <select value={to} onChange={(event) => { setTarget(event.target.value as Column); }} aria-label={`Destination for ${title}`}>
          {others.map((other) => <option key={other} value={other}>{COLUMN_NAMES[other]}</option>)}
        </select>
        <button type="button" onClick={() => { proposeMove(doc, id, to); }}>Propose</button>
      </span>
    </div>
  );
}

/** Moves the card at once, unless this writer already sees that its new column is full. */
function Arrow({ doc, id, title, to, children }: { doc: ClientDocument<Shape>; id: string; title: string; to: Column; children: ReactNode }) {
  const full = !hasRoom(doc.state, to);
  return (
    <button type="button" disabled={full} title={full ? `${COLUMN_NAMES[to]} is full` : undefined}
      // Checked again on the click: two can come before the page draws the first.
      onClick={() => { if (hasRoom(doc.state, to)) moveCard(doc, id, to); }}
      aria-label={`Move ${title} to ${COLUMN_NAMES[to]}`}>{children}</button>
  );
}
