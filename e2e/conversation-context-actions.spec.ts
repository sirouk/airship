import { expect, test, type Locator, type Page } from "@playwright/test";
import { waitForShellSettled } from "./support/settled";

const action = (page: Page, name: string) =>
  page.getByRole("menu", { name: "Actions" }).getByRole("menuitem", { name, exact: true });

async function hold(page: Page, target: Locator) {
  const rect = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, id: 1 }],
    });
    await expect(action(page, "Archive")).toBeVisible();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await cdp.detach(); }
}

test("rail archives a pin, restores it and confirms only the requested conversation", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-chromium", "Desktop sidebar");
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const first = page.locator(".recent-conversation-row").first();
  await expect(first).toBeVisible();
  const id = await first.getAttribute("data-session-id");
  const row = page.locator(`.recent-conversation-row[data-session-id="${id}"]`);
  const button = row.locator(".recent-conversation--thread");
  const title = await button.getAttribute("title");
  const newChat = page.getByRole("region", { name: "Agent session" }).getByRole("button", { name: "New conversation" });
  await newChat.click();
  await expect(page.locator(".recent-conversation-row")).toHaveCount(2);
  await button.click({ button: "right" });
  await action(page, "Pin").click();
  await expect(row).toHaveAttribute("data-favorite", "true");
  await button.press("Shift+F10");
  await action(page, "Archive").press("Enter");
  await expect(row).toHaveCount(0);
  await page.locator("#airship-recent-conversations").getByRole("button", { name: "All conversations" }).click();
  const archived = page.locator(`.session-library-row[data-session-id="${id}"] .session-library-card`);
  await expect(archived).toContainText(/Archived/u);
  await archived.click({ button: "right" });
  await action(page, "Restore").click();
  await expect(row).toHaveAttribute("data-favorite", "true");
  const popup = page.getByRole("dialog", { name: "Delete this conversation?" });
  for (const choice of ["Cancel", "Delete conversation"]) {
    await button.click({ button: "right" });
    await action(page, "Delete…").click();
    await expect(popup).toContainText(title!);
    await expect(popup).toContainText(id!.slice(-8));
    await popup.getByRole("button", { name: choice }).click();
    await expect(popup).toHaveCount(0);
  }
  await expect(row).toHaveCount(0);
  await expect(page.locator(".recent-conversation--thread.active")).toHaveCount(1);
  await expect(page.locator(".session-library-card")).toHaveCount(1);
});

test("phone conversation switcher accepts long press and deletes the active thread only on confirmation", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile-chromium", "Phone switcher");
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const chooser = page.getByRole("button", { name: "Switch conversation" });
  await chooser.tap();
  const option = page.getByRole("listbox", { name: "Switch conversation" }).getByRole("option").first();
  await expect(option).toHaveAttribute("aria-selected", "true");
  await hold(page, option);
  await action(page, "Delete…").tap();
  const dialog = page.getByRole("dialog", { name: "Delete this conversation?" });
  await expect(dialog).toContainText("This cannot be undone.");
  await dialog.getByRole("button", { name: "Delete conversation" }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#chat$/u);
  await chooser.tap();
  await expect(page.getByRole("option", { name: "All conversations" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Switch conversation" }).getByRole("option")).toHaveCount(1);
});
