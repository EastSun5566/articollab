import assert from "node:assert/strict";
import { it } from "node:test";
import { chromium } from "playwright";
import { createServer } from "@articollab/core";
import { keepSafeLinks, Note } from "../../schema.js";
import { startRichEditorServer } from "../../server.ts";

it("keeps IME candidates local and synchronizes only confirmed text", { timeout: 30_000 }, async (t) => {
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

  const writerA = '[aria-label="Writer A text"]';
  const writerB = '[aria-label="Writer B text"]';
  await page.locator(writerA).click();
  const cdp = await page.context().newCDPSession(page);

  async function showCandidate(text: string): Promise<void> {
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  }

  async function waitForText(a: string, b: string): Promise<void> {
    const ready = await page.waitForFunction((expected) =>
      document.querySelector(expected.writerA)?.textContent === expected.a &&
      document.querySelector(expected.writerB)?.textContent === expected.b,
      { writerA, writerB, a, b });
    await ready.dispose();
  }

  for (const candidate of ["ㄏ", "ㄏㄠ", "郝"]) {
    await showCandidate(candidate);
    await waitForText(candidate, "");
    assert.deepEqual(server.commitsSince(0), []);
  }

  await cdp.send("Input.insertText", { text: "好" });
  await waitForText("好", "好");
  const confirmed = server.commitsSince(0);
  assert.ok(confirmed);
  assert.equal(confirmed.length, 1);
  const commit = confirmed[0];
  assert.ok(commit);
  assert.deepEqual(commit.source, { clientId: "client-1", seq: 1 });
  assert.equal(commit.operations.length, 1);
  const operation = commit.operations[0];
  assert.equal(operation?.type, "text/insert");
  assert.equal(operation.value, "好");

  await showCandidate("ㄏ");
  await waitForText("好ㄏ", "好");
  assert.deepEqual(server.commitsSince(1), []);
  await showCandidate("");
  await waitForText("好", "好");
  assert.deepEqual(server.commitsSince(1), []);

  // A later edit reaching B proves A can still submit and that no cancelled batch was queued ahead of it.
  await page.keyboard.press("!");
  await waitForText("好!", "好!");
  const afterCancel = server.commitsSince(1);
  assert.ok(afterCancel);
  assert.equal(afterCancel.length, 1);
  assert.deepEqual(afterCancel[0]?.source, { clientId: "client-1", seq: 2 });
});

it("composes where another writer's caret is without leaving a candidate behind", { timeout: 30_000 }, async (t) => {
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
  const writerA = page.locator('[aria-label="Writer A text"]'), writerB = page.locator('[aria-label="Writer B text"]');
  await writerA.click();
  await page.keyboard.type("abc def");
  await page.waitForFunction(() => document.querySelector('[aria-label="Writer B text"]')?.textContent === "abc def");

  // B's caret after "abc ", which A draws as a widget right where A then composes.
  /** Clicks a writer's text just after "abc ". */
  const clickAfterSpace = async (writer: typeof writerA) => {
    const point = await writer.evaluate((element) => {
      // The first text node: another writer's caret can come before it.
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!, range = document.createRange();
      range.setStart(text, 4);
      range.setEnd(text, 4);
      const { left, top, height } = range.getBoundingClientRect();
      return { x: left, y: top + height / 2 };
    });
    await page.mouse.click(point.x, point.y);
  };
  await clickAfterSpace(writerA);
  await clickAfterSpace(writerB);
  await writerA.locator(".remote-caret").waitFor();
  await writerA.focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "ㄏ", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await writerA.locator(".remote-caret").count(), 0, "no other writer's caret while composing");
  await cdp.send("Input.imeSetComposition", { text: "ㄏㄠ", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.insertText", { text: "好" });
  const ready = await page.waitForFunction(() =>
    document.querySelector('[aria-label="Writer A text"]')?.textContent === "abc 好def" &&
    document.querySelector('[aria-label="Writer B text"]')?.textContent === "abc 好def");
  await ready.dispose();
  const inserted = (server.commitsSince(0) ?? []).flatMap(({ operations }) => operations)
    .flatMap((operation) => (operation.type === "text/insert" ? [operation.value] : []));
  assert.deepEqual(inserted.slice(-1), ["好"]);
  // B's caret comes back once the composition is written.
  await writerA.locator(".remote-caret").waitFor();
});
