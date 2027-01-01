import type { ElementId } from "articulated";
import { jsonEquals } from "./json.ts";
import { counterDeltas, RuntimeCounter, RuntimeCounterMap } from "./counter.ts";
import { RuntimeList } from "./list.ts";
import { RuntimeMap } from "./map.ts";
import { attributeValue, type TextAttributes } from "./marks.ts";
import { clientSchemas, createClient, type ClientDocument, type Value } from "./runtime.ts";
import { savedSchema, type DocumentSchema, type JsonValue, type SchemaShape } from "./schema.ts";
import { RuntimeText } from "./text.ts";
import { decodeSnapshot } from "./wire.ts";

type Collection =
  | RuntimeList<JsonValue> | RuntimeText | RuntimeMap<JsonValue> | RuntimeCounter | RuntimeCounterMap | Value<JsonValue>;

/** An element ID as a string. It starts with "e", so it never equals a placeholder key ("p…"). */
const keyOf = (id: Readonly<ElementId>) => `e${String(id.counter)}:${id.bunchId}`;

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
  // Every read is in bulk: reading one index at a time walks the ID list again for each.
  const currentKeys = list.state.logicalIds().map(keyOf), currentValues = list.state.toArray();
  const targetKeys = target.state.logicalIds().map(keyOf), targetValues = target.state.toArray();
  const present = new Set(currentKeys), claimed = new Set(targetKeys.filter((key) => present.has(key)));
  // Leftover elements by value, for the target elements this List no longer has.
  const leftovers = new Map<string, { readonly keys: string[]; next: number }>();
  currentKeys.forEach((key, index) => {
    if (claimed.has(key)) return;
    const value = JSON.stringify(currentValues[index]);
    const entry = leftovers.get(value);
    if (entry === undefined) leftovers.set(value, { keys: [key], next: 0 });
    else entry.keys.push(key);
  });
  /** Target elements to insert again, by the placeholder key that stands for them until then. */
  const missing = new Set<string>();
  targetKeys.forEach((key, index) => {
    if (present.has(key)) return;
    const entry = leftovers.get(JSON.stringify(targetValues[index]));
    if (entry !== undefined && entry.next < entry.keys.length) { targetKeys[index] = entry.keys[entry.next++]!; return; }
    targetKeys[index] = `p${String(index)}`;
    missing.add(targetKeys[index]);
  });
  const wanted = new Set(targetKeys);
  for (let index = currentKeys.length - 1; index >= 0; index--) {
    if (!wanted.has(currentKeys[index]!)) list.delete(index);
  }
  const targetIndex = new Map(targetKeys.map((key, index) => [key, index]));
  // The List's keys in order, kept up to date by every edit below instead of read again.
  const order: string[] = [];
  currentKeys.forEach((key, index) => {
    if (!wanted.has(key)) return;
    const value = targetValues[targetIndex.get(key)!]!;
    if (!jsonEquals(currentValues[index], value)) list.set(order.length, value);
    order.push(key);
  });
  // Elements in this run stay; every other one goes right after the element before it in `target`.
  const staying = new Set([...increasingRun(order.map((key) => targetIndex.get(key)!))].map((position) => order[position]!));
  targetKeys.forEach((key, index) => {
    if (staying.has(key)) return;
    const after = index === 0 ? 0 : order.indexOf(targetKeys[index - 1]!) + 1;
    if (missing.has(key)) {
      list.insert(after, targetValues[index]!);
      order.splice(after, 0, key);
      return;
    }
    const at = order.indexOf(key);
    // move() takes the final index: past the element's own place, everything after it shifts left.
    const to = at < after ? after - 1 : after;
    if (at === to) return;
    list.move(at, to);
    order.splice(at, 1);
    order.splice(to, 0, key);
  });
}

/** Keys of the attributes that differ between two attribute sets. */
function differingKeys(left: Partial<TextAttributes>, right: Partial<TextAttributes>): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((key) => !jsonEquals(attributeValue(left, key), attributeValue(right, key)));
}

/**
 * Edits a Text so that it reads as `target`. Text elements never move, so the ones both hold are
 * in the same order: the others are deleted or inserted again around them. Then each element's
 * marks, each paragraph's attributes and each embed's value are set where they differ.
 */
function restoreText(text: RuntimeText, target: RuntimeText): void {
  // Every read is in bulk: reading one index at a time walks the ID list again for each.
  const elements = (source: RuntimeText) => {
    const { state } = source, ids = state.visibleIds(), values = [...state.values()];
    const embeds = ids.map((id) => state.embedOf(id));
    /** What each element compares as: its character, or an embed's kind. */
    const tokens = values.map((value, index) => {
      const embed = embeds[index];
      return embed === undefined ? value : "\ufffc" + embed.key;
    });
    return { ids, values, embeds, tokens };
  };
  const current = elements(text), wanted = elements(target);
  const currentIndex = new Map(current.ids.map((id, index) => [keyOf(id), index]));
  // Elements both hold, as [current index, target index]; Text elements keep their order, so both rise.
  const shared: [number, number][] = [];
  wanted.ids.forEach((id, index) => {
    const at = currentIndex.get(keyOf(id));
    if (at !== undefined) shared.push([at, index]);
  });
  // Each gap between shared elements: keep the ends that read the same, replace the middle. From the
  // last gap back, so the edits leave the earlier gaps' indices alone.
  const bounds: [number, number][] = [[-1, -1], ...shared, [current.ids.length, wanted.ids.length]];
  for (let gap = bounds.length - 1; gap > 0; gap--) {
    const [currentBefore, targetBefore] = bounds[gap - 1]!;
    const currentStart = currentBefore + 1, targetStart = targetBefore + 1;
    const [currentEnd, targetEnd] = bounds[gap]!;
    let prefix = 0, suffix = 0;
    while (currentStart + prefix < currentEnd && targetStart + prefix < targetEnd &&
      current.tokens[currentStart + prefix] === wanted.tokens[targetStart + prefix]) prefix++;
    while (currentEnd - suffix - 1 >= currentStart + prefix && targetEnd - suffix - 1 >= targetStart + prefix &&
      current.tokens[currentEnd - suffix - 1] === wanted.tokens[targetEnd - suffix - 1]) suffix++;
    const from = currentStart + prefix, deleteCount = currentEnd - suffix - from;
    if (deleteCount > 0) text.delete(from, deleteCount);
    // Insert the target's middle in runs: text, then each embed on its own.
    let position = from;
    for (let index = targetStart + prefix; index < targetEnd - suffix;) {
      const embed = wanted.embeds[index];
      if (embed !== undefined) {
        text.insertEmbed(position, embed.key, embed.value);
        index++; position++;
        continue;
      }
      let end = index;
      while (end < targetEnd - suffix && wanted.embeds[end] === undefined) end++;
      text.insert(position, wanted.values.slice(index, end).join(""));
      position += end - index;
      index = end;
    }
  }
  // Marks: read every element's marks once, then set each key over the runs that need one value.
  const have = text.state.visibleAttributes(), want = target.state.visibleAttributes();
  const keys = new Set<string>();
  for (const attributes of new Set([...have, ...want])) for (const key of Object.keys(attributes)) keys.add(key);
  for (const key of keys) {
    for (let index = 0; index < have.length;) {
      const value = attributeValue(want[index]!, key) ?? null;
      if (jsonEquals(attributeValue(have[index]!, key) ?? null, value)) { index++; continue; }
      let end = index + 1;
      while (end < have.length && jsonEquals(attributeValue(want[end]!, key) ?? null, value) &&
        !jsonEquals(attributeValue(have[end]!, key) ?? null, value)) end++;
      text.format(index, end - index, key, value);
      index = end;
    }
  }
  // Paragraph attributes: both now have the same paragraphs.
  const targetBlocks = target.blocks();
  text.blocks().forEach((block, paragraph) => {
    const wantedAttributes = targetBlocks[paragraph]?.attributes ?? {};
    for (const key of differingKeys(block.attributes, wantedAttributes)) {
      text.formatBlocks(block.index, 0, key, attributeValue(wantedAttributes, key) ?? null);
    }
  });
  // Embed values: both now have an embed of the same kind at the same index.
  const { state } = text;
  state.visibleIds().forEach((id, index) => {
    const embed = state.embedOf(id), goal = wanted.embeds[index];
    if (embed !== undefined && goal !== undefined && !jsonEquals(embed.value, goal.value)) text.setEmbed(index, goal.value);
  });
}

/**
 * Edits `doc` so that its state reads as `snapshot`, in one transaction and so one batch. It is an
 * ordinary change: the server's `resolve` checks it, and changes made meanwhile by other writers
 * merge with it as with any other. Elements both hold keep their identity, so cursors and anchors
 * in unchanged content stay where they are. Deleted List and Text elements cannot be brought back:
 * they are inserted again as new elements. Does nothing when the state already reads as `snapshot`.
 *
 * `snapshot` is what `server.snapshot()` returns, as an object or after a JSON round trip. It is
 * checked against `doc`'s schema and throws `WireDecodeError` if it does not match. A collection that
 * the schema names in `added` and the snapshot lacks stays as it is.
 */
export function restoreSnapshot<S extends SchemaShape>(doc: ClientDocument<S>, snapshot: unknown): void {
  const schema = clientSchemas.get(doc);
  if (schema === undefined) throw new TypeError("restoreSnapshot needs a ClientDocument");
  restoreFrom(doc, loadVersion(schema, snapshot));
}

/**
 * Internal, for sync adapters: a saved version as a client to restore from, without the collections
 * added to the schema since. It throws `WireDecodeError` as `restoreSnapshot` does.
 */
export function loadVersion<S extends SchemaShape>(schema: DocumentSchema<S>, snapshot: unknown): ClientDocument<S> {
  const saved = savedSchema(schema, snapshot);
  return createClient(saved, { clientId: "restore", snapshot: decodeSnapshot(saved, snapshot), onBatch() {} });
}

/**
 * Internal, for sync adapters: `restoreSnapshot` with the snapshot already loaded by `loadVersion`,
 * so that one version can be restored more than once without decoding it again.
 */
export function restoreFrom<S extends SchemaShape, T extends SchemaShape>(doc: ClientDocument<S>, target: ClientDocument<T>): void {
  const definition = clientSchemas.get(doc)?.definition, saved = clientSchemas.get(target)?.definition;
  if (definition === undefined || saved === undefined || Object.entries(saved).some(([path, descriptor]) => definition[path] !== descriptor)) {
    throw new TypeError("restoreFrom needs two clients of one schema");
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every document path holds one runtime collection.
  const collections = doc.state as unknown as Readonly<Record<string, Collection>>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same descriptors, so the same kind of collection at each path it holds.
  const wanted = target.state as unknown as Readonly<Record<string, Collection>>;
  doc.transact(() => {
    for (const path of Object.keys(saved)) {
      const current = collections[path]!, goal = wanted[path]!;
      // Both have the same descriptor, so `goal` is the same kind of collection as `current`.
      if (current instanceof RuntimeList) {
        if (goal instanceof RuntimeList) restoreList(current, goal);
      } else if (current instanceof RuntimeText) {
        if (goal instanceof RuntimeText) restoreText(current, goal);
      } else if (current instanceof RuntimeCounterMap) {
        if (!(goal instanceof RuntimeCounterMap)) continue;
        for (const key of new Set([...current.keys(), ...goal.keys()])) {
          const count = current.get(key);
          const delta = BigInt(goal.get(key)) - BigInt(count);
          for (const part of counterDeltas(count, delta, `${path}/${key}`)) current.add(key, part);
        }
      } else if (current instanceof RuntimeMap) {
        if (!(goal instanceof RuntimeMap)) continue;
        for (const key of [...current.keys()]) if (!goal.has(key)) current.delete(key);
        for (const [key, value] of goal.entries()) {
          if (!jsonEquals(current.get(key), value)) current.set(key, value);
        }
      } else if (current instanceof RuntimeCounter) {
        if (!(goal instanceof RuntimeCounter)) continue;
        const count = current.value;
        const delta = BigInt(goal.value) - BigInt(count);
        for (const part of counterDeltas(count, delta, path)) current.add(part);
      } else if ("value" in current && "value" in goal && !jsonEquals(current.value, goal.value)) {
        current.value = goal.value;
      }
    }
  });
}
