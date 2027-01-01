import { expect, test } from "@playwright/test";

test("hybrid and BM25 results link through the graph to the matching line in the live draft", async ({ page }, info) => {
  const mobile = info.project.name === "mobile-chromium";
  await page.goto("/#workspace");
  const file = page.getByRole("treeitem", { name: /README\.md/u }).first();
  if (mobile) await file.tap();
  else await file.click();
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  const source = "Line header\n" + "ordinary material\n".repeat(60) + "export const quasarBeacon = 127\n" + "Another line\n".repeat(5);
  await editor.fill(source);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".workbench-notice")).toContainText("Saved README.md");
  const draft = "Unsaved draft\n" + source;
  await editor.fill(draft);
  await page.evaluate(() => { location.hash = "#memory"; });
  await page.getByRole("searchbox", { name: "Search every memory surface" }).fill("quasarBeacon");
  const hit = page.locator('#memory-results .memory-hit[data-source-line="62"]').first();
  await expect(hit.locator("mark")).toHaveText("quasarBeacon");
  await page.getByRole("button", { name: "Keywords", exact: true }).click();
  await expect(page.getByRole("button", { name: "Keywords", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(hit).toContainText("/workspace/README.md");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const inspector = page.locator(".memory-detail");
  // A keyboard user can focus the newly rendered action before the pending
  // inspector scroll frame. Force that ordering without relying on CPU speed.
  if (!mobile) await inspector.evaluate((panel) => {
    const observer = new MutationObserver(() => {
      const action = Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Open in editor · line 62");
      if (!action) return;
      observer.disconnect();
      action.focus();
    });
    observer.observe(panel, { childList: true, subtree: true, characterData: true });
  });
  await hit.getByRole("button", { name: "Browse relationships" }).click();
  const jump = inspector.getByRole("button", { name: "Open in editor · line 62" });
  if (mobile) await jump.tap();
  else {
    await expect(jump).toBeVisible();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await expect(jump).toBeFocused();
    await page.keyboard.press("Enter");
  }
  await expect(editor).toHaveValue(draft);
  await expect(page.locator(".workbench-notice")).toContainText("README.md:63 · Unsaved edits preserved");
  await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) =>
    el.value.slice(el.selectionStart, el.selectionEnd))).toBe("quasarBeacon");
  expect(await editor.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.getByRole("tab", { name: /Source Control/u }).click();
  await expect(page.getByText(/Unsaved edits preserved|Opened .* from Memory/u)).toHaveCount(0);
  if (mobile) await page.getByRole("tab", { name: /^Editor/u }).tap();
  await expect(editor).toHaveValue(draft);
});
