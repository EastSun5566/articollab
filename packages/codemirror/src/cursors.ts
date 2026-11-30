import type { Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

import { bindingOf, isComposing, remoteRanges, type RemoteSelection, type RemoteSelectionStatus } from "./sync.ts";

export interface RemoteSelectionsOptions {
  /** The class of a selected range. Default `"articollab-remote-selection"`. */
  readonly selectionClass?: string;
  /** Draws the caret at a selection's end; by default a `<span class="articollab-remote-caret">` with `data-label`. */
  readonly caret?: (label: string) => HTMLElement;
}

class Caret extends WidgetType {
  private readonly label: string;
  private readonly draw: ((label: string) => HTMLElement) | undefined;

  constructor(label: string, draw: ((label: string) => HTMLElement) | undefined) {
    super();
    this.label = label;
    this.draw = draw;
  }

  override eq(other: Caret): boolean { return other.label === this.label && other.draw === this.draw; }

  override toDOM(): HTMLElement {
    if (this.draw !== undefined) return this.draw(this.label);
    const caret = document.createElement("span");
    caret.className = "articollab-remote-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.dataset.label = this.label;
    return caret;
  }

  override ignoreEvent(): boolean { return true; }
}

/**
 * An extension that draws other writers' selections, placed from their cursors when they are set
 * and after each change, and moved with edits in between. Needs `textSync`. While an input method
 * composes it draws none; they come back when the composition ends.
 */
export function remoteSelections(options: RemoteSelectionsOptions = {}): Extension {
  const selectionClass = options.selectionClass ?? "articollab-remote-selection";
  return [
    remoteRanges,
    EditorView.decorations.of((view): DecorationSet => {
      const ranges = view.state.field(remoteRanges);
      if (ranges.length === 0 || isComposing(view)) return Decoration.none;
      return Decoration.set(ranges.flatMap(({ label, from, to }) => [
        ...(from < to ? [Decoration.mark({ class: selectionClass, attributes: { title: label } }).range(from, to)] : []),
        Decoration.widget({ widget: new Caret(label, options.caret), side: from < to ? 1 : -1 }).range(to),
      ]), true);
    }),
  ];
}

/**
 * Replaces the other writers' selections the editor shows. Returns whether each could be placed;
 * one whose text has not reached this writer yet is left out until it can be.
 */
export function setRemoteSelections(view: EditorView, selections: readonly RemoteSelection[]): RemoteSelectionStatus[] {
  const binding = bindingOf(view.state);
  if (binding === undefined || view.state.field(remoteRanges, false) === undefined) {
    throw new TypeError("setRemoteSelections needs the textSync and remoteSelections extensions");
  }
  binding.remote = selections;
  return binding.resolveRemote(view);
}
