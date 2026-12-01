import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

it("saves a version, previews it, and restores it while an offline writer's edit merges", { timeout: 30_000 }, async (t) => {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startRichEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => { errors.push(error.message); });
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(host.url);
  for (const label of ["A", "B"]) await page.getByRole("heading", { name: `Writer ${label} Live`, exact: true }).waitFor();
  const a = page.locator('[aria-label="Writer A text"]');
  const b = page.locator('[aria-label="Writer B text"]');
  const writerB = page.locator("section").filter({ has: page.getByRole("heading", { name: /^Writer B/ }) });
  const panel = page.locator(".versions");
  const status = panel.getByRole("status");

  await a.click();
  await page.keyboard.insertText("Draft one");
  await b.getByText("Draft one", { exact: true }).waitFor();
  await panel.getByRole("textbox", { name: "Version name" }).fill("First");
  await panel.getByRole("button", { name: "Save version" }).click();
  await status.getByText("Saved First.", { exact: true }).waitFor();

  // A rewrites the text in bold; B, offline, adds to the end.
  await a.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" and more");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+b");
  await b.locator("strong").getByText("Draft one and more", { exact: true }).waitFor();
  await writerB.getByRole("checkbox", { name: "Offline" }).check();
  await b.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("!");

  await panel.getByRole("button", { name: "Preview First" }).click();
  await panel.getByLabel("Version preview").getByText("Draft one", { exact: true }).waitFor();

  const before = server.snapshot().serverSeq;
  await panel.getByRole("button", { name: "Restore First" }).click();
  await status.getByText(`Restored First as commit ${before + 1}.`, { exact: true }).waitFor();
  await a.getByText("Draft one", { exact: true }).waitFor();
  assert.equal(await a.locator("strong").count(), 0, "the bold is gone");

  // B's offline edit merges with the restore once it reconnects.
  await writerB.getByRole("checkbox", { name: "Offline" }).uncheck();
  for (const editor of [a, b]) await editor.getByText("Draft one!", { exact: true }).waitFor();
  // B's edit is commit before + 2; restoring again removes it.
  await panel.getByRole("button", { name: "Restore First" }).click();
  await status.getByText(`Restored First as commit ${before + 3}.`, { exact: true }).waitFor();
  for (const editor of [a, b]) await editor.getByText("Draft one", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
