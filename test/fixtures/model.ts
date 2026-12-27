// The rules of docs/concurrency.md in as little code as they take: plain arrays, every batch applied
// again each time, and none of the core's data structures or shortcuts. exhaustive.test.ts compares
// the core with it, so it must not import anything of the core but types.
import type { DocumentOperation, SchemaShape } from "@articollab/core";

export type Operation = DocumentOperation<SchemaShape>;
type OperationOf<T extends Operation["type"]> = Extract<Operation, { readonly type: T }>;
type Id = OperationOf<"list/delete">["id"];
type Gap = OperationOf<"text/mark">["start"];
type Fields = Readonly<Record<string, unknown>>;

/** What became of a batch: a conflict stops a writer's replay there, and a refused one is left out. */
export type Outcome = "applied" | "conflict" | "refused";

const name = (id: Id) => `${id.bunchId} ${id.counter}`;
const after = (id: Id, offset: number): Id => ({ bunchId: id.bunchId, counter: id.counter + offset });
const sorted = <V>(entries: Iterable<[string, V]>) => [...entries].sort(([a], [b]) => (a < b ? -1 : 1));

/** Elements in order, with the deleted ones, which still tell where an insertion goes. */
class Order<E extends { readonly id: string }> {
  readonly elements: E[] = [];

  find(id: string): number | undefined {
    const index = this.elements.findIndex((element) => element.id === id);
    return index === -1 ? undefined : index;
  }

  /** An insertion goes right after the element on its left. */
  insert(before: Id | null, element: E): boolean {
    const left = before === null ? -1 : this.find(name(before));
    if (left === undefined || this.find(element.id) !== undefined) return false;
    this.elements.splice(left + 1, 0, element);
    return true;
  }
}

class List {
  /** Where elements are or once were: a move leaves its old place behind. */
  readonly places = new Order<{ readonly id: string }>();
  readonly items = new Map<string, { value: unknown; place: string; deleted: boolean }>();

  values(): unknown[] {
    const shown = [...this.items.values()].filter((item) => !item.deleted);
    return this.places.elements.flatMap(({ id }) => shown.filter((item) => item.place === id).map((item) => item.value));
  }

  apply(operation: OperationOf<"list/insert" | "list/delete" | "list/set" | "list/move">): boolean {
    const id = name(operation.id), item = this.items.get(id);
    if (operation.type === "list/insert") {
      this.items.set(id, { value: operation.value, place: id, deleted: false });
      return this.places.insert(operation.before, { id });
    }
    if (item === undefined) return false;
    if (operation.type === "list/delete") item.deleted = true;
    else if (operation.type === "list/set") item.value = operation.value;
    else {
      item.place = name(operation.position);
      return this.places.insert(operation.before, { id: item.place });
    }
    return true;
  }
}

class Text {
  readonly order = new Order<{ readonly id: string; readonly character: string; deleted: boolean; readonly paragraph: Map<string, unknown> }>();
  readonly first = new Map<string, unknown>(); // The first paragraph's attributes: no line break starts it.
  readonly marks: OperationOf<"text/mark">[] = [];

  /** A gap as a number between the indices of the elements around it. */
  private gap({ anchor, bind }: Gap): number | undefined {
    if (anchor === null) return bind === "left" ? -Infinity : Infinity;
    const index = this.order.find(name(anchor));
    return index === undefined ? undefined : index + (bind === "left" ? 0.25 : -0.25);
  }

  /** Each visible element with its marks: of the marks on it, the last one of a key wins. */
  characters(): [string, Fields][] {
    const marks = this.marks.map((mark) => ({ ...mark, from: this.gap(mark.start)!, to: this.gap(mark.end)! }));
    return this.order.elements.flatMap(({ character, deleted }, index): [string, Fields][] => {
      if (deleted) return [];
      const attributes = new Map<string, unknown>();
      for (const { key, value, from, to } of marks) if (from < index && index < to) attributes.set(key, value);
      return [[character, Object.fromEntries(sorted(attributes).filter(([, value]) => value !== null))]];
    });
  }

  /** Each paragraph's attributes. */
  paragraphs(): Fields[] {
    const breaks = this.order.elements.filter(({ character, deleted }) => character === "\n" && !deleted);
    return [this.first, ...breaks.map(({ paragraph }) => paragraph)]
      .map((attributes) => Object.fromEntries(sorted(attributes).filter(([, value]) => value !== null)));
  }

  apply(operation: OperationOf<"text/insert" | "text/delete" | "text/mark" | "text/block">): boolean {
    if (operation.type === "text/insert") {
      return Array.from(operation.value).every((character, offset) => this.order.insert(
        offset === 0 ? operation.before : after(operation.id, offset - 1),
        { id: name(after(operation.id, offset)), character, deleted: false, paragraph: new Map() }));
    }
    if (operation.type === "text/delete") {
      return operation.ranges.every(({ start, count }) => Array.from({ length: count }, (_, offset) => {
        const index = this.order.find(name(after(start, offset)));
        if (index !== undefined) this.order.elements[index]!.deleted = true;
        return index !== undefined;
      }).every(Boolean));
    }
    if (operation.type === "text/mark") {
      this.marks.push(operation);
      return this.gap(operation.start) !== undefined && this.gap(operation.end) !== undefined;
    }
    const index = operation.id === null ? undefined : this.order.find(name(operation.id));
    if (operation.id !== null && index === undefined) return false;
    (index === undefined ? this.first : this.order.elements[index]!.paragraph).set(operation.key, operation.value);
    return true;
  }
}

/** A document with one collection of each kind, whatever their paths. */
export class Model {
  value: unknown = null;
  count = 0;
  readonly list = new List();
  readonly text = new Text();
  readonly entries = new Map<string, unknown>();
  readonly counts = new Map<string, number>();

  private apply(operation: Operation): Outcome {
    switch (operation.type) {
      case "value/set": this.value = operation.value; return "applied";
      case "counter/add": this.count += operation.delta; return "applied";
      case "counterMap/add": this.counts.set(operation.key, (this.counts.get(operation.key) ?? 0) + operation.delta); return "applied";
      case "counterMap/delete": this.counts.delete(operation.key); return "applied";
      case "map/set": this.entries.set(operation.key, operation.value); return "applied";
      case "map/delete": this.entries.delete(operation.key); return "applied";
      case "map/update": {
        const current = this.entries.get(operation.key);
        if (typeof current !== "object" || current === null) return "refused";
        const fields = new Map(Object.entries(current));
        const expected = Object.entries(operation.expect ?? {}).every(([field, value]) => fields.get(field) === value);
        if (!expected || (operation.expectMissing ?? []).some((field) => fields.has(field))) return "refused";
        for (const field of operation.remove ?? []) fields.delete(field);
        for (const [field, value] of Object.entries(operation.fields)) fields.set(field, value);
        this.entries.set(operation.key, Object.fromEntries(fields));
        return "applied";
      }
      case "list/insert": case "list/delete": case "list/set": case "list/move":
        return this.list.apply(operation) ? "applied" : "conflict";
      case "text/insert": case "text/delete": case "text/mark": case "text/block":
        return this.text.apply(operation) ? "applied" : "conflict";
      default: throw new Error(`The model has no ${operation.type}`);
    }
  }

  /** What the nonzero counts and the entries read as, by key. */
  maps(): { readonly entries: [string, unknown][]; readonly counts: [string, number][] } {
    return { entries: sorted(this.entries), counts: sorted(this.counts).filter(([, count]) => count !== 0) };
  }

  /** Applies batches whole or not at all, up to the first that conflicts. */
  static replay(batches: readonly (readonly Operation[])[]): { readonly model: Model; readonly outcomes: readonly Outcome[] } {
    const applied: (readonly Operation[])[] = [], outcomes: Outcome[] = [];
    let model = new Model();
    for (const batch of batches) {
      let outcome: Outcome = "applied";
      for (const operation of batch) if (outcome === "applied") outcome = model.apply(operation);
      outcomes.push(outcome);
      if (outcome === "applied") applied.push(batch);
      else model = Model.replay(applied).model;
      if (outcome === "conflict") break;
    }
    return { model, outcomes };
  }
}
