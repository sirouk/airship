import { expect, test } from "@playwright/test";
import { waitForShellSettled } from "./support/settled";

test("voice setup opens to keyboard navigation and Escape returns to the trigger", async ({ page }) => {
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const opener = page.getByRole("button", { name: "Voice conversation" });
  await opener.press("Enter");
  const panel = page.getByRole("region", { name: "Voice conversation" });
  await expect(panel.getByRole("button", { name: "Connect a model" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("voice choices are opt-in and leave the message intact", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/audio/transcriptions")) calls.push(req.url());
  });
  await page.goto("/#chat");
  await waitForShellSettled(page);
  const composer = page.getByRole("combobox", { name: "Message Airship" });
  await composer.fill("A draft I want to keep");
  const toggle = page.getByRole("button", { name: "Dictate message" });
  await toggle.click();
  const panel = page.locator(".voice-panel");
  await expect(panel).toContainText("On device");
  await expect(panel.getByRole("button", { name: "On device" })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "OpenAI", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Connect OpenAI" })).toBeVisible();
  await expect(panel).toContainText("OpenAI over TLS");
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(composer).toHaveValue("A draft I want to keep");
  await expect(composer).toBeFocused();
  expect(calls).toEqual([]);
});

test("compact chat keeps the session controls whole and the journal reachable", async ({ page }) => {
  await page.goto("/#chat");
  await waitForShellSettled(page);
  for (const width of [320, 375, 390, 430, 540]) {
    await page.setViewportSize({ width, height: 810 });
    const readings = page.locator(".session-bar__instruments");
    await expect.poll(() => readings.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect.poll(() => page.locator(".session-status-chip").evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(42);
  }
  await page.locator(".session-status-chip").click();
  await page.getByRole("button", { name: /Open conversation details/u }).click();
  await expect(page).toHaveURL(/#sessions$/u);
});
