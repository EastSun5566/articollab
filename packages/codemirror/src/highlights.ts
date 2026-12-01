import type { EditorState, Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

import { bindingOf, highlightRanges, isComposing, type Highlight, type HighlightStatus } from "./sync.ts";

export interface HighlightsOptions {
  /** The class of every highlight. Default `"articollab-highlight"`. */
  readonly class?: string;
}

/**
 * An extension that marks ranges of the Text, such as the text comment threads are about, placed
 * from their cursors when they are set and after each change, and moved with edits in between. Needs
 * `textSync`. A range whose text is all deleted is not drawn, and none are while an input method
 * composes.
 */
export function highlights(options: HighlightsOptions = {}): Extension {
  const base = options.class ?? "articollab-highlight";
  return [
    highlightRanges,
    EditorView.decorations.of((view): DecorationSet => {
      const ranges = view.state.field(highlightRanges);
      if (ranges.length === 0 || isComposing(view)) return Decoration.none;
      return Decoration.set(ranges.filter(({ from, to }) => from < to).map(({ id, from, to, className }) =>
        Decoration.mark({ class: className === undefined ? base : `${base} ${className}`, attributes: { "data-highlight-id": id } }).range(from, to)), true);
    }),
  ];
}

/**
 * Replaces the highlights the editor shows. Returns whether each could be placed; one whose text has
 * not reached this writer yet is left out until it can be.
 */
export function setHighlights(view: EditorView, list: readonly Highlight[]): HighlightStatus[] {
  const binding = bindingOf(view.state);
  if (binding === undefined || view.state.field(highlightRanges, false) === undefined) {
    throw new TypeError("setHighlights needs the textSync and highlights extensions");
  }
  binding.highlights = list;
  return binding.resolveHighlights(view);
}

/**
 * The IDs of the highlights at the main selection, in the order they start: those around the caret,
 * or those the selected range overlaps. A caret right after a highlight's last character is not in it.
 */
export function highlightsAt(state: EditorState): string[] {
  const ranges = state.field(highlightRanges, false);
  if (ranges === undefined) return [];
  const { from, to } = state.selection.main;
  const found = ranges.filter((range) => range.from < range.to &&
    (from === to ? range.from <= from && from < range.to : range.from < to && from < range.to));
  return [...new Set(found.toSorted((left, right) => left.from - right.from).map(({ id }) => id))];
}
