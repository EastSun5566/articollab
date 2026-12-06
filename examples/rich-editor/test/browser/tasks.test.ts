import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium } from "playwright";
import { createClient, createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

it("makes a task list, checks a task in one writer and unchecks it in the other", { timeout: 30_000 }, async (t) => {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(host.url);
  await page.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor();

  const writerA = page.locator('[aria-label="Writer A text"]');
  const writerB = page.locator('[aria-label="Writer B text"]');
  await writerA.click();
  await page.keyboard.type("buy milk");
  await page.locator(".tool-tasks").first().click();
  await page.keyboard.press("Enter");
  await page.keyboard.type("post letter");
  await page.keyboard.press("Tab");
  const boxesA = writerA.getByRole("checkbox", { name: "Done" });
  const boxesB = writerB.getByRole("checkbox", { name: "Done" });
  await boxesB.nth(1).waitFor();
  /** The server's lines' paragraph attributes. */
  const lines = () => createClient(Note, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} })
    .state.body.blocks().map(({ attributes }) => attributes);

  await boxesA.nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Writer B text"] li[data-checked="true"]').length === 1);
  assert.equal(await boxesB.nth(1).isChecked(), true);
  assert.equal(await boxesB.nth(0).isChecked(), false);
  assert.equal(await boxesA.nth(1).isChecked(), true, "the box clicked shows the check too");
  assert.deepEqual(lines(), [{ list: "task" }, { checked: true, indent: 1, list: "task" }]);

  await boxesB.nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Writer A text"] li[data-checked="true"]').length === 0);
  assert.equal(await boxesB.nth(1).isChecked(), false, "the box clicked shows the uncheck too");
  assert.deepEqual(lines(), [{ list: "task" }, { indent: 1, list: "task" }]);
  assert.equal(await writerA.textContent(), "buy milkpost letter");

  // Switching the list's kind keeps its text, and the caret, in place.
  await writerA.getByText("buy milk").click();
  await page.locator(".tool-bullets").first().click();
  await page.keyboard.type("!");
  await page.waitForFunction(() => document.querySelector('[aria-label="Writer B text"] ul:not([data-type]) > li')?.textContent?.includes("!") === true);
  assert.deepEqual(lines()[0], { list: "bullet" });
});
