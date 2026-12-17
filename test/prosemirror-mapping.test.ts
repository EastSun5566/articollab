import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";

import { createClient, defineDocument, text, type JsonValue } from "@articollab/core";
import { basicMapping, TextShape, textLines, type Line, type TextMapping } from "../packages/prosemirror/dist/mapping.js";

export const editorSchema = new Schema({ nodes: addListNodes(basic.spec.nodes, "paragraph block*", "block"), marks: basic.spec.marks });
const shape = new TextShape(editorSchema, basicMapping);
const Note = defineDocument({
  body: text({
    marks: { bold: { expand: "after" }, italic: { expand: "after" }, code: { expand: "after" }, link: { expand: "none" } },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} },
  }),
});

const Embedded = defineDocument({
  body: text({ marks: { bold: { expand: "after" } }, blocks: { code: {}, quote: {}, list: {}, heading: {} }, embeds: { image: {}, mention: {}, rule: {} } }),
});

const line = (content: string, attributes: Line["attributes"] = {}, marks: Line["runs"][number]["marks"] = {}): Line =>
  ({ runs: content === "" ? [] : [{ text: content, marks }], attributes });
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("Text lines and ProseMirror documents", () => {
  it("builds every structure in one standard shape and reads it back", () => {
    const cases: Line[][] = [
      [line("")],
      [line("Title", { heading: 1 }), line("plain"), { runs: [{ text: "bold", marks: { bold: true } },
        { text: " and ", marks: {} }, { text: "link", marks: { link: "https://example.com" } }], attributes: {} }],
      [line("a", { list: "bullet" }), line("a1", { indent: 1, list: "bullet" }), line("a2", { indent: 2, list: "ordered" }),
        line("b", { list: "bullet" }), line("c", { list: "ordered" })],
      [line("quoted", { quote: true }), line("item", { list: "bullet", quote: true }), line("x = 1", { code: true, quote: true })],
      [line("let a = 1;", { code: true }), line("", { code: true }), line("😀", { code: true }), line("after")],
      [line("one", { code: true }), line("two", { quote: true }), line("three", { code: true })],
      [line("Deep", { heading: 6 })],
    ];
    for (const lines of cases) {
      const doc = shape.doc(lines);
      doc.check();
      assert.deepEqual(plain(shape.lines(doc)), plain(lines), JSON.stringify(lines));
    }
  });

  it("normalizes what the standard shape cannot hold", () => {
    const doc = shape.doc([
      line("item", { heading: 2, list: "bullet" }), // No headings in lists
      line("deep", { indent: 5, list: "bullet" }), // At most one deeper than the line before
      { runs: [{ text: "code", marks: { bold: true } }], attributes: { code: true, list: "bullet" } }, // Code wins, without marks
    ]);
    assert.deepEqual(plain(shape.lines(doc)), [
      { runs: [{ text: "item", marks: {} }], attributes: { list: "bullet" } },
      { runs: [{ text: "deep", marks: {} }], attributes: { indent: 1, list: "bullet" } },
      { runs: [{ text: "code", marks: {} }], attributes: { code: true } },
    ]);
  });

  it("reads lines from all or part of a Text, and maps its indices to positions and back", () => {
    const doc = createClient(Note, { clientId: "a", onBatch() {} });
    const body = doc.state.body;
    body.insert(0, "Title\n😀 item\nx\ny");
    body.formatBlocks(0, 0, "heading", 1);
    body.formatBlocks(6, 0, "list", "bullet");
    body.formatBlocks(14, 2, "code", true);
    body.format(8, 4, "bold", true);
    const lines = textLines(body);
    assert.deepEqual(plain(lines), [
      { runs: [{ text: "Title", marks: {} }], attributes: { heading: 1 } },
      { runs: [{ text: "😀 ", marks: {} }, { text: "item", marks: { bold: true } }], attributes: { list: "bullet" } },
      { runs: [{ text: "x", marks: {} }], attributes: { code: true } },
      { runs: [{ text: "y", marks: {} }], attributes: { code: true } },
    ]);
    assert.deepEqual(plain(textLines(body, 6, 8)), plain(lines.slice(1, 3)), "the middle two lines");
    // Lines are joined by line breaks, so a range ending after one also holds the empty start of the next line.
    assert.deepEqual(plain(textLines(body, 6, 9)), plain([...lines.slice(1, 3), { runs: [], attributes: { code: true } }]));
    assert.deepEqual(plain(textLines(body, 16, 0)), [{ runs: [], attributes: { code: true } }], "the empty end");
    const editor = shape.doc(lines);
    // <h1>Title</h1><ul><li><p>😀 item</p></li></ul><pre>x\ny</pre>
    const elements = [0, 5, 6, 7, 12, 13, 14, 15, 16];
    assert.deepEqual(elements.map((element) => shape.positionAt(editor, element)), [1, 6, 10, 12, 17, 21, 22, 23, 24]);
    for (const element of elements) assert.equal(shape.elementAt(editor, shape.positionAt(editor, element)), element);
    assert.equal(shape.elementAt(editor, 8), 5, "a position between blocks goes to the end of the line before");
    assert.equal(shape.elementAt(editor, 0), 0);
  });

  it("caches each node's lines, so an unchanged node is not read again", () => {
    const doc = shape.doc([line("a"), line("b", { heading: 2 })]);
    const first = doc.child(0);
    assert.equal(shape.nodeInfo(first), shape.nodeInfo(first));
    const changed = doc.replace(1, 2, doc.slice(1, 2));
    assert.equal(shape.nodeInfo(changed.child(1)), shape.nodeInfo(doc.child(1)), "the second paragraph is shared");
  });
});

describe("Line breaks and code block languages", () => {
  it("reads a hard break as a new line like the one it breaks", () => {
    const { nodes, marks } = editorSchema;
    const doc = editorSchema.node("doc", null, [
      nodes.heading!.create({ level: 2 }, [editorSchema.text("one", [marks.strong!.create()]), nodes.hard_break!.create(), editorSchema.text("two")]),
      nodes.paragraph!.create(null, [nodes.hard_break!.create()]),
    ]);
    assert.deepEqual(plain(shape.lines(doc)), [
      { runs: [{ text: "one", marks: { bold: true } }], attributes: { heading: 2 } },
      { runs: [{ text: "two", marks: {} }], attributes: { heading: 2 } },
      { runs: [], attributes: {} }, { runs: [], attributes: {} },
    ]);
    // Positions skip the break: "two" starts after it.
    assert.equal(shape.positionAt(doc, 4), doc.resolve(1).pos + 4);
    assert.equal(shape.elementAt(doc, 5), 4);
    assert.equal(shape.elementAt(doc, 4), 3, "before the break is the end of the line before");
    // The standard shape has no breaks.
    assert.equal(shape.doc(shape.lines(doc)).childCount, 4);
  });

  it("stores a code block's language as the value of code, and keeps languages a mapping cannot show", () => {
    const schema = new Schema({
      nodes: basic.spec.nodes.update("code_block", { ...basic.spec.nodes.get("code_block")!, attrs: { lang: { default: null } } }),
      marks: basic.spec.marks,
    });
    const { lists: _lists, ...withoutLists } = basicMapping;
    const own = new TextShape(schema, { ...withoutLists, codeBlock: { node: "code_block", language: "lang" } });
    const lines = [line("let a;", { code: "js" }), line("b", { code: "js" }), line("x = 1", { code: "py" }), line("plain", { code: true })];
    const doc = own.doc(lines);
    const blocks: unknown[] = [];
    doc.forEach((node) => { blocks.push([node.attrs.lang, node.textContent]); });
    assert.deepEqual(blocks,
      [["js", "let a;\nb"], ["py", "x = 1"], [null, "plain"]]);
    assert.deepEqual(plain(own.lines(doc)), plain(lines));
    // Without a language attribute, every code value is one code block, and none needs rewriting.
    assert.equal(shape.doc(lines).childCount, 1);
    assert.equal(shape.sameAttribute("code", true, "js"), true);
    assert.equal(own.sameAttribute("code", true, "js"), false);
    assert.equal(shape.sameAttribute("code", undefined, "js"), false);
  });
});

describe("Custom mappings", () => {
  it("maps other node and mark names, and leaves out what the mapping lacks", () => {
    const custom = new Schema({
      topNode: "root",
      nodes: {
        root: { content: "block+" },
        para: { content: "inline*", group: "block" },
        title: { content: "inline*", group: "block", attrs: { level: { default: 1 } } },
        aside: { content: "para+", group: "block" },
        text: { group: "inline" },
      },
      marks: { heavy: {}, ref: { attrs: { to: {} } } },
    });
    const mapping: TextMapping = {
      doc: "root", paragraph: "para",
      marks: { bold: { mark: "heavy" }, link: { mark: "ref", value: (mark) => String(mark.attrs.to), attrs: (value) => ({ to: value }) } },
      heading: { node: "title", levels: [1, 2] },
      blockquote: { node: "aside" },
    };
    const own = new TextShape(custom, mapping);
    const lines = [line("Head", { heading: 2 }), line("note", { quote: true }, { bold: true }),
      { runs: [{ text: "see", marks: { link: "#top" } }], attributes: {} }];
    const doc = own.doc(lines);
    doc.check();
    assert.equal(doc.child(1).type.name, "aside");
    assert.deepEqual(plain(own.lines(doc)), plain(lines));
    // Without lists or code blocks in the mapping, those attributes make plain paragraphs.
    assert.deepEqual(plain(own.lines(own.doc([line("x", { list: "bullet", code: true })]))), [line("x")]);
    // A level outside `levels` comes back at the nearest one.
    assert.deepEqual(plain(own.lines(custom.node("root", null, [custom.node("title", { level: 5 }, [custom.text("t")])]))),
      [line("t", { heading: 2 })]);
    assert.deepEqual(own.keys(), { marks: ["bold", "link"], blocks: ["heading", "quote"] });
    // Lists nested deeper than maxIndent are flattened to it.
    const shallow = new TextShape(editorSchema, { ...basicMapping, lists: { ...basicMapping.lists!, maxIndent: 1 } });
    const deep = shape.doc([line("a", { list: "bullet" }), line("b", { indent: 1, list: "bullet" }), line("c", { indent: 2, list: "bullet" })]);
    assert.deepEqual(shallow.lines(deep).map((each) => plain(each.attributes)),
      [{ list: "bullet" }, { indent: 1, list: "bullet" }, { indent: 1, list: "bullet" }]);
  });

  it("reads only a run's own marks, whatever the mark keys are called", () => {
    // A computed "__proto__" key is an ordinary field.
    const marks: TextMapping["marks"] = { constructor: { mark: "strong" }, ["__proto__"]: { mark: "em" } };
    const named = new TextShape(editorSchema, { ...basicMapping, marks });
    const lines = [line("abc"), line("def", {}, { constructor: true }), line("ghi", {}, { ["__proto__"]: true })];
    const doc = named.doc(lines);
    doc.check();
    assert.deepEqual([0, 1, 2].map((index) => doc.child(index).firstChild!.marks.map((mark) => mark.type.name)), [[], ["strong"], ["em"]]);
    assert.deepEqual(plain(named.lines(doc)), plain(lines));
    assert.equal(Object.hasOwn(named.lines(doc)[2]!.runs[0]!.marks, "__proto__"), true);
  });

  it("refuses a mapping the schema cannot hold", () => {
    assert.throws(() => new TextShape(editorSchema, { ...basicMapping, paragraph: "para" }), /no para node/);
    assert.throws(() => new TextShape(editorSchema, { ...basicMapping, marks: { bold: { mark: "heavy" } } }), /no heavy mark for bold/);
    assert.throws(() => new TextShape(basic, basicMapping), /no list_item node/);
  });
});

describe("Embeds", () => {
  const images = new TextShape(editorSchema, { ...basicMapping, embeds: { image: { node: "image" } } });
  const cat = { alt: "a cat", src: "https://example.com/cat.png" };
  const embed = (key: string, value: JsonValue, marks: Line["attributes"] = {}) => ({ embed: { key, value }, marks });

  it("shows an embed as its inline node, with its marks, and reads it back with positions", () => {
    const lines: Line[] = [{ runs: [{ text: "a", marks: {} }, embed("image", cat, { link: "https://example.com" }), embed("image", { src: "x.png" }),
      { text: "😀b", marks: {} }], attributes: { heading: 1 } }, line("next")];
    const doc = images.doc(lines);
    doc.check();
    const paragraph = doc.child(0);
    assert.equal(paragraph.child(1).type.name, "image");
    assert.equal(paragraph.child(1).attrs.alt, "a cat");
    assert.equal(paragraph.child(1).marks[0]?.type.name, "link");
    assert.equal(paragraph.child(2).attrs.alt, null, "a missing attribute takes its default");
    assert.deepEqual(plain(images.lines(doc)), plain(lines), "null attributes are left out of the value");
    // <h1>a<img><img>😀b</h1><p>next</p>: an embed takes one element and one position.
    const elements = [0, 1, 2, 3, 4, 5, 6, 10];
    assert.deepEqual(elements.map((element) => images.positionAt(doc, element)), [1, 2, 3, 4, 6, 7, 9, 13]);
    for (const element of elements) assert.equal(images.elementAt(doc, images.positionAt(doc, element)), element);
  });

  it("reads embeds from a Text, and shows those the mapping cannot as U+FFFC", () => {
    const doc = createClient(Embedded, { clientId: "a", onBatch() {} });
    const body = doc.state.body;
    body.insert(0, "ab\ncode");
    body.insertEmbed(1, "image", cat);
    body.insertEmbed(2, "mention", { user: "kim" });
    body.insertEmbed(6, "image", cat);
    body.formatBlocks(5, 0, "code", true);
    const lines = textLines(body);
    assert.deepEqual(plain(lines), [
      { runs: [{ text: "a", marks: {} }, embed("image", cat), embed("mention", { user: "kim" }), { text: "b", marks: {} }], attributes: {} },
      { runs: [{ text: "c", marks: {} }, embed("image", cat), { text: "ode", marks: {} }], attributes: { code: true } },
    ]);
    assert.deepEqual(plain(textLines(body, 2, 3)), [
      { runs: [embed("mention", { user: "kim" }), { text: "b", marks: {} }], attributes: {} }, { runs: [], attributes: { code: true } },
    ]);
    // A mention, which this mapping lacks, and an image in a code block show as the text U+FFFC.
    const editor = images.doc(lines);
    assert.equal(editor.child(0).textContent, "a￼b");
    assert.equal(editor.child(0).childCount, 3);
    assert.equal(editor.child(1).textContent, "c￼ode");
    assert.deepEqual(plain(images.lines(editor)), [
      { runs: [{ text: "a", marks: {} }, embed("image", cat), { text: "￼b", marks: {} }], attributes: {} },
      { runs: [{ text: "c￼ode", marks: {} }], attributes: { code: true } },
    ]);
    // Lengths and positions still match the Text's.
    assert.equal(images.layout(editor).length, body.length);
  });

  it("converts values with the mapping's functions, and refuses a node that is not a leaf", () => {
    const own = new TextShape(editorSchema, { ...basicMapping, embeds: { image: { node: "image",
      value: (node) => String(node.attrs.src), attrs: (value) => ({ src: value, alt: "picture" }) } } });
    const doc = own.doc([{ runs: [embed("image", "https://example.com/a.png")], attributes: {} }]);
    assert.equal(doc.child(0).child(0).attrs.alt, "picture");
    assert.deepEqual(plain(own.lines(doc)), [{ runs: [embed("image", "https://example.com/a.png")], attributes: {} }]);
    // A value the node cannot take, here an image without its required src, shows as U+FFFC.
    const fallback = images.doc([{ runs: [{ text: "a", marks: {} }, embed("image", { alt: "no src" }), embed("image", "just a string")], attributes: {} }]);
    fallback.check();
    assert.equal(fallback.textContent, "a\uFFFC\uFFFC");
    assert.throws(() => new TextShape(editorSchema, { ...basicMapping, embeds: { quote: { node: "blockquote" } } }),
      /The blockquote node for the quote embed must be a leaf node/);
    const narrow = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*", group: "block" },
      rule: { group: "block" }, text: {} } });
    assert.throws(() => new TextShape(narrow, { paragraph: "paragraph", marks: {}, embeds: { rule: { node: "rule" } } }),
      /The rule node for the rule embed is a block that cannot go in the doc node/);
    assert.throws(() => new TextShape(editorSchema, { ...basicMapping, embeds: { image: { node: "picture" } } }), /no picture node/);
    assert.throws(() => new TextShape(editorSchema, { ...basicMapping, embeds: { br: { node: "hard_break" } } }),
      /The hard_break node is both a line break and the br embed/);
  });
});

describe("Block embeds", () => {
  const rules = new TextShape(editorSchema, { ...basicMapping, embeds: { image: { node: "image" }, rule: { node: "horizontal_rule" } } });
  const rule = (attributes: Line["attributes"] = {}): Line => ({ runs: [{ embed: { key: "rule", value: {} }, marks: {} }], attributes });

  it("shows a line holding just a block embed as its node, and reads it back with positions", () => {
    const lines = [line("above"), rule(), line("below")];
    const doc = rules.doc(lines);
    doc.check();
    assert.deepEqual(doc.content.content.map((node) => node.type.name), ["paragraph", "horizontal_rule", "paragraph"]);
    assert.deepEqual(plain(rules.lines(doc)), plain(lines));
    // <p>above</p><hr><p>below</p>: the rule is one element, from just before the node to just after it.
    assert.equal(rules.layout(doc).length, 13);
    assert.deepEqual([5, 6, 7, 8].map((element) => rules.positionAt(doc, element)), [6, 7, 8, 9]);
    assert.equal(rules.elementAt(doc, 7), 6, "before the rule");
    assert.equal(rules.elementAt(doc, 8), 7, "after the rule, as a NodeSelection's end");
    // A rule at the start and at the end of the document.
    const edges = [rule(), line("middle"), rule()];
    assert.deepEqual(plain(rules.lines(rules.doc(edges))), plain(edges));
  });

  it("puts a block embed in a quote, out of a list, and shows one with more in its line as U+FFFC", () => {
    const quoted = rules.doc([line("q", { quote: true }), rule({ quote: true }), line("r", { quote: true })]);
    quoted.check();
    assert.equal(quoted.childCount, 1);
    assert.deepEqual(quoted.child(0).content.content.map((node) => node.type.name), ["paragraph", "horizontal_rule", "paragraph"]);
    assert.deepEqual(plain(rules.lines(quoted)), plain([line("q", { quote: true }), rule({ quote: true }), line("r", { quote: true })]));
    // In a list it ends the list, and comes back without the list's attributes.
    const listed = rules.doc([line("a", { list: "bullet" }), rule({ list: "bullet", heading: 1 }), line("b", { list: "bullet" })]);
    listed.check();
    assert.deepEqual(listed.content.content.map((node) => node.type.name), ["bullet_list", "horizontal_rule", "bullet_list"]);
    assert.deepEqual(plain(rules.lines(listed)[1]), plain(rule()));
    // With text beside it, or on a code line, the line is a paragraph and the rule is U+FFFC.
    const mixed: Line = { runs: [{ text: "x", marks: {} }, { embed: { key: "rule", value: {} }, marks: {} }], attributes: {} };
    const shown = rules.doc([mixed, rule({ code: true })]);
    shown.check();
    assert.equal(shown.child(0).type.name, "paragraph");
    assert.equal(shown.child(0).textContent, "x\uFFFC");
    assert.equal(shown.child(1).type.name, "code_block");
    assert.equal(shown.child(1).textContent, "\uFFFC");
    // A rule inside a list item, as ProseMirror allows, reads as a line of its own.
    const nested = editorSchema.node("doc", null, [editorSchema.node("bullet_list", null, [editorSchema.node("list_item", null, [
      editorSchema.node("paragraph", null, [editorSchema.text("a")]), editorSchema.node("horizontal_rule")])])]);
    assert.deepEqual(plain(rules.lines(nested)), plain([line("a", { list: "bullet" }), rule()]));
  });

  it("reads block embeds from a Text", () => {
    const doc = createClient(Embedded, { clientId: "a", onBatch() {} });
    const body = doc.state.body;
    body.insert(0, "above\n\nbelow");
    body.insertEmbed(6, "rule", {});
    const editor = rules.doc(textLines(body));
    assert.deepEqual(editor.content.content.map((node) => node.type.name), ["paragraph", "horizontal_rule", "paragraph"]);
    assert.equal(rules.layout(editor).length, body.length);
    // An editor without the rule in its mapping shows it as U+FFFC.
    assert.equal(shape.doc(textLines(body)).child(1).textContent, "\uFFFC");
  });
});
