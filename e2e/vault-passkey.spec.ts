import { expect, test, type Page } from "@playwright/test";
import { linkPasskey, preparePasskey } from "./support/vault-passkey";
import { completeLocalDeviceCeremony } from "./support/vault-ceremony";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("the numeric loopback setup explains the separate localhost origin without redirecting", async ({ page, baseURL }) => {
  await page.goto("/?airshipLabNamespace=test-only#vault");
  await page.getByRole("button", { name: "Vault storage provider" }).click();
  await page.getByRole("option", { name: /^Local Device/u }).click();
  const link = page.getByRole("link", { name: "Open localhost for new setup" });
  const expected = new URL("/#vault", baseURL!);
  expected.hostname = "localhost";
  await expect(link).toHaveAttribute("href", expected.href);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(page.getByText(/Local Device data and passkey links won’t follow/u)).toBeVisible();
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:/u);
});

async function enrollLocalPasskey(page: Page, baseURL: string) {
  await preparePasskey(page, baseURL);
  await page.getByRole("button", { name: "Vault storage provider" }).click();
  await page.getByRole("option", { name: /^Local Device/u }).click();
  const setup = page.locator(".local-device-vault");
  await setup.getByRole("button", { name: "Create new" }).click();
  const recovery = await setup.locator("output").textContent();
  await setup.getByRole("button", { name: "I wrote it down by hand" }).click();
  await setup.getByText("I saved this recovery key outside Airship").click();
  await setup.getByRole("button", { name: "Create encrypted Vault" }).click();
  const ready = setup.getByText("Ready", { exact: true });
  await expect(ready).toBeVisible({ timeout: 30_000 });
  await linkPasskey(page, recovery!);
  return { setup, ready, recovery: recovery! };
}

test("creating a new device Vault carries the live draft out of tab storage", async ({ page }) => {
  await page.goto("/");
  const composer = page.getByRole("combobox", { name: "Message Airship" });
  const draft = "Start in page memory and keep this draft";
  await composer.fill(draft);
  await page.getByRole("button", { name: /Keep it on this device/u }).first().click();
  await completeLocalDeviceCeremony(page, { setup: page.locator(".local-device-vault") });
  await page.goto("/#chat");
  await expect(composer).toHaveValue(draft);
  await expect(page).toHaveURL(/#chat\/[0-9a-f-]{36}$/u);
  const address = page.url();
  expect(await page.evaluate((marker) => Object.values(sessionStorage)
    .some((value) => value.includes(marker)), draft)).toBe(false);
  await page.reload();
  await expect(composer).toHaveValue(draft);
  await expect(page).toHaveURL(address);
});

test("a locked chat waits at its own address and reveals its draft only after unlock", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const { setup } = await enrollLocalPasskey(page, baseURL!);
  await page.goto(new URL("/#chat", page.url()).toString());
  const composer = page.getByRole("combobox", { name: "Message Airship" });
  const message = "Local Device continuity check";
  const draft = "Unsent text belongs behind the passkey";
  const containsDraft = () => page.evaluate((marker) =>
    [localStorage, sessionStorage].some((store) => Object.values(store).some((value) => value.includes(marker))), draft);
  await composer.fill(message);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message.user").filter({ hasText: message })).toBeVisible();
  await expect(page.locator(".message.assistant").last()).toContainText("This demo can’t answer questions");
  await composer.fill(draft);
  // Let the encrypted workspace write settle before testing a cold reopen.
  await page.waitForTimeout(1_500);
  const address = page.url();
  expect(address).toMatch(/#chat\/[0-9a-f-]{36}$/u);
  expect(await containsDraft()).toBe(false);
  // Simulate a plaintext shadow left in this tab by an older build. It must
  // neither populate the temporary chat nor displace the encrypted version.
  await page.evaluate((text) => {
    sessionStorage.setItem("airship.chat-draft.v1." + location.hash.slice("#chat/".length),
      JSON.stringify({ prompt: text + " stale copy" }));
  }, draft);
  await page.reload();
  await expect(setup.getByRole("button", { name: "Unlock with passkey" })).toBeEnabled();
  await expect(page).toHaveURL(address);
  await expect(composer).not.toBeVisible();
  await expect(page.getByText(message, { exact: true })).not.toBeVisible();
  await expect(page.locator(".resume-report")).toHaveCount(0);
  expect(await containsDraft()).toBe(false);
  await setup.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(composer).toHaveValue(draft, { timeout: 30_000 });
  await expect(page.locator(".message.user").filter({ hasText: message })).toBeVisible();
  await expect(page).toHaveURL(address);
  await expect(page.locator(".resume-report")).toHaveCount(0);
  expect(await containsDraft()).toBe(false);
});

test("a passkey replaces local auto-open without taking away recovery", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const { setup, ready, recovery } = await enrollLocalPasskey(page, baseURL!);
  await page.reload();
  await expect(page.getByText(/Last Vault on this browser: Local Device/u)).toBeVisible();
  await expect(page.getByText("Vault locked", { exact: true })).toBeVisible();
  await expect(ready).not.toBeVisible();
  await expect(setup.getByRole("button", { name: "Create new" })).toHaveCount(0);
  await setup.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(ready).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(page.getByText("Vault locked", { exact: true })).toBeVisible();
  await setup.getByText("Recover an existing Vault").click();
  await setup.getByLabel("Local Device Vault recovery key").fill(recovery);
  await setup.getByRole("button", { name: "Recover and open" }).click();
  await expect(ready).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(setup.getByRole("button", { name: "Unlock with passkey" })).toBeEnabled();
  await expect(ready).not.toBeVisible();
});
