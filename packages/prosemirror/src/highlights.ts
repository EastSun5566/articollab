import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";

import type { CursorRange } from "@articollab/core";
import { bindingOf, isFromText, type CursorSelection } from "./sync.ts";

/** A range of the Text to mark in the editor, such as the text a comment thread is about. */
export interface Highlight {
  /** Names the highlight: `highlightsAt` returns it, and its element has it as `data-highlight-id`. */
  readonly id: string;
  /** Where it is, from `text.rangeAt()`. For text in a table cell, a selection from `selectionCursors()`. */
  readonly range: CursorRange | CursorSelection;
  /** A class added to this highlight's element, after the plugin's own. */
  readonly class?: string;
}

/** Whether a highlight could be placed: false while its text has not reached this writer. */
export interface HighlightStatus {
  readonly id: string;
  readonly resolved: boolean;
}

export interface HighlightsOptions {
  /** The class of every highlight; "articollab-highlight" by default. */
  readonly class?: string;
}

interface HighlightState {
  readonly highlights: readonly Highlight[];
  readonly decorations: DecorationSet;
}

const highlightKey = new PluginKey<HighlightState>("articollab-highlights");

/**
 * A plugin that marks ranges of the Text, such as the text comment threads are about. Like
 * `remoteSelections`, it places them from their cursors whenever the editor shows a change from the
 * Text, and moves them with local edits in between. Needs `textSync` before it. A range whose text is
 * all deleted is not drawn, and none are while an input method composes.
 */
export function highlights(options: HighlightsOptions = {}): Plugin<HighlightState> {
  const base = options.class ?? "articollab-highlight";
  const draw = (state: Pick<EditorState, "doc">, from: EditorState, list: readonly Highlight[]): DecorationSet => {
    const binding = bindingOf(from);
    if (binding === undefined || binding.composing || list.length === 0) return DecorationSet.empty;
    const decorations: Decoration[] = [];
    for (const highlight of list) {
      const range = binding.resolve(highlight.range, state.doc);
      if (range === undefined || range.from === range.to) continue;
      const className = highlight.class === undefined ? base : `${base} ${highlight.class}`;
      decorations.push(Decoration.inline(range.from, range.to, { class: className, "data-highlight-id": highlight.id }, { id: highlight.id }));
    }
    return DecorationSet.create(state.doc, decorations);
  };
  return new Plugin<HighlightState>({
    key: highlightKey,
    state: {
      init: () => ({ highlights: [], decorations: DecorationSet.empty }),
      apply(tr: Transaction, value, oldState) {
        const next: unknown = tr.getMeta(highlightKey);
        const list = Array.isArray(next) ? (next as readonly Highlight[]) : value.highlights;
        if (bindingOf(oldState)?.composing === true) return { highlights: list, decorations: DecorationSet.empty };
        // Cursors match the Text, and the editor shows it again only after a change from it.
        if (next !== undefined || isFromText(tr)) return { highlights: list, decorations: draw(tr, oldState, list) };
        return tr.docChanged ? { highlights: list, decorations: value.decorations.map(tr.mapping, tr.doc) } : value;
      },
    },
    props: {
      decorations: (state) => highlightKey.getState(state)?.decorations,
      handleDOMEvents: {
        // As with remote selections: nothing drawn next to the text an input method composes.
        compositionstart(view) {
          if (highlightKey.getState(view.state)?.decorations !== DecorationSet.empty) view.dispatch(view.state.tr.setMeta(highlightKey, "composing"));
          return false;
        },
      },
    },
  });
}

/**
 * Replaces the highlights the editor shows. Returns whether each could be placed; one whose text has
 * not reached this writer yet is left out until it can be.
 */
export function setHighlights(view: EditorView, list: readonly Highlight[]): HighlightStatus[] {
  view.dispatch(view.state.tr.setMeta(highlightKey, list));
  const binding = bindingOf(view.state);
  return list.map(({ id, range }) => ({
    id, resolved: binding !== undefined && !binding.composing && binding.resolve(range, view.state.doc) !== undefined,
  }));
}

/**
 * The IDs of the highlights at the selection, in the order they start: those around the caret, or
 * those the selected range overlaps. A caret right after a highlight's last character is not in it.
 */
export function highlightsAt(state: EditorState): string[] {
  const decorations = highlightKey.getState(state)?.decorations;
  if (decorations === undefined) return [];
  const { from, to } = state.selection;
  const found = decorations.find(from, to, (spec: { id?: unknown }) => typeof spec.id === "string")
    .filter((decoration) => (from === to ? decoration.from <= from && from < decoration.to : decoration.from < to && from < decoration.to))
    .toSorted((left, right) => left.from - right.from);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The predicate above kept only specs with a string id.
  return [...new Set(found.map((decoration) => (decoration.spec as { id: string }).id))];
}
