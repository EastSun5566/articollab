// concurrent.followMoves(): text typed in a paragraph that another writer moves at the same time
// lands in the moved copy, whichever arrives first. docs/concurrency.md describes the policy.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  counter, createClient, createServer, createUndoManager, decodeClientBatch, decodeServerCommit, defineDocument, list, text,
  type ClientBatch, type ClientDocument, type DocumentOperation, type DocumentSchema, type SchemaShape, type ServerCommit,
  type ServerResolver, type UndoManager, type UndoManagerOptions,
} from "@articollab/core";
import { concurrent } from "./fixtures/concurrency.ts";
import { Draft, resolveConcurrent } from "./fixtures/concurrent-policies.ts";

const Rich = defineDocument({
  body: text({ marks: { bold: { expand: "after" }, toString: { expand: "none" } },
    blocks: { heading: {}, constructor: {} }, embeds: { image: {} } }),
});
type Doc = ClientDocument<typeof Rich.definition>;

const follow: ServerResolver<typeof Rich.definition> = ({ batch, concurrent: changes }) =>
  changes === null ? batch.operations : changes.followMoves("body", batch.operations);

const setup = (doc: Doc) => {
  doc.state.body.insert(0, "One\nTwo\nThree");
  doc.state.body.formatBlocks(4, 3, "heading", 2);
};
const view = (doc: Doc) => ({
  text: doc.state.body.toString(),
  headings: doc.state.body.blocks().map((block) => block.attributes.heading ?? null),
});
const both = <V>(result: { ab: { view: V }; ba: { view: V } }) => [result.ab.view, result.ba.view];
const twice = <V>(value: V) => [value, value];
const moveTwoUp = (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 0); };
/** Types `value` one character per batch, from `index` rightward. */
const typeAt = (value: string, index: number) => (doc: Doc) => {
  Array.from(value).forEach((character, offset) => { doc.state.body.insert(index + offset, character); });
};
const run = (a: (doc: Doc) => void, b: (doc: Doc) => void, arrival?: "grouped" | "interleaved") =>
  both(concurrent(Rich, { setup, view, resolve: follow, a, b, ...(arrival === undefined ? {} : { arrival }) }));

/**
 * Writers on one server that each send and receive only when told to, so a writer can act on a
 * document that misses commits the server already made.
 */
function writers<S extends SchemaShape>(
  schema: DocumentSchema<S>, resolve: ServerResolver<S>, setupDoc: (doc: ClientDocument<S>) => void, undo: UndoManagerOptions = { captureTimeout: 0 }
) {
  type Batch = ClientBatch<DocumentOperation<S>>;
  const server = createServer(schema, { resolve });
  const all: { doc: ClientDocument<S>; history: UndoManager; outbox: Batch[]; inbox: ServerCommit<DocumentOperation<S>>[] }[] = [];
  const open = () => {
    const outbox: Batch[] = [], inbox: ServerCommit<DocumentOperation<S>>[] = [];
    const doc = createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) { outbox.push(batch); } });
    const writer = { doc, history: createUndoManager(doc, undo), outbox, inbox };
    all.push(writer);
    return writer;
  };
  type Writer = ReturnType<typeof open>;
  const send = (writer: Writer) => {
    for (const batch of writer.outbox.splice(0)) {
      const { commit } = server.receive(batch);
      for (const other of all) other.inbox.push(commit);
    }
  };
  const deliver = (writer: Writer) => { for (const commit of writer.inbox.splice(0)) writer.doc.receive(commit); };
  const sync = () => { for (const writer of all) send(writer); for (const writer of all) deliver(writer); };
  const seed = open();
  setupDoc(seed.doc);
  sync();
  const [a, b] = [open(), open()];
  /** What every writer and the server agree on, once all is sent and received. */
  const settled = <V>(read: (doc: ClientDocument<S>) => V): V => {
    sync();
    const reader = createClient(schema, { clientId: "reader", snapshot: server.snapshot(), onBatch() { throw new Error("The reader does not edit"); } });
    const value = read(reader);
    for (const writer of all) assert.deepEqual(read(writer.doc), value, "every writer converges with the server");
    return value;
  };
  return { a, b, send, deliver, sync, settled };
}

describe("concurrent.followMoves()", () => {
  it("keeps a concurrent format clear on moved text in either arrival order", () => {
    const wire = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
    for (const moveFirst of [true, false]) {
      const { a, b, send, deliver, settled } = writers(Rich, follow, (doc) => {
        doc.transact(() => {
          doc.state.body.insert(0, "One\nTwo\nThree");
          doc.state.body.format(4, 3, "toString", true);
          doc.state.body.formatBlocks(4, 0, "constructor", 1);
        });
      });
      a.doc.state.body.moveBlocks(1, 1, 0);
      b.doc.transact(() => {
        b.doc.state.body.format(4, 3, "toString", null);
        b.doc.state.body.formatBlocks(4, 0, "constructor", null);
      });
      for (const writer of moveFirst ? [a, b] : [b, a]) {
        writer.outbox.push(decodeClientBatch(Rich, wire(writer.outbox.shift())));
        send(writer);
      }
      for (const writer of [a, b]) {
        const commits = writer.inbox.splice(0).map((commit) => decodeServerCommit(Rich, wire(commit)));
        const cleared = commits[1]!.operations.filter((op) =>
          (op.type === "text/mark" && op.key === "toString" || op.type === "text/block" && op.key === "constructor") && op.value === null);
        assert.deepEqual(new Set(cleared.map((op) => op.type)), new Set(["text/mark", "text/block"]));
        writer.inbox.push(...commits);
        deliver(writer);
      }
      assert.deepEqual(settled((doc) => ({
        delta: doc.state.body.toDelta(), blocks: doc.state.body.blocks().map(({ attributes }) => attributes),
      })), { delta: [{ insert: "Two\nOne\nThree" }], blocks: [{}, {}, {}] });
    }
  });

  describe("keeps text typed in a moved paragraph in it", () => {
    for (const [where, index, expected] of [
      ["start", 4, "XTwo"], ["middle", 5, "TXwo"], ["end", 7, "TwoX"],
    ] as const) {
      it(`at its ${where}`, () => {
        assert.deepEqual(run(moveTwoUp, typeAt("X", index)), twice({ text: `${expected}\nOne\nThree`, headings: [2, null, null] }));
      });
    }

    for (const arrival of ["grouped", "interleaved"] as const) {
      it(`typed a character at a time, ${arrival}`, () => {
        assert.deepEqual(run(moveTwoUp, typeAt("abc", 7), arrival), twice({ text: "Twoabc\nOne\nThree", headings: [2, null, null] }));
      });
    }

    it("moved down, from the top", () => {
      const moveOneDown = (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 2); };
      assert.deepEqual(run(moveOneDown, typeAt("X", 0)), twice({ text: "Two\nXOne\nThree", headings: [2, null, null] }));
      assert.deepEqual(run(moveOneDown, typeAt("X", 3)), twice({ text: "Two\nOneX\nThree", headings: [2, null, null] }));
    });

    it("when it was emptied and typed in again", () => {
      const retype = (doc: Doc) => { doc.state.body.delete(4, 3); typeAt("New", 4)(doc); };
      assert.deepEqual(run(moveTwoUp, retype), twice({ text: "New\nOne\nThree", headings: [2, null, null] }));
    });

    it("with a new paragraph typed in it", () => {
      assert.deepEqual(run(moveTwoUp, typeAt("\nX", 7)), twice({ text: "Two\nX\nOne\nThree", headings: [2, null, null, null] }));
    });

    it("moved twice, to its last copy", () => {
      const twiceMoved = (doc: Doc) => { moveTwoUp(doc); doc.state.body.moveBlocks(0, 1, 3); };
      assert.deepEqual(run(twiceMoved, typeAt("!", 7)), twice({ text: "One\nThree\nTwo!", headings: [null, null, 2] }));
    });
  });

  it("leaves the old first paragraph's text where it is when a paragraph moves above it", () => {
    assert.deepEqual(run(moveTwoUp, typeAt("X", 0)), twice({ text: "Two\nXOne\nThree", headings: [2, null, null] }));
  });

  it("leaves text typed elsewhere where it is", () => {
    assert.deepEqual(run(moveTwoUp, typeAt("X", 13)), twice({ text: "Two\nOne\nThreeX", headings: [2, null, null] }));
    assert.deepEqual(run(moveTwoUp, typeAt("X", 3)), twice({ text: "Two\nOneX\nThree", headings: [2, null, null] }));
  });

  it("moves several paragraphs from the top, with typing in them and after them", () => {
    const topTwoDown = (doc: Doc) => { doc.state.body.moveBlocks(0, 2, 3); };
    assert.deepEqual(run(topTwoDown, typeAt("X", 5)), twice({ text: "Three\nOne\nTXwo", headings: [null, null, 2] }));
    assert.deepEqual(run(topTwoDown, typeAt("X", 8)), twice({ text: "XThree\nOne\nTwo", headings: [null, null, 2] }));
  });

  it("keeps a deletion in the moved paragraph", () => {
    const deleteW = (doc: Doc) => { doc.state.body.delete(5, 1); };
    assert.deepEqual(run(moveTwoUp, deleteW), twice({ text: "To\nOne\nThree", headings: [2, null, null] }));
  });

  it("keeps a paragraph attribute set on the moved paragraph", () => {
    const heading = (doc: Doc) => { doc.state.body.formatBlocks(4, 3, "heading", 3); };
    assert.deepEqual(run(moveTwoUp, heading), twice({ text: "Two\nOne\nThree", headings: [3, null, null] }));
    const first = (doc: Doc) => { doc.state.body.formatBlocks(0, 1, "heading", 1); };
    assert.deepEqual(run((doc) => { doc.state.body.moveBlocks(0, 1, 3); }, first), twice({ text: "Two\nThree\nOne", headings: [2, null, 1] }));
  });

  it("keeps a mark set on the moved paragraph", () => {
    const result = both(concurrent(Rich, { setup, resolve: follow, a: moveTwoUp, b: (doc) => { doc.state.body.format(5, 2, "bold", true); },
      view: (doc) => JSON.parse(JSON.stringify(doc.state.body.toDelta())) as unknown }));
    assert.deepEqual(result, twice([{ insert: "T" }, { insert: "wo", attributes: { bold: true } }, { insert: "\nOne\nThree" }]));
  });

  it("keeps an embed set in the moved paragraph", () => {
    const withImage = (doc: Doc) => { setup(doc); doc.state.body.insertEmbed(5, "image", { src: "a.png" }); };
    const result = both(concurrent(Rich, { setup: withImage, resolve: follow, a: moveTwoUp,
      b: (doc) => { doc.state.body.setEmbed(5, { src: "b.png" }); },
      view: (doc) => JSON.parse(JSON.stringify(doc.state.body.toDelta())) as unknown }));
    assert.deepEqual(result, twice([{ insert: "T" }, { insert: { image: { src: "b.png" } } }, { insert: "wo\nOne\nThree" }]));
  });

  it("keeps one copy of a paragraph two writers move at once: the first move wins", () => {
    const moveTwoDown = (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 3); };
    const result = concurrent(Rich, { setup, view, resolve: follow, a: moveTwoUp, b: moveTwoDown });
    assert.deepEqual(result.ab.view, { text: "Two\nOne\nThree", headings: [2, null, null] });
    assert.deepEqual(result.ba.view, { text: "One\nThree\nTwo", headings: [null, null, 2] });
  });

  it("keeps the first paragraph's attributes a writer sets in the batch of a move that loses", () => {
    const moveAndFormat = (doc: Doc) => {
      doc.transact(() => {
        doc.state.body.moveBlocks(1, 1, 3);
        doc.state.body.formatBlocks(0, 1, "heading", 1);
      });
    };
    const result = concurrent(Rich, { setup, view, resolve: follow, a: moveAndFormat, b: moveTwoUp });
    assert.deepEqual(result.ab.view, { text: "One\nThree\nTwo", headings: [1, null, 2] });
    assert.deepEqual(result.ba.view, { text: "Two\nOne\nThree", headings: [2, 1, null] });
  });

  describe("when a move loses, keeps what its batch typed in the copy in the paragraph", () => {
    // Every pair of targets for a paragraph from the top, the middle and the end.
    const targets = [0, 1, 2, 3].flatMap((first) => [0, 1, 2, 3].map((second) => [first, second] as const));
    const labels = ["One", "Two", "Three"];
    for (const [name, act, expected] of [
      ["after its first letter", (doc: Doc, at: number) => { doc.state.body.insert(at + 1, "X"); }, (label: string) => `${label[0]}X${label.slice(1)}`],
      ["at its start", (doc: Doc, at: number) => { doc.state.body.insert(at, "X"); }, (label: string) => `X${label}`],
      ["at its end", (doc: Doc, at: number, label: string) => { doc.state.body.insert(at + label.length, "X"); }, (label: string) => `${label}X`],
      ["in several places, with a letter deleted", (doc: Doc, at: number) => {
        doc.state.body.insert(at + 1, "X");
        doc.state.body.insert(at + 2, "Y");
        doc.state.body.delete(at + 3, 1);
      }, (label: string) => `${label[0]}XY${label.slice(2)}`],
    ] as const) {
      it(name, () => {
        for (const [index, label] of labels.entries()) {
          for (const [first, second] of targets) {
            const { a, b, send, settled } = writers(Rich, follow, setup);
            a.doc.state.body.moveBlocks(index, 1, first);
            b.doc.transact(() => {
              b.doc.state.body.moveBlocks(index, 1, second);
              act(b.doc, b.doc.state.body.toString().indexOf(label), label);
            });
            send(a);
            send(b);
            const paragraphs = settled(view).text.split("\n");
            const wanted = labels.map((each) => (each === label ? expected(label) : each));
            assert.deepEqual(paragraphs.toSorted(), wanted.toSorted(), `${label} to ${first} and ${second}`);
          }
        }
      });
    }

    it("and what it typed at the start of the paragraph that became first in that one", () => {
      for (const target of [2, 3]) {
        const { a, b, send, settled } = writers(Rich, follow, setup);
        a.doc.state.body.moveBlocks(0, 1, 3);
        b.doc.transact(() => {
          b.doc.state.body.moveBlocks(0, 1, target);
          b.doc.state.body.insert(0, "X");
        });
        send(a);
        send(b);
        assert.deepEqual(settled(view), { text: "XTwo\nThree\nOne", headings: [2, null, null] }, `to ${target}`);
      }
    });

    it("and what it typed at the start of any paragraph before it learned that", () => {
      // Moved from the top, the line breaks that start two paragraphs change places.
      for (const target of [2, 3]) for (const label of ["One", "Two", "Three"]) {
        const { a, b, send, settled } = writers(Rich, follow, setup);
        a.doc.state.body.moveBlocks(0, 1, 2);
        b.doc.state.body.moveBlocks(0, 1, target);
        b.doc.state.body.insert(b.doc.state.body.toString().indexOf(label), "X");
        send(a);
        send(b);
        const wanted = ["Two", "One", "Three"].map((each) => (each === label ? `X${each}` : each)).join("\n");
        assert.deepEqual(settled(view), { text: wanted, headings: [2, null, null] }, `${label}, moved to ${target}`);
      }
    });

    it("with an embed in the paragraph", () => {
      const { a, b, send, settled } = writers(Rich, follow, (doc) => {
        setup(doc);
        doc.state.body.insertEmbed(1, "image", "cat.png");
      });
      a.doc.state.body.moveBlocks(0, 1, 2);
      b.doc.state.body.moveBlocks(0, 1, 3);
      b.doc.state.body.insert(0, "X");
      b.doc.state.body.insert(b.doc.state.body.length - 4, "Y");
      const sent = b.doc.state.body.toString().split("\n");
      send(a);
      send(b);
      assert.deepEqual(settled((doc) => doc.state.body.toString()).split("\n").toSorted(), sent.toSorted());
    });

    it("with a mark over the typing and the text around it", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      a.doc.state.body.moveBlocks(1, 1, 0);
      b.doc.transact(() => {
        b.doc.state.body.moveBlocks(1, 1, 3);
        b.doc.state.body.insert(11, "X");
        b.doc.state.body.format(10, 3, "bold", true);
      });
      send(a);
      send(b);
      assert.deepEqual(settled((doc) => doc.state.body.toDelta()),
        [{ insert: "TXw", attributes: { bold: true } }, { insert: "o\nOne\nThree" }]);
    });
  });

  describe("keeps paragraphs apart when one is split while it moves", () => {
    const labels = ["Aaa", "Bbb", "Ccc"];
    const typings = ["\n", "X\nY", "\n\n"];
    const open = () => writers(Rich, follow, (doc) => { doc.state.body.insert(0, labels.join("\n")); });
    const body = (doc: Doc) => doc.state.body.toString();
    const sorted = (value: string) => value.split("\n").toSorted();
    /** Every move of one or two of `count` paragraphs that changes their order. */
    const moves = (count: number) => Array.from({ length: count }, (_, from) => [1, 2].flatMap((moved) => from + moved > count ? []
      : Array.from({ length: count + 1 }, (__, to) => [from, moved, to] as const).filter(([, , to]) => to < from || to > from + moved))).flat();

    it("by another writer, whichever arrives first", () => {
      for (const typed of typings) for (const move of moves(3)) for (let at = 0; at <= 11; at++) for (const typingFirst of [true, false]) {
        const { a, b, send, settled } = open();
        a.doc.state.body.moveBlocks(...move);
        b.doc.state.body.insert(at, typed);
        const sent = body(b.doc);
        for (const writer of typingFirst ? [b, a] : [a, b]) send(writer);
        assert.deepEqual(sorted(settled(body)), sorted(sent), `${JSON.stringify(typed)} at ${at}, move ${move.join(", ")}, typing first: ${typingFirst}`);
      }
    });

    it("by its own writer, before the server answers", () => {
      for (const typed of typings) for (const move of moves(2 + typed.split("\n").length)) for (let at = 0; at <= 11; at++) {
        const { a, send, settled } = open();
        a.doc.state.body.insert(at, typed);
        a.doc.state.body.moveBlocks(...move);
        const sent = body(a.doc);
        send(a);
        assert.equal(settled(body), sent, `${JSON.stringify(typed)} at ${at}, move ${move.join(", ")}`);
      }
    });

    it("by another writer before an undo of the move", () => {
      for (const received of [true, false]) for (const move of moves(3)) for (let at = 0; at <= 11; at++) {
        const { a, b, send, sync, settled } = open();
        a.doc.state.body.moveBlocks(...move);
        sync();
        b.doc.state.body.insert(at, "\n");
        if (received) sync(); else send(b);
        a.history.undo();
        send(a);
        for (const paragraph of settled(body).split("\n")) {
          assert.ok(new Set(paragraph.toLowerCase()).size <= 1, `${paragraph}: line break at ${at}, move ${move.join(", ")}, received: ${received}`);
        }
      }
    });

    it("by a writer that also moves paragraphs between the parts, which hold the other writer's typing", () => {
      for (const typed of ["x", "\n"]) {
        const { a, b, send, settled } = open();
        // Splits the last paragraph and moves the one before it in between.
        a.doc.state.body.insert(9, "\n");
        a.doc.state.body.moveBlocks(1, 1, 3);
        // Types in the paragraph that moved, then moves the one that was split.
        b.doc.state.body.insert(6, typed);
        b.doc.state.body.moveBlocks(typed === "x" ? 2 : 3, 1, 1);
        send(a);
        send(b);
        assert.deepEqual(settled(body).split("\n"), ["Aaa", "C", "cc", ...`Bb${typed}b`.split("\n")]);
      }
    });

    it("by each of two writers, who both move paragraphs after it", () => {
      for (const first of [3, 4, 6, 7]) for (const move of moves(4)) for (const second of [3, 4, 6, 7]) for (const other of moves(4)) {
        const { a, b, send, settled } = writers(Rich, follow, (doc) => { doc.state.body.insert(0, "Aa\nBb\nCc"); });
        a.doc.state.body.insert(first, "\n");
        a.doc.state.body.moveBlocks(...move);
        b.doc.state.body.insert(second, "\n");
        b.doc.state.body.moveBlocks(...other);
        send(a);
        send(b);
        const result = settled(body), name = `${JSON.stringify(result)}: at ${first}, move ${move.join(", ")}, then at ${second}, move ${other.join(", ")}`;
        assert.equal(Array.from(result.replaceAll("\n", "")).sort().join(""), "ABCabc", name);
        for (const paragraph of result.split("\n")) assert.ok(new Set(paragraph.toLowerCase()).size <= 1, name);
      }
    });

    it("by a long paste, without searching it again for each line", () => {
      const { a, b, send, settled } = open();
      a.doc.state.body.insert(5, "a line\n".repeat(3000));
      b.doc.state.body.moveBlocks(1, 1, 3);
      const sent = body(a.doc);
      send(a);
      const started = performance.now();
      send(b);
      assert.ok(performance.now() - started < 5000, "the move is resolved in time");
      assert.deepEqual(sorted(settled(body)), sorted(sent));
    });
  });

  describe("keeps every paragraph once and apart when a batch moves twice", () => {
    const labels = ["Aaa", "Bbb", "Ccc", "Ddd"];
    const targets = [0, 1, 2, 3, 4];
    const moves = labels.flatMap((_, index) => targets.map((to) => [index, to] as const));
    /** What each pair of moves in one batch leaves, with `other` sent first, and what the batch's writer saw. */
    const every = (other: (doc: Doc) => void, check: (text: string, name: string, sent: string) => void, act: (doc: Doc) => void = () => {}, later: (doc: Doc) => void = () => {}) => {
      for (const first of moves) for (const second of moves) {
        const { a, b, send, settled } = writers(Rich, follow, (doc) => { doc.state.body.insert(0, labels.join("\n")); });
        other(a.doc);
        b.doc.transact(() => {
          b.doc.state.body.moveBlocks(first[0], 1, first[1]);
          b.doc.state.body.moveBlocks(second[0], 1, second[1]);
          act(b.doc);
        });
        later(b.doc);
        const sent = b.doc.state.body.toString();
        send(a);
        send(b);
        check(settled((doc) => doc.state.body.toString()), `${first.join(" to ")}, then ${second.join(" to ")}`, sent);
      }
    };

    for (const [name, other] of [
      ["another writer typed in one of them", (doc: Doc) => { doc.state.body.insert(9, "z"); }],
      ["another writer moved another paragraph", (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 2); }],
      ["another writer moved one of them to the top", (doc: Doc) => { doc.state.body.moveBlocks(2, 1, 0); }],
    ] as const) {
      it(name, () => {
        every(other, (result, pair) => { assert.deepEqual(result.replace("z", "").split("\n").toSorted(), labels, pair); });
      });
      it(`${name}, with typing at the start of a paragraph after the moves`, () => {
        for (const at of [0, 4, 8, 12]) {
          every(other, (result, pair, sent) => {
            assert.deepEqual(result.replace("z", "").split("\n").toSorted(), sent.split("\n").toSorted(), `${pair}, typed at ${at}`);
          }, (doc) => { doc.state.body.insert(at, "X"); });
        }
      });
      it(`${name}, with typing there in later transactions`, () => {
        for (const at of [0, 4, 8, 12]) {
          every(other, (result, pair, sent) => {
            assert.deepEqual(result.replace("z", "").split("\n").toSorted(), sent.split("\n").toSorted(), `${pair}, typed at ${at}`);
          }, undefined, (doc) => {
            doc.state.body.insert(at, "X");
            doc.state.body.insert(at, "Y");
          });
        }
      });
    }

    it("and keeps the moves when nobody else changed the Text", () => {
      const Two = defineDocument({ body: text(), title: text() });
      for (const first of moves) for (const second of moves) {
        const { a, b, send, settled } = writers(Two, ({ batch, concurrent: changes }) => changes?.followMoves("body", batch.operations) ?? batch.operations,
          (doc) => { doc.state.body.insert(0, labels.join("\n")); });
        a.doc.state.title.insert(0, "z");
        b.doc.transact(() => {
          b.doc.state.body.moveBlocks(first[0], 1, first[1]);
          b.doc.state.body.moveBlocks(second[0], 1, second[1]);
        });
        const sent = b.doc.state.body.toString();
        send(a);
        send(b);
        assert.equal(settled((doc) => doc.state.body.toString()), sent, `${first.join(" to ")}, then ${second.join(" to ")}`);
      }
    });
  });

  it("keeps only the first of two moves to the top", () => {
    // Which paragraph a move to the top swaps with depends on the paragraph it finds there: the
    // later move loses as a whole, and every paragraph stays once.
    const result = concurrent(Rich, { setup, view, resolve: follow, a: moveTwoUp, b: (doc) => { doc.state.body.moveBlocks(2, 1, 0); } });
    assert.deepEqual(result.ab.view, { text: "Two\nOne\nThree", headings: [2, null, null] });
    assert.deepEqual(result.ba.view, { text: "Three\nOne\nTwo", headings: [null, null, 2] });
  });

  it("makes a stale move off the top lose when another paragraph now follows the moved one", () => {
    // The move swaps the text start with the line break after the first paragraph, as its writer
    // saw the text. Another writer put a paragraph there since, after typing the stale writer did
    // not see: that line break no longer starts the paragraph after it.
    const { a, b, sync, settled } = writers(Rich, follow, setup);
    a.doc.state.body.insert(3, "X");
    a.doc.state.body.moveBlocks(2, 1, 1);
    b.doc.state.body.moveBlocks(0, 1, 2);
    sync();
    assert.deepEqual(settled(view), { text: "OneX\nThree\nTwo", headings: [null, null, 2] });
  });

  describe("keeps paragraphs apart in every small case", () => {
    const Plain = defineDocument({ body: text() });
    type Body = ClientDocument<typeof Plain.definition>["state"]["body"];
    const moves = (paragraphs: number) => Array.from({ length: paragraphs }, (_, from) => [1, 2].flatMap((count) =>
      Array.from({ length: paragraphs + 1 }, (_to, to) => [from, count, to] as const)
        .filter(([, , to]) => from + count <= paragraphs && (to < from || to > from + count)))).flat();
    /** The paragraphs once `b`'s edits and `a`'s, which do not see each other, reached the server, in both orders. */
    const results = (start: string, a: (body: Body, transact: (edit: () => void) => void) => void, b: (body: Body) => void) =>
      [true, false].map((first) => {
        const pair = writers(Plain, ({ batch, concurrent: changes }) => changes?.followMoves("body", batch.operations) ?? batch.operations,
          (doc) => { doc.state.body.insert(0, start); });
        a(pair.a.doc.state.body, (edit) => { pair.a.doc.transact(edit); });
        b(pair.b.doc.state.body);
        pair.send(first ? pair.a : pair.b);
        return pair.settled((doc) => doc.state.body.toString()).split("\n");
      });

    it("when a transaction types at the end of a paragraph and moves another after it, where another writer types too", () => {
      for (const at of [2, 5, 8]) for (const deleted of [false, true]) for (const move of moves(3)) {
        const label = "abc"[(at - 2) / 3]!;
        const all = results("Aa\nBb\nCc", (body, transact) => {
          if (deleted) body.delete(at - 1, 1);
          transact(() => { body.insert(deleted ? at - 1 : at, label); body.moveBlocks(...move); });
        }, (body) => { body.insert(at, label); });
        for (const paragraphs of all) {
          const wanted = ["Aa", "Bb", "Cc"].map((paragraph) => (paragraph.endsWith(label) ? paragraph + (deleted ? label : label + label) : paragraph));
          assert.deepEqual(paragraphs.toSorted(), wanted, JSON.stringify({ at, deleted, move }));
        }
      }
    });

    it("when one writer moves the first paragraph, and another presses Enter there and moves paragraphs next to it", () => {
      for (const start of ["\nA\n\nB", "\nA\nB\nC", "A\n\nB"]) for (const at of [0, 1]) {
        const count = start.split("\n").length, letters = start.split("\n").filter((line) => line !== "").toSorted();
        for (const move of moves(count + 1)) for (const top of moves(count).filter(([from]) => from === 0)) {
          const all = results(start, (body) => { body.insert(at, "\n"); body.moveBlocks(...move); }, (body) => { body.moveBlocks(...top); });
          for (const paragraphs of all) {
            const name = JSON.stringify({ start, at, move, top, paragraphs });
            assert.deepEqual(paragraphs.filter((line) => line !== "").toSorted(), letters, name);
            assert.equal(paragraphs.length, count + 1, name);
          }
        }
      }
    });

    it("when another writer presses Enter at the end of the first paragraph, which still moves away", () => {
      for (const paragraphs of results("A\n\nB", (body) => { body.insert(1, "\n"); }, (body) => { body.moveBlocks(0, 1, 3); })) {
        assert.deepEqual(paragraphs, ["", "B", "A", ""]);
      }
    });
  });

  it("leaves typing where a deletion does when a batch moves a paragraph to the top and deletes it", () => {
    // The batch deletes the new line break with the copy, so it took no line break's place: text
    // typed after the line break the move deleted does not go to the text start.
    const { a, b, send, settled } = writers(Rich, follow, setup);
    b.doc.transact(() => {
      b.doc.state.body.moveBlocks(2, 1, 0);
      b.doc.state.body.delete(0, 6);
    });
    a.doc.state.body.insert(8, "X");
    send(b);
    send(a);
    assert.deepEqual(settled(view), { text: "One\nTwoX", headings: [null, 2] });
  });

  describe("finds the line break a move to or from the top swaps among the batch's other deletions", () => {
    it("so a move to the top that loses goes back whole, and the deletion stays", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      a.doc.state.body.moveBlocks(2, 1, 0);
      b.doc.transact(() => {
        b.doc.state.body.moveBlocks(1, 1, 0);
        b.doc.state.body.delete(5, 1);
      });
      send(a);
      send(b);
      assert.deepEqual(settled(view), { text: "Three\nOe\nTwo", headings: [null, null, 2] });
    });

    it("so typing at the start of a paragraph moved to the top goes with it", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      b.doc.transact(() => {
        b.doc.state.body.moveBlocks(2, 1, 0);
        b.doc.state.body.delete(7, 1);
      });
      a.doc.state.body.insert(8, "X");
      send(b);
      send(a);
      assert.deepEqual(settled(view), { text: "XThree\nOe\nTwo", headings: [null, null, 2] });
    });

    it("so typing at the start of the paragraph that becomes first goes there", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      b.doc.transact(() => {
        b.doc.state.body.moveBlocks(0, 1, 3);
        b.doc.state.body.delete(5, 1);
      });
      a.doc.state.body.insert(4, "X");
      send(b);
      send(a);
      assert.deepEqual(settled(view), { text: "XTwo\nTree\nOne", headings: [2, null, null] });
    });

    it("even when the batch deleted the text right after the moved text, whose value the server no longer has", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      b.doc.transact(() => {
        b.doc.state.body.delete(2, 1);
        b.doc.state.body.moveBlocks(0, 1, 3);
      });
      a.doc.state.body.insert(4, "X");
      send(b);
      send(a);
      assert.deepEqual(settled(view), { text: "XTwo\nThree\nOn", headings: [2, null, null] });
    });

    it("and keeps typing after a character the batch deleted in the moved paragraph", () => {
      for (const [name, move, at, expected] of [
        ["to the top", (doc: Doc) => { doc.state.body.delete(5, 1); moveTwoUp(doc); }, 6, { text: "TXo\nOne\nThree", headings: [2, null, null] }],
        ["from the top", (doc: Doc) => { doc.state.body.delete(1, 1); doc.state.body.moveBlocks(0, 1, 3); }, 2, { text: "Two\nThree\nOXe", headings: [2, null, null] }],
      ] as const) {
        const { a, b, send, settled } = writers(Rich, follow, setup);
        b.doc.transact(() => { move(b.doc); });
        a.doc.state.body.insert(at, "X");
        send(a);
        send(b);
        assert.deepEqual(settled(view), expected, name);
      }
    });
  });

  it("keeps typing in paragraphs a batch joins before or after moving them", () => {
    for (const [name, act, expected] of [
      ["joined, then moved to the top", (doc: Doc) => { doc.state.body.delete(7, 1); moveTwoUp(doc); }, { text: "TwoThreeX\nOne", headings: [2, null] }],
      ["joined with text deleted across the line break, then moved to the top", (doc: Doc) => { doc.state.body.delete(7, 2); moveTwoUp(doc); },
        { text: "TwohreeX\nOne", headings: [2, null] }],
      ["moved, then joined around where it was", (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 3); doc.state.body.delete(3, 1); }, { text: "OneThreeX\nTwo", headings: [null, 2] }],
    ] as const) {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      b.doc.transact(() => { act(b.doc); });
      a.doc.state.body.insert(13, "X");
      send(a);
      send(b);
      assert.deepEqual(settled(view), expected, name);
    }
  });

  describe("keeps a mark over text typed in a moved paragraph as its writer saw it, whichever arrives first", () => {
    const Marked = defineDocument({ body: text({ marks: { link: { expand: "none" }, bold: { expand: "after" }, italic: { expand: "both" } } }) });
    type MarkedDoc = ClientDocument<typeof Marked.definition>;
    const followMarked: ServerResolver<typeof Marked.definition> = ({ batch, concurrent: changes }) =>
      changes === null ? batch.operations : changes.followMoves("body", batch.operations);
    /** The text, with what has `key` in brackets. */
    type Key = "link" | "bold" | "italic";
    const marked = (key: Key) => (doc: MarkedDoc) =>
      doc.state.body.toDelta().map(({ insert, attributes }) => (attributes?.[key] === undefined ? insert : `[${insert}]`)).join("");
    type Order = "move" | "typing" | "mark";
    /**
     * One writer moves the last paragraph to the top while the other types "xyz" at its end and then
     * marks `[from, from + count)`, in the typing's batch or the next one. The move arrives first,
     * between the typing and the mark, or last.
     */
    const markAfterTyping = (key: Key, from: number, count: number, order: Order, batches: 1 | 2) => {
      const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
      b.doc.state.body.moveBlocks(2, 1, 0);
      if (order === "move") send(b);
      const mark = () => { a.doc.state.body.format(from, count, key, key === "link" ? "u" : true); };
      if (batches === 1) a.doc.transact(() => { a.doc.state.body.insert(11, "xyz"); mark(); });
      else {
        a.doc.state.body.insert(11, "xyz");
        send(a);
        if (order === "typing") send(b);
        mark();
      }
      send(a);
      return settled(marked(key));
    };
    const orders = (expected: string, markFirst = expected) => (["move", "typing", "mark"] as const).flatMap((order) =>
      ([1, 2] as const).filter((batches) => order !== "typing" || batches === 2).map((batches) => ({ order, batches, expected: order === "mark" ? markFirst : expected })));
    for (const [what, from, count, expected, markFirst] of [
      ["the moved paragraph and the typing", 8, 6, "[Cccxyz]\nAaa\nBbb"],
      ["from inside the moved paragraph to the typing's end", 9, 5, "C[ccxyz]\nAaa\nBbb"],
      ["from inside the moved paragraph into the typing", 9, 3, "C[ccx]yz\nAaa\nBbb"],
      ["inside the typing", 12, 1, "Cccx[y]z\nAaa\nBbb"],
      ["the moved paragraph before the typing", 8, 3, "[Ccc]xyz\nAaa\nBbb"],
      // Reaching outside the moved text, a mark keeps to what did not move, unless it came first:
      // then the moved text takes it along.
      ["from before the moved paragraph into the typing", 1, 12, "Cccxyz\nA[aa\nBbb]", "[Cccxy]z\nA[aa\nBbb]"],
      ["from before the moved paragraph to the typing's start", 1, 11, "Cccxyz\nA[aa\nBbb]", "[Cccx]yz\nA[aa\nBbb]"],
    ] as const) {
      it(what, () => {
        // A key that expands after the text ends the mark at the text end when it reaches it.
        for (const key of ["link", "bold"] as const) for (const { order, batches, expected: each } of orders(expected, markFirst)) {
          assert.equal(markAfterTyping(key, from, count, order, batches), each, `${key}, ${order} first, ${batches} batch(es)`);
        }
      });
    }

    it("from text that moves to typing the writer still sees where it typed it, having seen the move", () => {
      const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
      b.doc.state.body.moveBlocks(2, 1, 0);
      send(b);
      a.doc.state.body.insert(11, "xyz");
      send(a);
      // The move arrives, but not yet the commit of the typing, which a still shows at the end of the text.
      a.doc.receive(a.inbox.shift()!);
      assert.equal(a.doc.state.body.toString(), "Ccc\nAaa\nBbbxyz");
      a.doc.state.body.format(8, 6, "link", "u");
      send(a);
      assert.equal(settled(marked("link")), "Cccxyz\nAaa\n[Bbb]");
    });

    it("whose ends two moves took apart the other way round: it keeps to the old place", () => {
      const { a, b, send, deliver, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc\nDdd"); });
      b.doc.state.body.moveBlocks(1, 1, 4);
      send(b);
      deliver(b);
      b.doc.state.body.moveBlocks(1, 1, 0);
      send(b);
      assert.equal(b.doc.state.body.toString(), "Ccc\nAaa\nDdd\nBbb");
      a.doc.state.body.format(5, 5, "link", "u");
      send(a);
      assert.equal(settled(marked("link")), "Ccc\nAaa\nDdd\nBbb");
    });

    describe("and a mark over text typed at the text start", () => {
      /**
       * One writer moves paragraphs while the other types "xy" at the text start and then marks
       * `[from, from + count)`, in the typing's batch or the next one, with the move arriving first,
       * between the typing and the mark, or once it marked.
       */
      const markAtStart = (key: Key, move: readonly [number, number, number], from: number, count: number, order: Order, batches: 1 | 2) => {
        const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
        b.doc.state.body.moveBlocks(...move);
        if (order === "move") send(b);
        const mark = () => { a.doc.state.body.format(from, count, key, key === "link" ? "u" : true); };
        if (batches === 1) a.doc.transact(() => { a.doc.state.body.insert(0, "xy"); mark(); });
        else {
          a.doc.state.body.insert(0, "xy");
          send(a);
          if (order === "typing") send(b);
          mark();
        }
        send(a);
        return settled(marked(key));
      };
      for (const [what, move, from, count, expected] of [
        // The typing stays in the first paragraph, which did not move.
        ["with a paragraph moved to the top before it", [2, 1, 0], 0, 2, "Ccc\n[xy]Aaa\nBbb"],
        ["inside it, with a paragraph moved to the top", [2, 1, 0], 1, 1, "Ccc\nx[y]Aaa\nBbb"],
        // Typing that arrived first, the server types again after the moved paragraph: it stays where its writer saw it.
        ["and the first paragraph, with a paragraph moved to the top", [2, 1, 0], 0, 3, "Ccc\n[xyA]aa\nBbb"],
        ["inside it and the first paragraph, with a paragraph moved to the top", [2, 1, 0], 1, 2, "Ccc\nx[yA]aa\nBbb"],
        // The typing goes with the first paragraph.
        ["with the first paragraph moved away", [0, 1, 3], 0, 2, "Bbb\nCcc\n[xy]Aaa"],
        ["and the first paragraph, moved away", [0, 1, 3], 0, 3, "Bbb\nCcc\n[xyA]aa"],
        ["and all of the first paragraph, moved away", [0, 1, 3], 0, 5, "Bbb\nCcc\n[xyAaa]"],
      ] as const) {
        it(what, () => {
          for (const key of ["link", "bold"] as const) for (const order of ["move", "typing", "mark"] as const) for (const batches of [1, 2] as const) {
            // In one batch, the typing arrives with the mark.
            if (order === "typing" && batches === 1) continue;
            assert.equal(markAtStart(key, move, from, count, order, batches), expected, `${key}, move ${order === "mark" ? "last" : order === "move" ? "first" : "after the typing"}, ${batches} batch(es)`);
          }
        });
      }
    });

    it("from the text start or to the text end, keeps to the text its writer saw there, past paragraphs moved there", () => {
      // Italic expands at both ends, so a mark over the first or last text runs from the text start or to its end.
      for (const [what, move, typed, from, count, expected] of [
        ["from the start, with a paragraph moved to the top", [2, 1, 0], [0, "xy"], 0, 3, "Ccc[\nxyA]aa\nBbb"],
        ["from the start, over the typing only", [2, 1, 0], [0, "xy"], 0, 2, "Ccc[\nxy]Aaa\nBbb"],
        ["to the end, with a paragraph moved to the end", [0, 1, 3], [11, "z"], 10, 2, "Bbb\nCc[cz\n]Aaa"],
        ["to the end, over the whole last paragraph", [1, 1, 3], [11, "z"], 8, 4, "Aaa\n[Cccz]\nBbb"],
        // What moved away from there, the mark follows, as before.
        ["from the start, with the first paragraph moved away", [0, 1, 3], [0, "xy"], 0, 3, "Bbb\nCcc\n[xyA]aa"],
        ["to the end, with the last paragraph moved away", [2, 1, 0], [11, "z"], 10, 2, "Cc[cz]\nAaa\nBbb"],
      ] as const) {
        for (const order of ["move", "typing", "mark"] as const) {
          const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
          b.doc.state.body.moveBlocks(move[0], move[1], move[2]);
          if (order === "move") send(b);
          a.doc.state.body.insert(typed[0], typed[1]);
          send(a);
          if (order === "typing") send(b);
          a.doc.state.body.format(from, count, "italic", true);
          send(a);
          assert.equal(settled(marked("italic")), expected, `${what}, move ${order === "mark" ? "last" : order === "move" ? "first" : "after the typing"}`);
        }
      }
    });

    it("from the text start or to the text end, keeps to the paragraph a move the server took back left there", () => {
      for (const [what, first, losing, from, count, expected] of [
        // Both move to the top, so the server takes the second move back and the last paragraph stays at the end.
        ["to the end", [1, 1, 0], [2, 1, 0], 8, 3, "Bbb\nAaa\n[Ccc]"],
        // A copy now follows the first paragraph where its writer saw the next one, so its move away is taken back.
        ["from the start", [2, 1, 1], [0, 1, 3], 0, 4, "[Aaa\n]Ccc\nBbb"],
      ] as const) {
        for (const order of ["move", "mark"] as const) {
          const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
          a.doc.state.body.moveBlocks(first[0], first[1], first[2]);
          send(a);
          b.doc.state.body.moveBlocks(losing[0], losing[1], losing[2]);
          if (order === "move") send(b);
          a.doc.state.body.format(from, count, "italic", true);
          send(a);
          assert.equal(settled(marked("italic")), expected, `${what}, the mark ${order === "move" ? "after" : "before"} the move taken back`);
        }
      }
    });

    it("over text typed at the text start that the server typed again after a move to the top, which its writer undid", () => {
      for (const key of ["link", "bold"] as const) for (const undoFirst of [true, false]) {
        const { a, b, send, deliver, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
        a.doc.state.body.insert(0, "xy");
        send(a);
        b.doc.state.body.moveBlocks(2, 1, 0);
        send(b);
        const undo = () => { deliver(b); b.history.undo(); send(b); };
        if (undoFirst) undo();
        a.doc.state.body.format(0, 3, key, key === "link" ? "u" : true);
        send(a);
        if (!undoFirst) undo();
        assert.equal(settled(marked(key)), "[xyA]aa\nBbb\nCcc", `${key}, undone ${undoFirst ? "before" : "after"} the mark`);
      }
    });

    it("over text typed at the text start, after typing another writer placed in the first paragraph it moved", () => {
      for (const key of ["link", "bold", "italic"] as const) {
        const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
        b.doc.state.body.moveBlocks(0, 1, 3);
        b.doc.state.body.insert(8, "z");
        send(b);
        a.doc.state.body.insert(0, "xy");
        send(a);
        a.doc.state.body.format(0, 3, key, key === "link" ? "u" : true);
        send(a);
        assert.equal(settled(marked(key)), "Bbb\nCcc\n[xyzA]aa", key);
      }
    });

    it("in a batch whose own move loses, as without that move", () => {
      // Both move to the top: the second move loses, and the rest of its batch follows the first.
      const markAndMoveToo = (move: boolean) => {
        const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
        b.doc.state.body.moveBlocks(2, 1, 0);
        send(b);
        a.doc.state.body.insert(11, "xyz");
        send(a);
        a.doc.transact(() => {
          a.doc.state.body.format(8, 5, "link", "u");
          if (move) a.doc.state.body.moveBlocks(1, 1, 0);
        });
        send(a);
        return settled(marked("link"));
      };
      assert.equal(markAndMoveToo(false), "[Cccxy]z\nAaa\nBbb");
      assert.equal(markAndMoveToo(true), markAndMoveToo(false));
    });

    describe("and a mark from the text start or to its end, over a paragraph moved away from there", () => {
      /** One writer moves paragraphs while the other marks `[from, from + count)`, the move arriving first or last. */
      const markAndMove = (key: Key, move: readonly [number, number, number], from: number, count: number, order: "move" | "mark") => {
        const { a, b, send, settled } = writers(Marked, followMarked, (doc) => { doc.state.body.insert(0, "Aaa\nBbb\nCcc"); });
        b.doc.state.body.moveBlocks(...move);
        if (order === "move") send(b);
        a.doc.state.body.format(from, count, key, key === "link" ? "u" : true);
        send(a);
        return settled(marked(key));
      };
      for (const [what, key, move, from, count, expected, markFirst] of [
        ["the last paragraph, to the text end", "bold", [2, 1, 0], 8, 3, "[Ccc]\nAaa\nBbb"],
        ["the first paragraph, from the text start", "italic", [0, 1, 3], 0, 3, "Bbb\nCcc\n[Aaa]"],
        // Reaching outside the moved text, it keeps to what did not move.
        ["from before the last paragraph to the text end", "bold", [2, 1, 0], 1, 10, "Ccc\nA[aa\nBbb]", "[Ccc]\nA[aa\nBbb]"],
        // The paragraph at the text end did not move: the mark stays.
        ["the last paragraph, which stayed at the text end", "bold", [0, 1, 2], 8, 3, "Bbb\nAaa\n[Ccc]"],
      ] as const) {
        it(what, () => {
          assert.equal(markAndMove(key, move, from, count, "move"), expected, "move first");
          assert.equal(markAndMove(key, move, from, count, "mark"), markFirst ?? expected, "mark first");
        });
      }
    });
  });

  it("does nothing without a move", () => {
    assert.deepEqual(run(typeAt("X", 0), typeAt("Y", 13)), twice({ text: "XOne\nTwo\nThreeY", headings: [null, 2, null] }));
  });

  it("chains with the other policies", () => {
    const chained: ServerResolver<typeof Draft.definition> = (context) => resolveConcurrent({ ...context, batch: {
      ...context.batch, operations: context.concurrent?.followMoves("body", context.batch.operations) ?? context.batch.operations,
    } });
    const draft = (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.insert(0, "One\nTwo two\nThree"); };
    const words = (doc: ClientDocument<typeof Draft.definition>) => doc.state.body.toString();
    // Typing lands in the moved paragraph.
    assert.deepEqual(both(concurrent(Draft, { setup: draft, view: words, resolve: chained,
      a: (doc) => { doc.state.body.moveBlocks(1, 1, 0); }, b: (doc) => { doc.state.body.insert(11, "!"); } })), twice("Two two!\nOne\nThree"));
    // A move is neither a deletion nor a replacement to them: two moves keep every paragraph, as
    // followMoves alone does.
    const followOnly: ServerResolver<typeof Draft.definition> = ({ batch, concurrent: changes }) =>
      changes?.followMoves("body", batch.operations) ?? batch.operations;
    const four = (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.insert(0, "One\nTwo\nThree\nFour"); };
    for (const [a, b] of [[[0, 1, 2], [1, 2, 4]], [[3, 1, 2], [1, 2, 4]], [[1, 1, 4], [3, 1, 1]], [[2, 1, 0], [1, 1, 4]]] as const) {
      const move = (args: readonly [number, number, number]) => (doc: ClientDocument<typeof Draft.definition>) => { doc.state.body.moveBlocks(...args); };
      const options = { setup: four, view: words, a: move(a), b: move(b) };
      const result = both(concurrent(Draft, { ...options, resolve: chained }));
      assert.deepEqual(result, both(concurrent(Draft, { ...options, resolve: followOnly })), JSON.stringify([a, b]));
      for (const body of result) assert.deepEqual(body.split("\n").sort(), ["Four", "One", "Three", "Two"], `${JSON.stringify([a, b])}: ${body}`);
    }
    // Text typed inside a concurrent deletion of part of it is still dropped.
    assert.deepEqual(both(concurrent(Draft, { setup: draft, view: words, resolve: chained,
      a: (doc) => { doc.state.body.delete(4, 4); }, b: (doc) => { doc.state.body.insert(6, "X"); } })), twice("One\ntwo\nThree"));
  });

  it("tells the mover only what the server changed, not its own copies", () => {
    const { a, b, send, settled } = writers(Rich, follow, setup);
    const events: { dropped: readonly DocumentOperation<typeof Rich.definition>[]; added: readonly DocumentOperation<typeof Rich.definition>[] }[] = [];
    a.doc.on("transform", (event) => { events.push(event); });
    b.doc.state.body.insert(5, "X");
    send(b);
    moveTwoUp(a.doc);
    send(a);
    assert.equal(settled((doc) => doc.state.body.toString()), "TXwo\nOne\nThree");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]!.dropped, []);
    // The server typed the concurrent X again in the copy: a deletion and an insertion, no more.
    assert.deepEqual(events[0]!.added.map(({ type }) => type), ["text/delete", "text/insert"]);
  });

  describe("undoing a move moves the paragraphs back", () => {
    it("with the text typed in them since", () => {
      const { a, b, sync, settled } = writers(Rich, follow, setup);
      moveTwoUp(a.doc);
      sync();
      b.doc.state.body.insert(3, "X");
      sync();
      assert.equal(a.history.undo(), true);
      assert.deepEqual(settled(view), { text: "One\nTwoX\nThree", headings: [null, 2, null] });
      assert.equal(a.history.redo(), true);
      assert.deepEqual(settled(view), { text: "TwoX\nOne\nThree", headings: [2, null, null] });
    });

    it("keeps typing at the text start with its paragraph through redo and undo", () => {
      const { a, b, sync, settled } = writers(Rich, follow, setup);
      a.doc.state.body.moveBlocks(2, 1, 0);
      sync();
      assert.ok(a.history.undo());
      sync();
      b.doc.state.body.insert(0, "!");
      sync();
      assert.ok(a.history.redo());
      assert.deepEqual(settled(view), { text: "Three\n!One\nTwo", headings: [null, null, 2] });

      b.doc.state.body.insert(0, "?");
      sync();
      assert.ok(a.history.undo());
      assert.deepEqual(settled(view), { text: "!One\nTwo\n?Three", headings: [null, 2, null] });
      assert.ok(a.history.redo());
      assert.deepEqual(settled(view), { text: "?Three\n!One\nTwo", headings: [null, null, 2] });
    });

    for (const order of ["redo first", "typing first"] as const) {
      it(`keeps concurrent typing with the prefix the writer saw before redo, ${order}`, () => {
        const { a, b, sync, send, settled } = writers(Rich, follow, setup);
        moveTwoUp(a.doc);
        sync();
        assert.ok(a.history.undo());
        sync();
        b.doc.state.body.insert(0, "!");
        sync();
        assert.ok(a.history.redo());
        b.doc.state.body.insert(0, "+");
        send(order === "redo first" ? a : b);
        assert.deepEqual(settled(view), { text: "Two\n+!One\nThree", headings: [2, null, null] });
      });
    }

    it("keeps typing in an empty paragraph moved to the top", () => {
      const { a, b, sync, settled } = writers(Rich, follow, doc => { doc.state.body.insert(0, "One\n\nThree"); });
      moveTwoUp(a.doc);
      sync();
      b.doc.state.body.insert(0, "Two");
      sync();
      assert.ok(a.history.undo());
      assert.equal(settled(view).text, "One\nTwo\nThree");
      assert.ok(a.history.redo());
      assert.equal(settled(view).text, "Two\nOne\nThree");
    });

    it("leaves new paragraphs ahead of the move, carrying only typing after their last line break", () => {
      for (const [prefix, expected] of [
        ["\n", "\nOne\nTwo\nThree"],
        ["Intro\n!", "Intro\nOne\nTwo\n!Three"],
        ["Intro\n\n!", "Intro\n\nOne\nTwo\n!Three"],
      ] as const) {
        const { a, b, sync, settled } = writers(Rich, follow, setup);
        a.doc.state.body.moveBlocks(2, 1, 0);
        sync();
        b.doc.state.body.insert(0, prefix);
        sync();
        assert.ok(a.history.undo());
        assert.equal(settled(view).text, expected);
        assert.ok(a.history.redo());
        assert.equal(settled(view).text, `${prefix}Three\nOne\nTwo`);
      }
    });

    it("keeps a paragraph restored by the first redo separate from typing carried by the second", () => {
      const { a, b, sync, settled } = writers(Rich, follow, setup);
      moveTwoUp(a.doc);
      sync();
      const end = a.history.startGroup();
      a.doc.state.body.moveBlocks(2, 1, 0);
      a.doc.state.body.insert(2, "X");
      end();
      assert.deepEqual(settled(view), { text: "ThXree\nTwo\nOne", headings: [null, 2, null] });

      assert.ok(a.history.undo());
      sync();
      assert.ok(a.history.undo());
      assert.deepEqual(settled(view), { text: "One\nTwo\nThree", headings: [null, 2, null] });
      assert.ok(a.history.redo());
      assert.deepEqual(settled(view), { text: "Two\nOne\nThree", headings: [2, null, null] });

      // The first redo gave Two new IDs. Only the new typing in Three should follow it.
      b.doc.state.body.insert(13, "!");
      sync();
      assert.ok(a.history.redo());
      assert.deepEqual(settled(view), { text: "ThXree!\nTwo\nOne", headings: [null, 2, null] });
    });

    it("with what the same step typed in them, deleted in them, or moved again", () => {
      // With the default captureTimeout, changes right after the move join its step.
      for (const [name, act] of [
        ["typed at the end of a paragraph moved from the top", (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 3); doc.state.body.insert(13, "X"); }],
        ["typed in both of two paragraphs moved", (doc: Doc) => {
          doc.state.body.moveBlocks(0, 2, 3);
          doc.state.body.insert(7, "X");
          doc.state.body.insert(12, "Y");
        }],
        ["a new paragraph typed in it", (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 3); doc.state.body.insert(11, "\nAB"); }],
        ["deleted in a paragraph moved to the top", (doc: Doc) => { moveTwoUp(doc); doc.state.body.delete(1, 1); }],
        ["typed before the move", (doc: Doc) => { doc.state.body.insert(5, "Z"); moveTwoUp(doc); }],
        ["moved twice", (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 3); doc.state.body.moveBlocks(2, 1, 0); }],
        ["the paragraphs around it joined", (doc: Doc) => { doc.state.body.moveBlocks(1, 1, 3); doc.state.body.delete(3, 1); }],
      ] as const) {
        const { a, sync, settled } = writers(Rich, follow, setup, {});
        act(a.doc);
        sync();
        const moved = view(a.doc);
        assert.equal(a.history.undo(), true, name);
        assert.deepEqual(settled(view), { text: "One\nTwo\nThree", headings: [null, 2, null] }, name);
        assert.equal(a.history.canUndo, false, `${name}: one step`);
        assert.equal(a.history.redo(), true, name);
        assert.deepEqual(settled(view), moved, name);
      }
    });

    it("to or from the top, with text the same step deleted in another paragraph", () => {
      for (const [name, act] of [
        ["to the top", (doc: Doc) => { moveTwoUp(doc); doc.state.body.delete(5, 1); }],
        ["from the top", (doc: Doc) => { doc.state.body.moveBlocks(0, 1, 3); doc.state.body.delete(5, 1); }],
        ["to the top, deleted first", (doc: Doc) => { doc.state.body.delete(1, 1); doc.state.body.moveBlocks(1, 1, 0); }],
      ] as const) {
        for (const grouping of ["transaction", "group"] as const) {
          const { a, sync, settled } = writers(Rich, follow, setup);
          if (grouping === "transaction") a.doc.transact(() => { act(a.doc); });
          else {
            const end = a.history.startGroup();
            act(a.doc);
            end();
          }
          sync();
          const moved = view(a.doc);
          assert.equal(a.history.undo(), true, `${name}, ${grouping}`);
          assert.deepEqual(settled(view), { text: "One\nTwo\nThree", headings: [null, 2, null] }, `${name}, ${grouping}`);
          assert.equal(a.history.canUndo, false, `${name}, ${grouping}: one step`);
          assert.equal(a.history.redo(), true, `${name}, ${grouping}`);
          assert.deepEqual(settled(view), moved, `${name}, ${grouping}`);
        }
      }
    });

    it("with text typed after a character the same step deleted, where that character comes back", () => {
      const { a, b, send, sync, settled } = writers(Rich, follow, setup, {});
      moveTwoUp(a.doc);
      sync();
      b.doc.state.body.insert(2, "B");
      a.doc.state.body.delete(1, 1);
      send(a);
      send(b);
      sync();
      assert.equal(a.history.undo(), true);
      assert.deepEqual(settled(view), { text: "One\nTwBo\nThree", headings: [null, 2, null] });
    });

    it("after another writer moved paragraphs to or from the top around them", () => {
      // The line break before the moved paragraph changes hands: another move swaps it with the
      // text start, which takes it back in place of the text start.
      for (const [other, expected] of [
        [(doc: Doc) => { doc.state.body.moveBlocks(0, 1, 3); }, "Two\nThree\nOne"],
        [(doc: Doc) => { doc.state.body.moveBlocks(2, 1, 0); }, "Two\nOne\nThree"],
      ] as const) {
        const { a, b, sync, settled } = writers(Rich, follow, setup);
        a.doc.state.body.moveBlocks(2, 1, 1);
        sync();
        other(b.doc);
        sync();
        assert.equal(a.history.undo(), true);
        const local = a.doc.state.body.toString();
        assert.equal(settled((doc) => doc.state.body.toString()), local);
        assert.equal(local, expected);
      }
    });

    it("with the text the server typed again in its copy, undone before the writer saw it", () => {
      const { a, b, send, settled } = writers(Rich, follow, setup);
      moveTwoUp(a.doc);
      b.doc.state.body.insert(7, "X");
      send(b);
      send(a);
      assert.equal(a.history.undo(), true);
      assert.deepEqual(settled(view), { text: "One\nTwoX\nThree", headings: [null, 2, null] });
    });

    for (const order of ["undo first", "typing first"] as const) {
      it(`with text typed in them at the same time, ${order}`, () => {
        const { a, b, send, sync, settled } = writers(Rich, follow, setup);
        moveTwoUp(a.doc);
        sync();
        assert.equal(a.history.undo(), true);
        b.doc.state.body.insert(3, "X");
        if (order === "undo first") send(a); else send(b);
        assert.deepEqual(settled(view), { text: "One\nTwoX\nThree", headings: [null, 2, null] });
      });
    }

    for (const order of ["undo first", "typing first"] as const) {
      it(`moved to and from the top, with text typed at the same time, ${order}`, () => {
        for (const [move, at, expected] of [
          [[1, 1, 0], 0, "One\nXTwo\nThree"], [[1, 1, 0], 4, "XOne\nTwo\nThree"], [[0, 1, 2], 4, "XOne\nTwo\nThree"],
          [[0, 1, 2], 0, "One\nXTwo\nThree"],
        ] as const) {
          const { a, b, send, sync, settled } = writers(Rich, follow, setup);
          const [index, count, to] = move;
          a.doc.state.body.moveBlocks(index, count, to);
          sync();
          assert.equal(a.history.undo(), true);
          b.doc.state.body.insert(at, "X");
          if (order === "undo first") send(a); else send(b);
          assert.deepEqual(settled(view), { text: expected, headings: [null, 2, null] }, JSON.stringify([move, at]));
        }
      });
    }

    it("and leaves alone a move that lost to a concurrent one", () => {
      for (const seen of [false, true]) {
        const { a, b, send, deliver, settled } = writers(Rich, follow, setup);
        moveTwoUp(a.doc);
        b.doc.state.body.moveBlocks(1, 1, 3);
        send(a);
        send(b);
        if (seen) deliver(b);
        b.history.undo();
        assert.deepEqual(settled(view), { text: "Two\nOne\nThree", headings: [2, null, null] }, `seen: ${String(seen)}`);
      }
    });

    it("after the server took back a move whose undo is still pending", () => {
      // The undo put new text in place of the paragraph. The server took the move back, so the
      // paragraph is there again, and the writer moves it: the new text stands for the paragraph
      // only in steps recorded before it, not in that move.
      const { a, b, send, deliver, settled } = writers(Rich, follow, setup);
      b.doc.state.body.moveBlocks(2, 1, 0);
      send(b);
      moveTwoUp(a.doc);
      send(a);
      assert.equal(a.history.undo(), true);
      deliver(a);
      assert.equal(a.doc.state.body.toString(), "Three\nOne\nTwo\nTwo");
      a.doc.state.body.moveBlocks(2, 1, 1);
      assert.equal(a.history.undo(), true);
      assert.equal(a.doc.state.body.toString(), "Three\nOne\nTwo\nTwo");
      assert.deepEqual(settled(view), { text: "Three\nOne\nTwo", headings: [null, null, 2] });
    });

    it("and leaves nothing to redo when its paragraph was there again", () => {
      // The move lost on the server, and its writer moved the copy on and took that back: the
      // writer sees the paragraph twice until the undo takes the copy away. Redo cannot move the
      // paragraph again, so it does not type the copy back.
      const { a, b, send, deliver, settled } = writers(Rich, follow, setup);
      b.doc.state.body.moveBlocks(2, 1, 0);
      send(b);
      moveTwoUp(a.doc);
      send(a);
      a.doc.state.body.moveBlocks(0, 1, 3);
      assert.equal(a.history.undo(), true);
      deliver(a);
      assert.equal(a.doc.state.body.toString(), "Three\nTwo\nOne\nTwo");
      assert.equal(a.history.undo(), true);
      assert.equal(a.history.redo(), false);
      assert.deepEqual(settled(view), { text: "Three\nOne\nTwo", headings: [null, null, 2] });
    });

    it("and leaves the text typed in its copy since where the undo put it", () => {
      const { a, b, send, deliver, settled } = writers(Rich, follow, setup);
      b.doc.state.body.moveBlocks(2, 1, 0);
      send(b);
      moveTwoUp(a.doc);
      send(a);
      a.doc.state.body.moveBlocks(0, 1, 3);
      assert.equal(a.history.undo(), true);
      deliver(a);
      a.history.ignore(() => { a.doc.state.body.insert(9, "Y"); });
      assert.equal(a.doc.state.body.toString(), "Three\nTwoY\nOne\nTwo");
      assert.equal(a.history.undo(), true);
      assert.equal(a.doc.state.body.toString(), "Three\nOne\nTwoY");
      assert.equal(a.history.redo(), false);
      assert.equal(a.doc.state.body.toString(), "Three\nOne\nTwoY");
      // Typed in a copy the server never had, the text stays at its old place there
      // (docs/concurrency.md), but appears once, and every writer converges.
      const body = settled((doc) => doc.state.body.toString());
      assert.deepEqual([body.replace("Y", ""), body.split("Y").length - 1], ["Three\nOne\nTwo", 1]);
    });

    it("chained with the other policies", () => {
      const chained: ServerResolver<typeof Draft.definition> = (context) => resolveConcurrent({ ...context, batch: {
        ...context.batch, operations: context.concurrent?.followMoves("body", context.batch.operations) ?? context.batch.operations,
      } });
      for (const order of ["undo first", "typing first"] as const) {
        const { a, b, send, sync, settled } = writers(Draft, chained, (doc) => { doc.state.body.insert(0, "One\nTwo\nThree"); });
        a.doc.state.body.moveBlocks(1, 1, 0);
        sync();
        assert.equal(a.history.undo(), true);
        b.doc.state.body.insert(3, "X");
        if (order === "undo first") send(a); else send(b);
        assert.deepEqual(settled((doc) => [doc.state.body.toString(), doc.state.proposals.size]), ["One\nTwoX\nThree", 0], order);
      }
    });
  });
});

it("follows a move whose transaction edits other collections too", () => {
  const Board = defineDocument({ body: text(), order: list<string>(), edits: counter() });
  const setupBoard = (doc: ClientDocument<typeof Board.definition>) => {
    doc.state.body.insert(0, "One\nTwo");
    doc.state.order.push("a");
  };
  const result = concurrent(Board, {
    setup: setupBoard,
    view: (doc) => [doc.state.body.toString(), doc.state.order.toArray(), doc.state.edits.value],
    resolve: ({ batch, concurrent: changes }) => changes?.followMoves("body", batch.operations) ?? batch.operations,
    a: (doc) => { doc.transact(() => { doc.state.order.delete(0); doc.state.body.moveBlocks(1, 1, 0); doc.state.edits.add(1); }); },
    b: (doc) => { doc.state.body.insert(7, "X"); },
  });
  assert.deepEqual(both(result), twice(["TwoX\nOne", [], 1]));
});

describe("a move reads for everybody as its writer saw it", () => {
  const Page = defineDocument({ body: text({ marks: { bold: { expand: "after" } }, blocks: { heading: {} }, embeds: { image: {} } }), edits: counter() });
  type Page = ClientDocument<typeof Page.definition>;
  type Body = Page["state"]["body"];
  /** Runs one transaction on `start`, where "@" is an image, while another writer does what `other` says, and compares the results. */
  function check(start: string, heading: number | undefined, edit: (body: Body) => void, other: "nothing" | "elsewhere" | "at the end") {
    let saw = "";
    // The other writer's typing at the end is left out: the rest is as the writer saw it.
    const shown = (doc: Page) => JSON.stringify([
      doc.state.body.toDelta().flatMap(({ insert, attributes }) => (typeof insert === "string" ? Array.from(insert) : [insert])
        .filter((value) => value !== "Y").map((value) => [value, attributes])),
      doc.state.body.blocks().map(({ attributes }) => attributes),
    ]);
    const result = concurrent(Page, {
      setup: (doc) => {
        doc.state.body.insert(0, start.replace("@", ""));
        if (start.includes("@")) doc.state.body.insertEmbed(start.indexOf("@"), "image", 1);
        if (heading !== undefined) doc.state.body.formatBlocks(heading, 0, "heading", 1);
      },
      resolve: ({ batch, concurrent: changes }) => changes!.followMoves("body", batch.operations),
      view: shown,
      a: (doc) => {
        doc.transact(() => { edit(doc.state.body); });
        saw = shown(doc);
      },
      b: (doc) => {
        if (other === "elsewhere") doc.state.edits.add(1);
        if (other === "at the end") doc.state.body.insert(doc.state.body.length, "Y");
      },
    });
    assert.deepEqual(both(result), twice(saw), `${JSON.stringify(start)}, while another writer edits ${other}: ${edit.toString()}`);
  }

  it("with what the same transaction typed in the paragraph", () => {
    for (const other of ["nothing", "elsewhere", "at the end"] as const) {
      for (const [from, to] of [[0, 2], [1, 0], [1, 3], [2, 1]] as const) {
        const at = from * 4;
        check("Aaa\nBbb\nCcc", undefined, (body) => { body.insert(at + 1, "X"); body.moveBlocks(from, 1, to); }, other);
        check("Aaa\nBbb\nCcc", undefined, (body) => { body.insertEmbed(at + 1, "image", 1); body.moveBlocks(from, 1, to); }, other);
        check("Aaa\nBbb\nCcc", undefined, (body) => { body.insert(at, "X"); body.format(at, 2, "bold", true); body.moveBlocks(from, 1, to); }, other);
      }
    }
  });

  it("among empty paragraphs", () => {
    for (const start of ["A\n\nB", "\nA\nB", "A\nB\n", "A\n\n", "\nA\n\nB"]) {
      const count = start.split("\n").length;
      for (let from = 0; from < count; from++) {
        const heading = start.split("\n").slice(0, from).join("\n").length + Math.min(from, 1);
        for (let blocks = 1; from + blocks <= count; blocks++) for (let to = 0; to <= count; to++) {
          if (to >= from && to <= from + blocks) continue;
          for (const other of ["nothing", "at the end"] as const) check(start, heading, (body) => { body.moveBlocks(from, blocks, to); }, other);
        }
      }
    }
  });

  it("with an image at its start, moved from the top to after an empty paragraph", () => {
    for (const other of ["nothing", "at the end"] as const) {
      check("@\n\nB", undefined, (body) => { body.moveBlocks(0, 1, 2); }, other);
    }
  });

  it("with line breaks the same transaction typed or deleted, when nobody else changed the Text", () => {
    for (const other of ["nothing", "elsewhere"] as const) {
      check("Aaa\nBbb\nCcc", undefined, (body) => { body.insert(4, "\n"); body.moveBlocks(0, 1, 2); }, other);
      check("Aaa\nBbb\nCcc", undefined, (body) => { body.insert(6, "P\nQ"); body.moveBlocks(2, 1, 0); }, other);
      check("Aaa\nBbb\nCcc", undefined, (body) => { body.insert(2, "\n"); body.moveBlocks(2, 1, 1); }, other);
      check("Aaa\nBbb\nCcc", undefined, (body) => { body.moveBlocks(1, 1, 0); body.delete(3, 1); }, other);
    }
  });
});
