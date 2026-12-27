export {
  remoteSelections,
  setRemoteSelections,
  type RemoteSelection,
  type RemoteSelectionsOptions,
  type RemoteSelectionStatus,
} from "./cursors.ts";
export { highlights, highlightsAt, setHighlights, type Highlight, type HighlightsOptions, type HighlightStatus } from "./highlights.ts";
export { basicMapping, type EmbedMapping, type MarkMapping, type TaskListMapping, type TextMapping } from "./mapping.ts";
export { withTableIds } from "./tables.ts";
export {
  isComposing,
  redo,
  resolveSelection,
  selectionCursors,
  textSync,
  textToDoc,
  undo,
  type CursorSelection,
  type TextPath,
  type TextSyncOptions,
} from "./sync.ts";
