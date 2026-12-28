import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium, type Locator } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

/** The text of each cell, as the page shows it. */
const cells = (writer: Locator) => writer.locator("tr").evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent)));

it("puts in a table, fills it with Tab, and changes its rows and columns while the other writer types", { timeout: 30_000 }, async (t) => {
  const host = await startRichEditorServer(createServer(Note, { resolve: keepSafeLinks }));
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(host.url);
  await page.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor();
  const writerA = page.locator('[aria-label="Writer A text"]'), writerB = page.locator('[aria-label="Writer B text"]');
  const toolsA = page.getByRole("toolbar", { name: "Writer A table" }), toolsB = page.getByRole("toolbar", { name: "Writer B table" });
  /** Waits until both writers show these cells. */
  async function show(expected: string[][]): Promise<void> {
    const deadline = Date.now() + 5000;
    for (const writer of [writerA, writerB]) {
      while (JSON.stringify(await cells(writer)) !== JSON.stringify(expected) && Date.now() < deadline) await page.waitForTimeout(10);
      assert.deepEqual(await cells(writer), expected);
    }
  }

  await writerA.click();
  await page.keyboard.type("Shopping");
  assert.equal(await toolsA.isVisible(), false);
  await page.locator(".tool-table").first().click();
  assert.equal(await toolsA.isVisible(), true);
  for (const value of ["Item", "Price", "", "Tea", "3", "", "Bread", "5", ""]) {
    await page.keyboard.type(value);
    await page.keyboard.press("Tab"); // In the last cell, adds a row.
  }
  await page.keyboard.type("Salt");
  await show([["Item", "Price", ""], ["Tea", "3", ""], ["Bread", "5", ""], ["Salt", "", ""]]);
  assert.equal(await writerB.locator("tr").first().locator("th").count(), 3, "B sees the header row");

  // From the last cell, continue in the body below the table.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("Total");
  assert.equal(await toolsA.isVisible(), false);
  for (const writer of [writerA, writerB]) {
    assert.equal(await writer.locator(":scope > table + p").filter({ hasText: "Total" }).textContent(), "Total");
  }

  // B stays in the Bread row while A moves it and takes out the third column.
  await writerB.getByText("Bread").click();
  await page.keyboard.press("End");
  assert.equal(await toolsB.isVisible(), true);
  await page.keyboard.type(" (ry");
  await writerA.getByText("Bread").click();
  await toolsA.getByRole("button", { name: "Row ↑" }).click();
  await show([["Item", "Price", ""], ["Bread (ry", "5", ""], ["Tea", "3", ""], ["Salt", "", ""]]);
  await writerB.focus();
  await page.keyboard.type("e)");
  await writerA.locator("tr").first().locator("th").last().click();
  await toolsA.getByRole("button", { name: "− Column" }).click();
  await writerA.getByText("Tea").click();
  await toolsA.getByRole("button", { name: "− Row" }).click();
  await show([["Item", "Price"], ["Bread (rye)", "5"], ["Salt", ""]]);

  await writerA.getByText("Salt").click();
  await toolsA.getByRole("button", { name: "Delete table" }).click();
  await show([]);
  assert.equal(await toolsA.isVisible(), false);
  await page.locator(".tool-undo").first().click();
  await show([["Item", "Price"], ["Bread (rye)", "5"], ["Salt", ""]]);
});
