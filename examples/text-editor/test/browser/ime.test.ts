import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { chromium, type Locator, type Page } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startTextEditorServer } from "../../server.ts";

/** The example page in Chromium with both writers live, and an input method driven through the DevTools protocol. */
async function open(t: TestContext) {
  const server = createServer(Note, { resolve: keepSafeLinks });
  const host = await startTextEditorServer(server);
  t.after(() => host.close());
  const browser = await chromium.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => { errors.push(String(error)); });
  await page.goto(host.url);
  await page.getByRole("heading", { name: "Writer A Live", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Writer B Live", exact: true }).waitFor();
  const writerA = page.locator('[aria-label="Writer A text"]'), writerB = page.locator('[aria-label="Writer B text"]');
  const cdp = await page.context().newCDPSession(page);
  return {
    server, page, writerA, writerB, errors,
    /** Shows a candidate, as an input method does while the user types. */
    candidate: (text: string) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length }),
    /** Confirms the composition with its final text. */
    confirm: (text: string) => cdp.send("Input.insertText", { text }),
    inserted: () => (server.commitsSince(0) ?? []).flatMap(({ operations }) => operations)
      .flatMap((operation) => (operation.type === "text/insert" ? [operation.value] : [])),
  };
}

async function waitForText(page: Page, a: string, b: string): Promise<void> {
  try {
    const ready = await page.waitForFunction((expected) =>
      document.querySelector('[aria-label="Writer A text"]')?.textContent === expected.a &&
      document.querySelector('[aria-label="Writer B text"]')?.textContent === expected.b, { a, b });
    await ready.dispose();
  } catch (error) {
    const shown = await page.evaluate(() => ["Writer A", "Writer B"].map((name) =>
      document.querySelector(`[aria-label="${name} text"]`)?.textContent));
    throw new Error(`Expected ${JSON.stringify([a, b])}, shown ${JSON.stringify(shown)}`, { cause: error });
  }
}

it("keeps IME candidates local and sends only the confirmed text, once", { timeout: 30_000 }, async (t) => {
  const p = await open(t);
  await p.writerA.click();
  for (const candidate of ["ㄏ", "ㄏㄠ", "郝"]) {
    await p.candidate(candidate);
    await waitForText(p.page, candidate, "");
    assert.deepEqual(p.server.commitsSince(0), [], "nothing is sent while composing");
  }
  await p.confirm("好");
  await waitForText(p.page, "好", "好");
  assert.deepEqual(p.inserted(), ["好"]);
  assert.equal(p.server.commitsSince(0)?.length, 1);

  // A cancelled composition sends nothing, and the next edit goes out alone.
  await p.candidate("ㄏ");
  await waitForText(p.page, "好ㄏ", "好");
  await p.candidate("");
  await waitForText(p.page, "好", "好");
  await p.page.keyboard.press("!");
  await waitForText(p.page, "好!", "好!");
  assert.deepEqual(p.inserted(), ["好", "!"]);
  assert.deepEqual(p.errors, []);
});

it("hides another writer's caret while composing where it is, and draws it again after", { timeout: 30_000 }, async (t) => {
  const p = await open(t);
  await p.writerA.click();
  await p.page.keyboard.type("abc def");
  await waitForText(p.page, "abc def", "abc def");
  /** Clicks a writer's text just after "abc ". */
  const clickAfterSpace = async (writer: Locator) => {
    const point = await writer.evaluate((element) => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!, range = document.createRange();
      range.setStart(text, 4);
      range.setEnd(text, 4);
      const { left, top, height } = range.getBoundingClientRect();
      return { x: left, y: top + height / 2 };
    });
    await p.page.mouse.click(point.x, point.y);
  };
  await clickAfterSpace(p.writerA);
  await clickAfterSpace(p.writerB);
  await p.writerA.locator(".articollab-caret").waitFor();
  // Back to A at the same place: focus() alone can let the browser put A's caret at the start.
  await clickAfterSpace(p.writerA);
  await p.candidate("ㄏ");
  assert.equal(await p.writerA.locator(".articollab-caret").count(), 0, "no other writer's caret while composing");
  await p.candidate("ㄏㄠ");
  await p.confirm("好");
  await waitForText(p.page, "abc 好def", "abc 好def");
  assert.deepEqual(p.inserted().slice(-1), ["好"]);
  await p.writerA.locator(".articollab-caret").waitFor();
  assert.deepEqual(p.errors, []);
});

it("writes a composition that ends when the user moves to the other editor, and both converge", { timeout: 30_000 }, async (t) => {
  const p = await open(t);
  await p.writerA.click();
  await p.page.keyboard.type("abc");
  await waitForText(p.page, "abc", "abc");
  await p.page.keyboard.press("End");
  await p.candidate("ㄏ");
  assert.equal(p.inserted().join(""), "abc", "nothing is sent while composing");
  // Moving to B ends A's composition in the browser, which keeps the candidate as typed text.
  await p.writerB.click();
  await p.page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
  await p.page.keyboard.type("X");
  await waitForText(p.page, "Xabcㄏ", "Xabcㄏ");
  assert.equal(p.inserted().filter((value) => value === "ㄏ").length, 1, "the composition is written once");
  assert.deepEqual(p.errors, []);
});
