import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { createBrowserAssetHandler } from "../../../shared/assets.ts";
import { prosemirrorModules } from "../../server.ts";
import type { TablesPage } from "./tables-page.js";

declare global { interface Window { readonly page: TablesPage } }

/** Serves the page, with the example's import map and the two modules tables add. */
async function startTablesServer() {
  const html = readFileSync(join(import.meta.dirname, "../../index.html"), "utf8");
  const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The example's own import map.
  const { imports } = JSON.parse(importMap) as { imports: Record<string, string> };
  const map = { imports: { ...imports, "@articollab/core/tables": "/dist/core/tables.js", "prosemirror-tables": "/prosemirror/tables.js" } };
  const type = "text/javascript; charset=utf-8";
  const entries = new Map([["/tables-page.js", { file: join(import.meta.dirname, "tables-page.js"), type }]]);
  for (const [name, file] of prosemirrorModules()) entries.set(`/prosemirror/${name}.js`, { file, type });
  entries.set("/prosemirror/tables.js", { file: join(dirname(fileURLToPath(import.meta.resolve("prosemirror-tables"))), "index.js"), type });
  const assets = createBrowserAssetHandler(entries);
  const http = createServer((request, response) => {
    if (assets(request, response)) return;
    response.writeHead(request.url === "/" ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><link rel="icon" href="data:,"><style>.ProseMirror { white-space: pre-wrap; } td { width: 8em; border: 1px solid; }</style>
      <script type="importmap">${JSON.stringify(map)}</script><script type="module" src="/tables-page.js"></script>`);
  });
  await new Promise<void>((resolve) => { http.listen(0, "127.0.0.1", resolve); });
  const address = http.address();
  assert.ok(address !== null && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, close() { http.closeAllConnections(); http.close(); } };
}

describe("tables", { timeout: 60_000 }, () => {
  let host: Awaited<ReturnType<typeof startTablesServer>>, browser: Browser, page: Page, cdp: CDPSession;
  before(async () => {
    browser = await chromium.launch({ timeout: 10_000 });
    host = await startTablesServer();
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    cdp = await context.newCDPSession(page);
  });
  after(async () => { await browser.close(); host.close(); });
  beforeEach(async () => {
    await page.goto(host.url);
    await page.waitForFunction(() => "page" in window);
    await page.evaluate(() => { window.page.insertTable([["one", "two"], ["three", ""]]); });
  });

  const cell = (row: number, column: number) => page.locator("#ann tr").nth(row).locator("td").nth(column);
  /** Puts Ann's caret at the end of a cell. */
  const click = async (row: number, column: number) => { await cell(row, column).click(); await page.keyboard.press("End"); };
  const compose = (candidate: string) => cdp.send("Input.imeSetComposition", { text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length });
  const confirm = (value: string) => cdp.send("Input.insertText", { text: value });
  /** Both writers' pages show these cells, as the server holds them. */
  async function shows(cells: string[][], unsent: string[] = []): Promise<void> {
    // A change goes out in a timer after the event that made it.
    await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
    assert.deepEqual(await page.evaluate(() => window.page.shown()), { ann: cells, bob: cells, problems: [], unsent });
  }

  it("composes in a cell while another writer types in it and adds a row above", async () => {
    await click(0, 0);
    await compose("ㄋ");
    await page.evaluate(() => {
      window.page.bobTypes(0, 0, 0, ">");
      window.page.bobTypes(0, 1, 3, "!");
      window.page.bobSelects(0, 0, 0);
      window.page.bobChangesRow("add");
    });
    await compose("ㄋㄧ");
    assert.equal(await cell(0, 0).textContent(), "oneㄋㄧ", "the row waits for the composition");
    await confirm("你");
    await shows([["", ""], [">one你", "two!"], ["three", ""]]);
    await page.keyboard.type("+");
    await shows([["", ""], [">one你+", "two!"], ["three", ""]]);
  });

  it("composes in an empty cell, also where another writer's caret and text are", async () => {
    await click(1, 1);
    await page.evaluate(() => { window.page.bobSelects(1, 1, 0); });
    assert.equal(await cell(1, 1).locator(".articollab-caret").count(), 1);
    await compose("ㄋ");
    assert.equal(await page.locator("#ann .articollab-caret").count(), 0, "no other writer's caret while composing");
    await page.evaluate(() => { window.page.bobTypes(1, 1, 0, "other"); });
    await compose("ㄋㄧ");
    await confirm("你");
    await shows([["one", "two"], ["three", "你\nother"]]);
    assert.equal(await cell(1, 1).locator(".articollab-caret").count(), 1);
    await compose("ㄏ");
    await compose("");
    await shows([["one", "two"], ["three", "你\nother"]]);
  });

  it("hands back text composed in a row another writer deleted", async () => {
    await click(0, 0);
    await compose("ㄋ");
    await page.evaluate(() => { window.page.bobSelects(0, 0, 0); window.page.bobChangesRow("delete"); });
    await compose("你");
    await confirm("你");
    await shows([["three", ""]], ["你"]);
  });

  it("selects cells with the mouse, copies, pastes and clears them", async () => {
    await cell(0, 0).hover();
    await page.mouse.down();
    await cell(0, 1).hover();
    await page.mouse.up();
    assert.equal(await page.locator("#ann td.selectedCell").count(), 2);
    await page.keyboard.press("ControlOrMeta+c");
    await page.keyboard.press("Backspace");
    await shows([["", ""], ["three", ""]]);
    await click(1, 0);
    await page.keyboard.press("ControlOrMeta+v");
    await shows([["", ""], ["one", "two"]]);
  });

  it("keeps cells apart at their edges", async () => {
    await click(0, 0);
    await page.keyboard.press("Delete");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("x");
    await shows([["one", "xtwo"], ["three", ""]]);
  });
});
