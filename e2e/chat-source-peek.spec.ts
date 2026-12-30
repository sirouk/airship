import { test, expect } from "@playwright/test";
import { waitForShellSettled } from "./support/settled";

test("a workspace citation previews saved text and opens the matching editor line", async ({ page }) => {
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const input = page.getByRole("combobox", { name: "Message Airship" });
  await input.fill("/reason Review `README.md:7` and `made-up.ts:5`");
  await page.getByRole("button", { name: "Send message" }).click();
  const link = page.getByRole("button", { name: "Preview README.md:7 in workspace" });
  await expect(link).toBeVisible();
  await expect(page.getByRole("button", { name: /Preview made-up/ })).toHaveCount(0);
  await expect(page.locator(".transcript")).not.toContainText("Real model-backed chat needs a provider");
  await input.fill("A follow-up");
  await link.click();
  const preview = page.getByRole("dialog", { name: "Workspace preview" });
  const row = preview.locator('[aria-current="location"]');
  await expect(row.locator("span").first()).toHaveText("7");
  const text = await row.locator("code").innerText();
  await preview.getByRole("button", { name: "Close preview" }).click();
  await expect(input).toHaveValue("A follow-up");
  await link.click();
  await preview.getByRole("button", { name: "Open in editor" }).click();
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  await expect(editor).toBeVisible();
  await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) =>
    el.value.substring(el.selectionStart, el.selectionEnd))).toBe(text);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
