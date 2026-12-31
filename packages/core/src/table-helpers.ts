import { CELL } from "./schema.ts";
import type { RuntimeText } from "./text.ts";

/**
 * Start a run at the front, where no one types. Leave an unlabelled empty paragraph after it.
 * Two writers can start the same cell independently. A third run can still land between them
 * while one is pending, so even adjacent runs must keep their own opening line breaks.
 */
export function startCellRun(text: Pick<RuntimeText, "insert" | "formatBlocks">, key: string): void {
  text.insert(0, "\n\n");
  text.formatBlocks(1, 0, CELL, key);
}

/** Whether a row's, column's or table's ID fits the keys. Internal, also for the editors. */
export const isTableId = (id: unknown): id is string => typeof id === "string" && id !== "" && !id.includes("/");

/**
 * The paragraphs a cell shows. Writers who start an empty cell at the same time make a run each. The
 * line break of a run cannot be deleted, as its text would join another cell, so a run that was
 * emptied again stays and is left out, unless there is nothing else. Internal, also for the editors.
 */
export function shownInCell<T extends { readonly run: number; readonly empty: boolean }>(lines: readonly T[]): readonly T[] {
  if (lines.length < 2) return lines;
  const shown = lines.filter(({ run, empty }, at) => !empty || lines[at - 1]?.run === run || lines[at + 1]?.run === run);
  return shown.length === 0 ? lines.slice(0, 1) : shown;
}
