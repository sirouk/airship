import { expect, test } from "@playwright/test";

// The real setup screen briefly shows a one-time recovery key.
test.use({ screenshot: "off", trace: "off", video: "off" });

test("a Local Device conversation actually leaves when its delete is confirmed", async ({ page }) => {
  await page.goto("/#vault");
  await page.getByRole("button", { name: "Vault storage provider" }).click();
  await page.getByRole("option", { name: "Local Device", exact: true }).click();

  const setup = page.locator(".local-device-vault");
  await setup.getByRole("button", { name: "Create new" }).click();
  await setup.getByRole("button", { name: "I wrote it down by hand" }).click();
  await setup.getByRole("checkbox", { name: /I saved this recovery key outside Airship/u }).click();
  await expect(setup.getByLabel("One-time Local Device recovery key")).toHaveCount(0);
  await setup.getByRole("button", { name: "Create encrypted Vault" }).click();
  const vault = page.locator(".vault-view__state");
  await expect(vault).toHaveAttribute("data-state", "adopted", { timeout: 20_000 });

  // A local command writes a real journal turn without a model, lab mode or a provider.
  await page.goto("/#chat");
  await page.getByRole("combobox", { name: "Message Airship" }).fill("/ls");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message.assistant").last()).toContainText("README.md", { timeout: 15_000 });

  // Chat replays the local-command events; the library transcript intentionally
  // excludes tool payloads. A transient preview cannot satisfy this assertion.
  await page.reload();
  await expect(page.locator(".message.user")).toContainText("/ls", { timeout: 20_000 });
  await expect(page.locator(".message.assistant").last()).toContainText("README.md");
  await page.goto("/#sessions");
  const journal = page.getByRole("button", { name: /^Current journal adapter\. Encrypted · this device\./u });
  await expect(journal).toBeVisible();
  const list = page.getByRole("list", { name: "Available conversations" });
  const rows = list.locator(".session-library-card");
  await expect(rows).toHaveCount(1, { timeout: 20_000 });
  await rows.click();
  const id = await list.getByRole("listitem").getAttribute("data-session-id");
  expect(id).toBeTruthy();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete this conversation?" });
  await expect(dialog).toContainText(id!.slice(-8));
  await dialog.getByRole("button", { name: "Delete conversation", exact: true }).click();

  await expect(page.getByText(/^Deleted .+\. Its transcript and events were removed from this journal\.$/u))
    .toBeVisible({ timeout: 15_000 });
  await expect(rows).toHaveCount(0);
  await expect(page.getByText("No conversations yet")).toBeVisible();

  // Bootstrapping an empty Vault creates a fresh conversation with the same
  // default title. Check identity and replay, not that title or a zero count.
  await page.reload();
  await expect(journal).toBeVisible({ timeout: 20_000 });
  await expect(rows).toHaveCount(1);
  await expect(list.getByRole("listitem")).toHaveAttribute("data-session-id", /.+/u);
  await expect(list.getByRole("listitem")).not.toHaveAttribute("data-session-id", id!);
  await page.goto("/#chat");
  await expect(page.getByRole("combobox", { name: "Message Airship" })).toBeEnabled();
  await expect(page.locator(".message.user")).toHaveCount(0);
});
