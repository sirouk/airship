import { expect, test, type Page } from "@playwright/test";

const menu = (page: Page) => page.getByRole("menu", { name: "Actions" });
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });

async function seed(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { async writeText(text: string) { document.body.dataset.copied = text; } },
    });
  });
  await page.goto("/#chat");
  await page.getByRole("combobox", { name: "Message Airship" }).fill("hello");
  await page.getByRole("button", { name: "Send message" }).click();
  const card = page.locator('[data-transcript-card][data-message-role="user"]').first();
  await expect(card).toBeVisible();
  return card;
}

test("context menu follows the clicked message, respects selection and leaves inputs native", async ({ page }) => {
  const card = await seed(page);
  const answer = page.locator('[data-transcript-card][data-message-role="assistant"]').first();
  await answer.click({ button: "right" });
  await expect(item(page, "Edit & branch")).toHaveCount(0);
  await expect(item(page, "Copy")).toBeVisible();
  await card.click({ button: "right" });
  await expect(item(page, "Edit & branch")).toBeVisible();
  await item(page, "Copy").click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "hello");
  await expect(menu(page)).toHaveCount(0);
  const editor = page.getByRole("combobox", { name: "Message Airship" });
  await editor.press("Shift+F10");
  await expect(menu(page)).toHaveCount(0);
  const native = await card.evaluate(el => {
    const selection = window.getSelection()!;
    selection.selectAllChildren(el);
    const allowed = el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    return allowed;
  });
  expect(native).toBe(true);
});

test("keyboard movement, focus return, resize and stale route dismissal", async ({ page }) => {
  const card = await seed(page);
  const trigger = card.locator('.message-actions button:visible, summary[aria-label="Message actions"]:visible').first();
  await trigger.press("Shift+F10");
  await expect(item(page, "Copy")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(item(page, "Fork from here")).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "Edit & branch")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item(page, "Fork from here")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ContextMenu");
  await expect(menu(page)).toBeVisible();
  await page.setViewportSize({ width: 320, height: 550 });
  await expect(menu(page)).toHaveCount(0);
  await card.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  // Before the asynchronous hashchange, the old menu and its trigger still
  // exist. A stale activation in that gap must not copy from the old page.
  await item(page, "Copy").evaluate((button) => {
    location.hash = "sessions";
    (button as HTMLButtonElement).click();
  });
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-copied");
});

test("every desktop message action and the chat disclosure open their own menu", async ({ page }, info) => {
  test.skip(info.project.name.includes("mobile"), "desktop toolbar and rail");
  const card = await seed(page);
  const answer = page.locator('[data-transcript-card][data-message-role="assistant"]').first();
  for (const [message, label] of [[card, "Edit & branch"], [answer, "Retry in new branch"]] as const) {
    await message.hover();
    const buttons = message.locator(".message-actions button");
    await expect(buttons).toHaveCount(3);
    for (const button of await buttons.all()) {
      await expect(button).toBeEnabled();
      await button.press("Shift+F10");
      await expect(item(page, label)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(button).toBeFocused();
    }
  }
  const disclosure = page.locator(".chat-nav-disclosure");
  await disclosure.click({ button: "right" });
  await expect(item(page, "New conversation")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(disclosure).toBeFocused();
});

test("touch message actions release the next message after copy and dismissal", async ({ page, isMobile }) => {
  test.skip(!isMobile, "touch disclosure");
  const card = await seed(page);
  const trigger = card.locator(".message-actions-touch summary");
  const group = card.getByRole("group", { name: "Message actions" });
  await trigger.tap();
  await group.getByRole("button", { name: "Copy" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "hello");
  await expect(group).toBeHidden();
  const next = page.locator('[data-message-role="assistant"] .message-actions-touch summary').first();
  await next.tap();
  await page.keyboard.press("Escape");
  await expect(next).toBeFocused();
  await expect(page.locator(".message-actions-touch[open]")).toHaveCount(0);
  await trigger.tap();
  await card.locator(".message-body > p").tap();
  await expect(group).toBeHidden();
});

test("sidebar context toggles the requested conversation favorite", async ({ page }, info) => {
  test.skip(info.project.name.includes("mobile"), "sidebar only");
  await seed(page);
  const row = page.locator(".recent-conversation-row").first();
  await row.locator(".recent-conversation--thread").click({ button: "right" });
  await item(page, "Pin").click();
  await expect(row).toHaveAttribute("data-favorite", "true");
  await row.locator(".recent-conversation--thread").press("Shift+F10");
  await item(page, "Unpin").press("Enter");
  await expect(row).toHaveAttribute("data-favorite", "false");
  await page.getByRole("button", { name: "Collapse navigation rail" }).click();
  await page.getByRole("button", { name: "Expand recent conversations" }).click();
  await row.locator(".recent-conversation--thread").click({ button: "right" });
  await item(page, "Pin").click();
  await expect(row).toHaveAttribute("data-favorite", "true");
});

test("long press opens once without navigating; dragging and multi-touch cancel", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile-chromium", "CDP touch input on mobile");
  await page.goto("/#chat");
  const tab = page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Providers" });
  await expect(tab).toBeVisible();
  const chatUrl = page.url();
  const rect = (await tab.boundingBox())!;
  const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, id: 1 };
  const cdp = await page.context().newCDPSession(page);
  const start = () => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  const end = () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await start();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...point, x: point.x - 28 }] });
  await page.waitForTimeout(540);
  await end();
  await expect(menu(page)).toHaveCount(0);
  await start();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point, { ...point, id: 2, x: point.x - 70 }] });
  await page.waitForTimeout(540);
  await end();
  await expect(menu(page)).toHaveCount(0);
  await start();
  await expect(item(page, "Open Providers")).toBeVisible();
  await end();
  await expect(page).toHaveURL(chatUrl);
  await expect(menu(page)).toHaveCount(1);
  const box = (await menu(page).boundingBox())!;
  expect(box.y + box.height).toBeLessThan(page.viewportSize()!.height);
  expect(box.x + box.width).toBeLessThan(page.viewportSize()!.width);
  expect((await item(page, "Open Providers").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await item(page, "Open Providers").tap();
  await expect(page).toHaveURL(/#connection$/u);
});

test("profile actions address the chosen card and honor draft cancellation", async ({ page }) => {
  await page.goto("/#profiles");
  const research = page.locator(".profile-card").filter({ has: page.getByTitle("Trace", { exact: true }) });
  await research.click({ button: "right" });
  // Type as soon as the card becomes active, not after Playwright's next
  // actionability check. A deferred draft reset used to lose this input.
  await research.evaluate(card => {
    const observer = new MutationObserver(() => {
      if (!card.classList.contains("active")) return;
      observer.disconnect();
      const name = document.querySelector<HTMLInputElement>(".profile-editor .profile-form-row input")!;
      name.value = "An unsaved name";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    observer.observe(card, { attributes: true, attributeFilter: ["class"] });
  });
  await item(page, "Edit profile").click();
  await expect(page.locator(".profile-card.active strong")).toHaveText("Trace");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await expect(name).toHaveValue("An unsaved name");
  await page.locator(".profile-card").filter({ has: page.getByTitle("Echo", { exact: true }) }).press("Shift+F10");
  await expect(item(page, "Switch to this profile")).toBeDisabled();
  let discard = "";
  page.once("dialog", async dialog => {
    discard = dialog.message();
    await dialog.dismiss();
  });
  await item(page, "Edit profile").click();
  expect(discard).toBe("Discard unsaved profile edits?");
  await expect(name).toHaveValue("An unsaved name");
});

test("provider setup and vault actions reveal existing controls without credentials", async ({ page }) => {
  await page.goto("/#connection");
  const provider = page.locator("#provider-setup-openai");
  await page.locator('button[aria-controls="provider-setup-openai"]').press("Shift+F10");
  await item(page, "Setup & privacy").click();
  await expect(provider.locator("details")).toHaveAttribute("open", "");
  await provider.press("Shift+F10");
  await item(page, "Enter API key").click();
  await expect(provider.locator('input[type="password"]')).toBeFocused();
  await page.goto("/#vault");
  await page.locator(".vault-view__state").press("Shift+F10");
  await item(page, "Show Vault details").click();
  await expect(page.locator(".vault-view__attached")).toHaveAttribute("open", "");
});

test("a short viewport scrolls the menu internally and an outside press dismisses", async ({ page }, info) => {
  test.skip(!info.project.name.includes("mobile"), "mobile bottom bar");
  await page.setViewportSize({ width: 320, height: 172 });
  await page.goto("/#chat");
  const tab = page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Providers" });
  await tab.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  const rect = (await menu(page).boundingBox())!;
  expect(rect.height).toBeLessThanOrEqual(156);
  await page.keyboard.press("End");
  await expect(item(page, "Settings")).toBeFocused();
  await expect(item(page, "Settings")).toBeInViewport();
  await page.mouse.click(4, 60);
  await expect(menu(page)).toHaveCount(0);
});
