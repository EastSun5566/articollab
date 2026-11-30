import type { ElementId } from "articulated";
import { jsonEquals } from "./json.ts";
import { RuntimeCounter, RuntimeCounterMap } from "./counter.ts";
import { RuntimeList } from "./list.ts";
import { RuntimeMap } from "./map.ts";
import { clientSchemas, createClient, type ClientDocument, type Value } from "./runtime.ts";
import type { JsonValue, SchemaShape } from "./schema.ts";
import { RuntimeText } from "./text.ts";
import { decodeSnapshot } from "./wire.ts";

/** Marks or paragraph attributes; an absent key is unformatted. */
type Attributes = { readonly [key: string]: JsonValue | undefined };

type Collection =
  | RuntimeList<JsonValue> | RuntimeText | RuntimeMap<JsonValue> | RuntimeCounter | RuntimeCounterMap | Value<JsonValue>;

const keyOf = (id: Readonly<ElementId>) => `${id.bunchId}\u0000${String(id.counter)}`;

/** The longest increasing subsequence of `values`, as the set of its positions. */
function increasingRun(values: readonly number[]): Set<number> {
  const tails: number[] = [], previous = new Array<number>(values.length).fill(-1);
  values.forEach((value, index) => {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (values[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[index] = tails[low - 1]!;
    tails[low] = index;
  });
  const kept = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index !== -1; index = previous[index]!) kept.add(index);
  return kept;
}

/**
 * Edits a List so that it holds `target`'s elements in `target`'s order. Elements both hold keep
 * their identity: they are set where their value differs, and the fewest are moved, keeping the
 * longest run already in order. A target element deleted here is matched to a leftover element with
 * the same value, if there is one; the rest are inserted again, as new elements.
 */
function restoreList(list: RuntimeList<JsonValue>, target: RuntimeList<JsonValue>): void {
  const keys = () => Array.from({ length: list.length }, (_, index) => keyOf(list.state.logicalAt(index)));
  const currentKeys = keys();
  const targetKeys = Array.from({ length: target.length }, (_, index) => keyOf(target.state.logicalAt(index)));
  const present = new Set(currentKeys), claimed = new Set(targetKeys.filter((key) => present.has(key)));
  // Leftover elements by value, for the target elements this List no longer has.
  const leftovers = new Map<string, string[]>();
  currentKeys.forEach((key, index) => {
    if (claimed.has(key)) return;
    const value = JSON.stringify(list.get(index));
    leftovers.set(value, [...(leftovers.get(value) ?? []), key]);
  });
  targetKeys.forEach((key, index) => {
    if (present.has(key)) return;
    const reuse = leftovers.get(JSON.stringify(target.get(index)))?.shift();
    if (reuse !== undefined) targetKeys[index] = reuse;
  });
  const wanted = new Set(targetKeys);
  for (let index = list.length - 1; index >= 0; index--) {
    if (!wanted.has(keyOf(list.state.logicalAt(index)))) list.delete(index);
  }
  const targetIndex = new Map(targetKeys.map((key, index) => [key, index]));
  const shared = keys();
  shared.forEach((key, index) => {
    const value = target.get(targetIndex.get(key)!);
    if (!jsonEquals(list.get(index), value)) list.set(index, value);
  });
  // Elements in this run stay; every other one goes right after the element before it in `target`.
  const order = shared.map((key) => targetIndex.get(key)!);
  const staying = new Set([...increasingRun(order)].map((position) => shared[position]!));
  for (let index = 0; index < targetKeys.length; index++) {
    const key = targetKeys[index]!;
    if (staying.has(key)) continue;
    const current = keys();
    const after = index === 0 ? 0 : current.indexOf(targetKeys[index - 1]!) + 1;
    const at = current.indexOf(key);
    if (at === -1) {
      list.insert(after, target.get(index));
      // An element inserted again has a new identity; later lookups follow it.
      targetKeys[index] = keyOf(list.state.logicalAt(after));
      continue;
    }
    // move() takes the final index: past the element's own place, everything after it shifts left.
    const to = at < after ? after - 1 : after;
    if (at !== to) list.move(at, to);
  }
}

/** Keys of the attributes that differ between two attribute sets. */
function differingKeys(left: Attributes, right: Attributes): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((key) => !jsonEquals(left[key], right[key]));
}

/**
 * Edits a Text so that it reads as `target`. Text elements never move, so the ones both hold are
 * in the same order: the others are deleted or inserted again around them. Then each element's
 * marks, each paragraph's attributes and each embed's value are set where they differ.
 */
function restoreText(text: RuntimeText, target: RuntimeText): void {
  const targetElements = [...target];
  /** What an element compares as: its character, or an embed's kind. */
  const token = (source: RuntimeText, elements: readonly string[], index: number) => {
    const embed = source.embedAt(index);
    return embed === undefined ? elements[index]! : "\ufffc" + Object.keys(embed)[0]!;
  };
  const currentElements = [...text];
  const currentIndex = new Map(Array.from({ length: text.length }, (_, index) => [keyOf(text.state.idAt(index)), index]));
  // Elements both hold, as [current index, target index]; Text elements keep their order, so both rise.
  const shared: [number, number][] = [];
  for (let index = 0; index < target.length; index++) {
    const at = currentIndex.get(keyOf(target.state.idAt(index)));
    if (at !== undefined) shared.push([at, index]);
  }
  // Each gap between shared elements: keep the ends that read the same, replace the middle. From the
  // last gap back, so the edits leave the earlier gaps' indices alone.
  const bounds: [number, number][] = [[-1, -1], ...shared, [text.length, target.length]];
  for (let gap = bounds.length - 1; gap > 0; gap--) {
    const [currentBefore, targetBefore] = bounds[gap - 1]!;
    const currentStart = currentBefore + 1, targetStart = targetBefore + 1;
    const [currentEnd, targetEnd] = bounds[gap]!;
    let prefix = 0, suffix = 0;
    while (currentStart + prefix < currentEnd && targetStart + prefix < targetEnd &&
      token(text, currentElements, currentStart + prefix) === token(target, targetElements, targetStart + prefix)) prefix++;
    while (currentEnd - suffix - 1 >= currentStart + prefix && targetEnd - suffix - 1 >= targetStart + prefix &&
      token(text, currentElements, currentEnd - suffix - 1) === token(target, targetElements, targetEnd - suffix - 1)) suffix++;
    const from = currentStart + prefix, deleteCount = currentEnd - suffix - from;
    if (deleteCount > 0) text.delete(from, deleteCount);
    // Insert the target's middle in runs: text, then each embed on its own.
    let position = from;
    for (let index = targetStart + prefix; index < targetEnd - suffix;) {
      const embed = target.embedAt(index);
      if (embed !== undefined) {
        const [key] = Object.keys(embed);
        text.insertEmbed(position, key!, embed[key!]!);
        index++; position++;
        continue;
      }
      let end = index;
      while (end < targetEnd - suffix && target.embedAt(end) === undefined) end++;
      text.insert(position, targetElements.slice(index, end).join(""));
      position += end - index;
      index = end;
    }
  }
  // Marks, in runs of elements that need the same value for a key.
  for (let index = 0; index < text.length;) {
    const keys = differingKeys(text.attributesAt(index), target.attributesAt(index));
    if (keys.length === 0) { index++; continue; }
    const key = keys[0]!, value = target.attributesAt(index)[key] ?? null;
    let end = index + 1;
    while (end < text.length && jsonEquals(target.attributesAt(end)[key] ?? null, value) &&
      !jsonEquals(text.attributesAt(end)[key] ?? null, value)) end++;
    text.format(index, end - index, key, value);
  }
  // Paragraph attributes: both now have the same paragraphs.
  const targetBlocks = target.blocks();
  text.blocks().forEach((block, paragraph) => {
    const wantedAttributes: Attributes = targetBlocks[paragraph]?.attributes ?? {};
    for (const key of differingKeys(block.attributes, wantedAttributes)) {
      text.formatBlocks(block.index, 0, key, wantedAttributes[key] ?? null);
    }
  });
  // Embed values: an embed both hold keeps its kind.
  for (let index = 0; index < text.length; index++) {
    const embed = target.embedAt(index), current = text.embedAt(index);
    if (embed === undefined || current === undefined || jsonEquals(embed, current)) continue;
    const [key] = Object.keys(embed);
    text.setEmbed(index, embed[key!]!);
  }
}

/**
 * Edits `doc` so that its state reads as `snapshot`, in one transaction and so one batch. It is an
 * ordinary change: the server's `resolve` checks it, and changes made meanwhile by other writers
 * merge with it as with any other. Elements both hold keep their identity, so cursors and anchors
 * in unchanged content stay where they are. Deleted List and Text elements cannot be brought back:
 * they are inserted again as new elements. Does nothing when the state already reads as `snapshot`.
 *
 * `snapshot` is what `server.snapshot()` returns, as an object or after a JSON round trip. It is
 * checked against `doc`'s schema and throws `WireDecodeError` if it does not match.
 */
export function restoreSnapshot<S extends SchemaShape>(doc: ClientDocument<S>, snapshot: unknown): void {
  const schema = clientSchemas.get(doc);
  if (schema === undefined) throw new TypeError("restoreSnapshot needs a ClientDocument");
  const target = createClient(schema, { clientId: "restore", snapshot: decodeSnapshot(schema, snapshot), onBatch() {} });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every document path holds one runtime collection.
  const collections = doc.state as unknown as Readonly<Record<string, Collection>>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same schema, so the same collection at each path.
  const wanted = target.state as unknown as Readonly<Record<string, Collection>>;
  doc.transact(() => {
    for (const path of Object.keys(schema.definition)) {
      const current = collections[path]!, goal = wanted[path]!;
      // Both documents have the same schema, so `goal` is the same kind of collection as `current`.
      if (current instanceof RuntimeList) {
        if (goal instanceof RuntimeList) restoreList(current, goal);
      } else if (current instanceof RuntimeText) {
        if (goal instanceof RuntimeText) restoreText(current, goal);
      } else if (current instanceof RuntimeCounterMap) {
        if (!(goal instanceof RuntimeCounterMap)) continue;
        for (const key of new Set([...current.keys(), ...goal.keys()])) {
          const delta = goal.get(key) - current.get(key);
          if (delta !== 0) current.add(key, delta);
        }
      } else if (current instanceof RuntimeMap) {
        if (!(goal instanceof RuntimeMap)) continue;
        for (const key of [...current.keys()]) if (!goal.has(key)) current.delete(key);
        for (const [key, value] of goal.entries()) {
          if (!jsonEquals(current.get(key), value)) current.set(key, value);
        }
      } else if (current instanceof RuntimeCounter) {
        if (!(goal instanceof RuntimeCounter)) continue;
        const delta = goal.value - current.value;
        if (delta !== 0) current.add(delta);
      } else if ("value" in current && "value" in goal && !jsonEquals(current.value, goal.value)) {
        current.value = goal.value;
      }
    }
  });
}
