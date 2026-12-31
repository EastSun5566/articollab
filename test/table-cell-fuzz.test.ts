import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Node } from "prosemirror-model";

import { imageMapping } from "./prosemirror-helpers.ts";
import { makeTable, network, tables, tableSchema as schema, type Writer } from "./prosemirror-tables-helpers.ts";
import { fuzzSeeds, seededRandom } from "./random.ts";

const tableOf = (writer: Writer) => writer.state.doc.lastChild!;
const open = (writer: Writer) => tables.open(writer.doc.state, String(tableOf(writer).attrs.tableId));

describe("setText and editor changes in the same cell", () => {
  for (const seed of fuzzSeeds(20)) it(`keeps independent edits and rich content across a join seed=${seed}`, (t) => {
    const pick = seededRandom(seed);
    t.mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => bytes.map(() => pick(256)));
    const net = network(schema, imageMapping);
    t.after(net.destroy);
    const a = net.writer(), b = net.writer(), c = net.writer();
    a.type("top");
    a.view.dispatch(a.state.tr.insert(a.state.doc.content.size, makeTable([["", ""]])));
    net.sync();

    // Start two paragraphs independently, with another cell's edit arriving between them.
    const word = () => Array.from({ length: 1 + pick(5) }, () => ["中", "😀", "x"][pick(3)]!).join("");
    const left = "L" + word(), right = "R" + word();
    const suffix = schema.text(word(), [schema.mark(pick(2) ? "strong" : "em")]);
    const image = schema.node("image", { src: String(seed) + ".png", alt: word() });
    const tail = pick(2) ? [suffix, image] : [image, suffix];
    const tailText = tail.map((node) => node.text ?? "\uFFFC").join("");
    a.at(0, 0).type("A");
    b.at(0, 0).type("B");
    b.view.dispatch(b.state.tr.insert(b.state.selection.from, tail));
    c.at(0, 1).type("C");
    b.send();
    c.send();
    net.sync();

    // Build the expected nodes from the inputs. Two converged readers could both
    // show a duplicate paragraph or a plain replacement character instead of an image.
    const paragraph = (...nodes: Node[]) => schema.node("paragraph", null, nodes);
    const json = (node: Node): unknown => node.toJSON();
    const check = (expected: Node[], fresh = false) => {
      net.sync();
      for (const writer of fresh ? [a, b, c, net.writer()] : [a, b, c]) {
        assert.deepEqual(writer.errors, []);
        const row = tableOf(writer).firstChild!;
        assert.deepEqual(row.firstChild!.children.map(json), expected.map(json));
        assert.equal(row.lastChild!.textContent, "C");
      }
    };
    check([paragraph(schema.text("A")), paragraph(schema.text("B"), ...tail)]);
    const first = open(a), second = open(b), row = first.rows[0]!, column = first.columns[0]!;
    first.setText(row, column, left + "\nB" + tailText);
    second.setText(row, column, "A\n" + right + tailText);
    if (pick(2)) b.send();
    const separate = [paragraph(schema.text(left)), paragraph(schema.text(right), ...tail)];
    check(separate);

    const joiner = pick(2) ? a : b;
    const joined = left + ["", " ", "😀"][pick(3)]! + right;
    const together = [paragraph(schema.text(joined), ...tail)];
    open(joiner).setText(row, column, joined + tailText);
    check(together);
    assert.equal(joiner.history.undo(), true);
    check(separate);
    assert.equal(joiner.history.redo(), true);
    check(together, true);
  });
});
