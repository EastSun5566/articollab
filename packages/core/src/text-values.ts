import type { ElementId } from "articulated";
import type { SavedIdRange } from "./list.ts";
import { HamtMap } from "./vendor/hamt.ts";

/** Counters per chunk: a write copies at most this many values. */
const CHUNK = 32;

/**
 * The values of up to `CHUNK` consecutive counters of one bunch; deleted or unknown elements are
 * undefined. A chunk with one value, at its first counter, is that value: most bunches of a text
 * edited in many places hold one or two elements.
 */
type Chunk = string | readonly (string | undefined)[];

const slotOf = (chunk: Chunk | undefined, slot: number): string | undefined =>
  typeof chunk === "string" ? (slot === 0 ? chunk : undefined) : chunk?.[slot];

/** A chunk's values as an array to change, or an empty one. */
const toArray = (chunk: Chunk | undefined): (string | undefined)[] =>
  chunk === undefined ? [] : typeof chunk === "string" ? [chunk] : [...chunk];

/** A changed chunk, trimmed of trailing holes; undefined once it holds no value. */
function fromArray(values: (string | undefined)[]): Chunk | undefined {
  while (values.length > 0 && values.at(-1) === undefined) values.pop();
  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

/** Every bunch's first chunk is keyed by its ID, so it needs no key of its own. */
const restKey = (bunchId: string, chunk: number) => `${chunk}:${bunchId}`;

/**
 * The value of each visible Text element, by ID, persistent like the rest of Text's state.
 *
 * Values are kept in chunks of consecutive counters of one bunch, since a writer's typing takes
 * consecutive counters: one map entry holds up to 32 elements, and reading elements in list order
 * mostly stays in one chunk. A bunch's first chunk is in `first`, keyed by the bunch ID; its later
 * chunks are in `rest`, keyed by chunk number and bunch ID. Two maps keep the keys unambiguous,
 * since a bunch ID can be any string.
 */
export class TextValues {
  private static readonly EMPTY = new TextValues(HamtMap.empty<Chunk>(), HamtMap.empty<Chunk>());
  private readonly first: HamtMap<Chunk>;
  private readonly rest: HamtMap<Chunk>;

  private constructor(first: HamtMap<Chunk>, rest: HamtMap<Chunk>) {
    this.first = first;
    this.rest = rest;
  }

  static empty(): TextValues {
    return TextValues.EMPTY;
  }

  /**
   * The values of a snapshot: `values` holds the visible elements in list order, which the saved
   * ranges give, as `TextState.save()` writes them. The caller checked that the counts match.
   */
  static load(ranges: readonly SavedIdRange[], values: readonly string[]): TextValues {
    // Built in plain arrays first: a bunch's ranges can be far apart in the list.
    const first = new Map<string, (string | undefined)[]>(), rest = new Map<string, (string | undefined)[]>();
    let index = 0;
    for (const { bunchId, startCounter, count, isDeleted } of ranges) {
      if (isDeleted) continue;
      for (let counter = startCounter; counter < startCounter + count; counter++) {
        const number = Math.floor(counter / CHUNK);
        const map = number === 0 ? first : rest, key = number === 0 ? bunchId : restKey(bunchId, number);
        let chunk = map.get(key);
        if (chunk === undefined) map.set(key, chunk = []);
        chunk[counter % CHUNK] = values[index++]!;
      }
    }
    if (first.size === 0 && rest.size === 0) return TextValues.EMPTY;
    const build = (chunks: Map<string, (string | undefined)[]>) => HamtMap.empty<Chunk>().mutate((draft) => {
      // Array.from fills holes with undefined, so every chunk is a packed array.
      for (const [key, chunk] of chunks) draft.set(key, fromArray(Array.from(chunk))!);
      return undefined;
    });
    return new TextValues(build(first), build(rest));
  }

  private chunk(bunchId: string, number: number): Chunk | undefined {
    return number === 0 ? this.first.get(bunchId) : this.rest.get(restKey(bunchId, number));
  }

  /** The value of a visible element, or undefined. */
  get(id: Readonly<ElementId>): string | undefined {
    return slotOf(this.chunk(id.bunchId, Math.floor(id.counter / CHUNK)), id.counter % CHUNK);
  }

  /**
   * Reads values in any order, remembering the last chunk: reading elements in list order mostly
   * reads one chunk after another. Valid for this state only.
   */
  reader(): (id: Readonly<ElementId>) => string | undefined {
    let bunchId: string | undefined, number = -1, chunk: Chunk | undefined;
    return (id) => {
      const at = Math.floor(id.counter / CHUNK);
      if (id.bunchId !== bunchId || at !== number) {
        bunchId = id.bunchId;
        number = at;
        chunk = this.chunk(id.bunchId, at);
      }
      return slotOf(chunk, id.counter % CHUNK);
    };
  }

  /** Sets the values of consecutive counters of one bunch, from `startCounter`. */
  setRun(bunchId: string, startCounter: number, values: readonly string[]): TextValues {
    if (values.length === 0) return this;
    const changes: [number, Chunk | undefined][] = [];
    let offset = 0;
    while (offset < values.length) {
      const number = Math.floor((startCounter + offset) / CHUNK);
      // Copy the chunk once, then fill as much of it as the run covers.
      const chunk = toArray(this.chunk(bunchId, number));
      do {
        const slot = (startCounter + offset) % CHUNK;
        while (chunk.length < slot) chunk.push(undefined);
        chunk[slot] = values[offset]!;
        offset++;
      } while (offset < values.length && (startCounter + offset) % CHUNK !== 0);
      changes.push([number, fromArray(chunk)]);
    }
    return this.with(bunchId, changes);
  }

  /** Removes the values of `count` consecutive counters of one bunch, from `startCounter`; absent ones are skipped. */
  deleteRun(bunchId: string, startCounter: number, count: number): TextValues {
    const end = startCounter + count, changes: [number, Chunk | undefined][] = [];
    for (let from = startCounter; from < end; from = (Math.floor(from / CHUNK) + 1) * CHUNK) {
      const number = Math.floor(from / CHUNK), current = this.chunk(bunchId, number);
      if (current === undefined) continue;
      const to = Math.min(end, (number + 1) * CHUNK), chunk = toArray(current);
      let changed = false;
      for (let counter = from; counter < to; counter++) {
        const slot = counter % CHUNK;
        if (chunk[slot] !== undefined) { chunk[slot] = undefined; changed = true; }
      }
      if (changed) changes.push([number, fromArray(chunk)]);
    }
    return changes.length === 0 ? this : this.with(bunchId, changes);
  }

  /** A copy with the given chunks of one bunch replaced, or removed when undefined. */
  private with(bunchId: string, changes: readonly (readonly [number, Chunk | undefined])[]): TextValues {
    let first = this.first;
    const later = changes.filter(([number]) => number !== 0);
    for (const [number, chunk] of changes) {
      if (number === 0) first = chunk === undefined ? first.delete(bunchId) : first.set(bunchId, chunk);
    }
    const rest = later.length === 0 ? this.rest : this.rest.mutate((draft) => {
      for (const [number, chunk] of later) {
        if (chunk === undefined) draft.delete(restKey(bunchId, number)); else draft.set(restKey(bunchId, number), chunk);
      }
      return undefined;
    });
    return new TextValues(first, rest);
  }
}
