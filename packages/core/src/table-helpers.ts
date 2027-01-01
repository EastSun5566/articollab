import { historyWriter } from "./history-access.ts";
import { attributeValue } from "./marks.ts";
import { CELL } from "./schema.ts";
import { compressIds, type RuntimeText } from "./text.ts";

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

/**
 * Moves text of a cell into another run, which a join has to do: the line break that starts a run
 * stays. Returns a function that inserts, at element `at`, a copy of `count` elements that stood at
 * `from` when this was called, with their marks, embeds and paragraph attributes other than the
 * cell. The caller deletes the originals in the same transaction. The copy names what it copies, so
 * that the server sees a move: two writers' joins leave one copy, and text typed meanwhile goes along.
 * Internal, also for the editors.
 */
export function textMover(text: object): (at: number, from: number, count: number) => void {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The editors hold the same Text by a narrower type.
  const cells = text as RuntimeText, source = cells.state;
  return (at, from, count) => {
    for (const { insert, attributes = {} } of source.toDeltaRange(from, count)) {
      const writer = cells[historyWriter](), before = at === 0 ? null : cells.state.idAt(at - 1);
      // oxlint-disable-next-line typescript/no-misused-spread -- Text elements are Unicode code points.
      const chars = typeof insert === "string" ? [...insert] : undefined, length = chars?.length ?? 1;
      let offset = 0;
      const copyOf = compressIds(source.ids(from, length)).map((range) => {
        const copied = { offset, ...range };
        offset += range.count;
        return copied;
      });
      if (typeof insert === "string") {
        writer.insertAfter(before, insert, copyOf);
        for (const [index, char] of chars!.entries()) {
          if (char !== "\n") continue;
          for (const [key, value] of Object.entries(source.blockAttributesOf(source.idAt(from + index)))) {
            if (key !== CELL) cells.formatBlocks(at + index + 1, 0, key, value);
          }
        }
      } else {
        const [key, value] = Object.entries(insert)[0]!;
        writer.insertEmbedAfter(before, key, value, copyOf);
      }
      for (const key of new Set([...Object.keys(cells.attributesAt(at)), ...Object.keys(attributes)])) {
        cells.format(at, length, key, attributeValue(attributes, key) ?? null);
      }
      from += length;
      at += length;
    }
  };
}
