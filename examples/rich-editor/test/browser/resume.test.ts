import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

/** Puts the caret at the start or the end of an editor's text, as a click there would. */
async function caret(editor: import("playwright").Locator, at: "start" | "end") {
  await editor.evaluate((node, where) => {
    if (node instanceof HTMLElement) node.focus();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
      if (text instanceof Text && text.parentElement?.closest('[aria-hidden="true"]') === null) texts.push(text);
    }
    const target = where === "start" ? texts[0]! : texts.at(-1)!;
    window.getSelection()?.collapse(target, where === "start" ? 0 : target.length);
  }, at);
  await new Promise((resolve) => setTimeout(resolve, 50));
}

it("comes back past the server's history with its offline edits, and converges", { timeout: 30_000 }, async (t) => {
  // A short history, so B's typing moves it past A while A is offline.
  const server = createServer(Note, { resolve: keepSafeLinks, maxHistory: 5 });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => { errors.push(error.message); });
  await page.goto(host.url);
  for (const label of ["A", "B"]) await page.getByRole("heading", { name: `Writer ${label} Live`, exact: true }).waitFor();
  const writerA = page.locator("section").filter({ has: page.getByRole("heading", { name: /^Writer A/ }) });
  const a = page.locator('[aria-label="Writer A text"]'), b = page.locator('[aria-label="Writer B text"]');

  await a.click();
  await page.keyboard.insertText("Shared start.");
  await b.getByText("Shared start.", { exact: true }).waitFor();
  await writerA.getByRole("checkbox", { name: "Offline" }).check();
  await caret(a, "end");
  await page.keyboard.insertText(" Written offline.");
  // B types one character at a time: one change each, far more than the server keeps.
  await caret(b, "start");
  await page.keyboard.type("Meanwhile ");
  const deadline = Date.now() + 5000;
  while (server.snapshot().data.body.value !== "Meanwhile Shared start.") {
    assert.ok(Date.now() < deadline, "B's typing reaches the server: " + JSON.stringify(server.snapshot().data.body.value));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(server.snapshot().serverSeq > 10, "far past the five changes the server keeps");

  await writerA.getByRole("checkbox", { name: "Offline" }).uncheck();
  await writerA.locator(".resumed").filter({ hasText: "started again from the server's text" }).waitFor();
  const expected = "Meanwhile Shared start. Written offline.";
  for (const editor of [a, b]) await editor.getByText(expected, { exact: true }).waitFor();
  assert.equal(server.snapshot().data.body.value, expected);
  await page.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
