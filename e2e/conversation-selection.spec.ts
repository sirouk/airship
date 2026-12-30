import { expect, test, type Locator, type Page } from "@playwright/test";
import { waitForShellSettled } from "./support/settled";

async function seed(page: Page) {
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const add = page.getByRole("region", { name: "Agent session" }).getByRole("button", { name: "New conversation" });
  for (let i = 0; i < 3; i++) {
    const current = page.url();
    await add.click();
    await expect(page).not.toHaveURL(current);
  }
  await page.goto("/#sessions");
  const panel = page.getByRole("complementary", { name: "Conversations" });
  const rows = panel.locator(".session-library-row");
  await expect(rows).toHaveCount(4);
  const ids = await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-session-id")!));
  const row = (index: number) => panel.locator(`[data-session-id="${ids[index]}"]`);
  const card = (index: number) => row(index).locator(".session-library-card");
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  const action = (name: string) => page.getByRole("menuitem", { name, exact: true });
  return { panel, rows, row, card, ids, button, action };
}

async function hold(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  const rect = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }] });
    await expect(page.getByRole("menu", { name: "Actions" })).toBeVisible();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await cdp.detach(); }
}

test("All conversations scopes pin, archive and restore to the checked IDs on desktop and touch", async ({ page, hasTouch, browserName }) => {
  const { panel, rows, row, card, button, action } = await seed(page);
  const menu = (target: Locator) => hasTouch && browserName === "chromium" ? hold(page, target) : target.click({ button: "right" });
  await menu(card(1));
  await action("Select conversation").click();
  await expect(card(1)).toBeChecked();
  await card(2).click();
  await expect(panel.getByText("2 selected", { exact: true })).toBeVisible();
  await menu(card(0));
  await expect(action("Add to selection")).toBeVisible();
  await expect(action("Delete 2 selected…")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await menu(card(1));
  await action("Pin 2 selected").click();
  await expect(rows.filter({ has: page.locator('[aria-pressed="true"]') })).toHaveCount(2);
  for (const index of [1, 2]) await expect(row(index)).toHaveAttribute("data-favorite", "true");
  await button("Select").click();
  for (const index of [1, 2]) await card(index).click();
  await button("Archive").click();
  for (const index of [1, 2]) await expect(card(index)).toContainText("Archived");
  for (const index of [0, 3]) await expect(card(index)).not.toContainText("Archived");
  await button("Archived").click();
  await expect(rows).toHaveCount(2);
  await button("Select").click();
  await button("Select all").click();
  await button("Restore").click();
  await expect(rows).toHaveCount(0);
  await button("Archived").click();
  await expect(rows).toHaveCount(4);
  await expect(panel.getByText("Archived", { exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test("modifier selection, keyboard shortcuts, search and confirmed deletion never include unchecked rows", async ({ page }) => {
  const { panel, rows, row, card, ids, button, action } = await seed(page);
  // macOS reserves Control-click for the context menu. Use the platform's
  // actual selection modifier, including in phone emulation on a Mac.
  await card(1).click({ modifiers: ["ControlOrMeta"] });
  await expect(card(1)).toBeChecked();
  await card(3).click({ modifiers: ["Shift"] });
  await expect(panel.getByRole("checkbox", { checked: true })).toHaveCount(3);
  await card(1).press("Control+a");
  await expect(panel.getByRole("checkbox", { checked: true })).toHaveCount(4);
  await card(1).press("Escape");
  await expect(panel.getByRole("checkbox")).toHaveCount(0);
  await button("Select").click();
  await card(1).press("Space");
  await expect(card(1)).toBeChecked();
  await page.getByRole("searchbox").fill("nothing-matches-this-query");
  await expect(rows).toHaveCount(0);
  await page.getByRole("searchbox").fill("");
  await expect(rows).toHaveCount(4);
  await expect(panel.getByRole("checkbox")).toHaveCount(0);
  await card(1).dispatchEvent("click", { ctrlKey: true });
  await expect(card(1)).toBeChecked();
  await card(3).click();
  const dialog = page.getByRole("dialog", { name: "Delete 2 conversations?" });
  for (const choice of ["Cancel", "Delete 2 conversations"]) {
    await card(1).press("Shift+F10");
    await action("Delete 2 selected…").press("Enter");
    await expect(dialog.getByRole("listitem")).toHaveCount(2);
    for (const index of [1, 3]) await expect(dialog).toContainText(ids[index]!.slice(-8));
    await dialog.getByRole("button", { name: choice, exact: true }).click();
    await expect(dialog).toBeHidden();
    if (choice === "Cancel") await expect(rows).toHaveCount(4);
  }
  await expect(rows).toHaveCount(2);
  for (const index of [0, 2]) await expect(row(index)).toBeVisible();
});
