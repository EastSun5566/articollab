import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { chromium, type Locator } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

const initial = "The meeting is on Friday.";

async function fixture(t: TestContext) {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(host.url);
  async function ready() {
    for (const label of ["A", "B"]) await page.getByRole("heading", { name: `Writer ${label} Live`, exact: true }).waitFor();
  }
  await ready();
  const a = page.locator('[aria-label="Writer A text"]');
  const b = page.locator('[aria-label="Writer B text"]');
  const panel = page.locator(".proposal");
  const replacement = panel.getByRole("textbox", { name: "Replacement text" });
  async function propose() {
    await a.click();
    await page.keyboard.insertText(initial);
    await b.getByText(initial, { exact: true }).waitFor();
    await select(a, 18, 24);
    await replacement.fill("Monday");
    await panel.getByRole("button", { name: "Propose replacement" }).click();
    await panel.getByRole("button", { name: "Approve", exact: true }).waitFor();
    assert.equal(server.snapshot().data.body.value, initial);
  }
  return { server, page, a, b, panel, replacement, ready, propose };
}

/** Selects the fixture's plain text across any remote caret decorations. */
async function select(editor: Locator, from: number, to = from) {
  await editor.evaluate((node, range) => {
    const paragraph = node.querySelector("p");
    if (paragraph === null || !(node instanceof HTMLElement)) throw new Error("Expected plain editor text");
    node.focus();
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let child = walker.nextNode(); child !== null; child = walker.nextNode()) {
      if (child instanceof Text && child.parentElement?.closest('[aria-hidden="true"]') === null) nodes.push(child);
    }
    function position(index: number) {
      for (const text of nodes) {
        if (index <= text.length) return { text, offset: index };
        index -= text.length;
      }
      throw new Error("Selection exceeds editor text");
    }
    const start = position(range.from), end = position(range.to);
    window.getSelection()?.setBaseAndExtent(start.text, start.offset, end.text, end.offset);
  }, { from, to });
}

it("keeps a pending proposal after reload and approves it after another writer inserts before it", { timeout: 30_000 }, async (t) => {
  const { server, page, a, b, panel, ready, propose } = await fixture(t);
  await propose();
  await page.reload();
  await ready();
  await panel.getByText("Friday", { exact: true }).waitFor();
  await panel.getByText("Monday", { exact: true }).waitFor();
  await panel.getByText("Waiting for writer B to approve.", { exact: true }).waitFor();
  await select(b, 0);
  await page.keyboard.insertText("📅 ");
  await a.getByText("📅 " + initial, { exact: true }).waitFor();
  const watermark = server.snapshot().serverSeq;

  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await panel.getByText("Replacement applied.", { exact: true }).waitFor();
  for (const editor of [a, b]) await editor.getByText("📅 The meeting is on Monday.", { exact: true }).waitFor();
  assert.equal(server.snapshot().serverSeq, watermark + 1);
});

it("shows a conflict and requires a fresh approval after the reviewer revises the target", { timeout: 30_000 }, async (t) => {
  const { server, page, a, b, panel, replacement, propose } = await fixture(t);
  await propose();
  await select(b, 20, 21);
  await page.keyboard.insertText("y");
  await a.getByText("The meeting is on Fryday.", { exact: true }).waitFor();
  const changed = server.snapshot();

  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await panel.getByText("The selected text changed.", { exact: true }).waitFor();
  await panel.getByText("Friday", { exact: true }).waitFor();
  await panel.getByText("Fryday", { exact: true }).waitFor();
  assert.equal(await replacement.inputValue(), "Monday");
  assert.deepEqual(server.snapshot(), changed);

  await select(b, 18, 24);
  await replacement.fill("Sunday");
  await panel.getByRole("button", { name: "Revise", exact: true }).click();
  await panel.getByText("Waiting for writer B to approve.", { exact: true }).waitFor();
  assert.deepEqual(server.snapshot(), changed);
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await panel.getByText("Replacement applied.", { exact: true }).waitFor();
  for (const editor of [a, b]) await editor.getByText("The meeting is on Sunday.", { exact: true }).waitFor();
  assert.equal(server.snapshot().serverSeq, changed.serverSeq + 1);
});
