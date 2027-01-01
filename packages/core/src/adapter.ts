// Shared contracts for sync and editor adapters. Keep application APIs in index.ts.
export { hasOpenClient, onClientClosed, pauseClientEdits, readClientProgress, readServerSequence, setReadOnly } from "./runtime.ts";
export { isJsonObject, jsonEquals, validateJsonValue } from "./json.ts";
export { integerOption } from "./options.ts";
export { checkPayload } from "./payload.ts";
export { checkUser } from "./schema.ts";
export { loadVersion, restoreFrom } from "./restore.ts";
export { shownInCell, isTableId, startCellRun, textMover } from "./table-helpers.ts";
export { CELL } from "./schema.ts";
export { collectionSchema, textVersion } from "./versions.ts";
