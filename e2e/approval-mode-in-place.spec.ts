import { expect, test } from "@playwright/test";
import { selectAskFirst } from "./support/approvals";
import { waitForShellSettled } from "./support/settled";

/*
 * A name on the old behavior that had to die: changing the approval policy
 * minted a new pinned conversation — the mode control forked the reader's
 * thread as a side effect of a switch that reads as in-flight. Now one durable
 * journal event beside the manifest pin changes the mode in place, on the
 * conversation already open, and the next call is governed by it.
 */
test("switching the approval policy acts on the same thread, and only it", async ({ page }) => {
  await page.goto("/#chat", { waitUntil: "domcontentloaded" });

  const composer = page.getByRole("combobox", { name: "Message Airship" });
  await composer.click();
  await composer.fill("/ls");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".transcript")).toContainText("README.md", { timeout: 20_000 });
  await selectAskFirst(page);
  await expect(page.locator(".transcript")).not.toHaveText(/new pinned conversation/u);

  const hashBefore = page.url();
  const trigger = page.locator(".composer-approval-select .menu-select-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
  await page.getByRole("option", { name: /Auto Approve/u }).click();

  // The status line says exactly what happened, in plain language, where the
  // person is looking. Mobile clips the element's line, so compare the full
  // text content rather than the rendered bounding box.
  const runtimeLine = page.locator(".runtime-line__text").first();
  await expect(runtimeLine).toContainText("Approval policy changed to Auto Approve for this conversation.", { timeout: 15_000 });
  await expect(runtimeLine).toContainText("The profile default for new conversations is unchanged.");

  // Same thread: the route did not move and no new conversation was minted.
  expect(page.url()).toBe(hashBefore);
  await expect(page.locator(".transcript")).not.toHaveText(/new pinned conversation/u);

  // The control itself now reflects the new mode — the next call is framed
  // by what the person sees, so what the person sees must be the new mode.
  await expect(page.locator(".composer-approval-select .menu-select-value")).toContainText(/Auto Approve/u);

  await page.goto("/#sessions", { waitUntil: "domcontentloaded" });
  const library = page.locator(".session-library-view");
  await expect(library).toBeVisible({ timeout: 15_000 });
  // One thread, not two. "Library grew by one pinned clone" was the old way.
  const conversationRows = library.locator(".session-library-row");
  await expect(conversationRows).toHaveCount(1, { timeout: 15_000 });
  await expect(conversationRows.first()).not.toContainText("· Auto Approve");
});

for (const mode of ["Auto Approve", "Full Access"]) {
  test(`decision menu confirms ${mode} in this chat only`, async ({ page }) => {
    await page.goto("/#chat");
    await waitForShellSettled(page);
    await selectAskFirst(page);
    const picker = page.locator(".composer-approval-select .menu-select-trigger");
    const send = async (input: string) => {
      await page.getByRole("combobox", { name: "Message Airship" }).fill(input);
      await page.getByRole("button", { name: "Send message" }).click();
    };
    const original = page.url();
    await send("/write note.txt hello");
    const dialog = page.getByRole("dialog", { name: /Allow write_file/ });
    const toggle = dialog.getByRole("button", { name: "Approval options for this chat" });
    await expect(dialog.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
    await toggle.press("ArrowDown");
    await expect(dialog.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await toggle.click();
    await dialog.getByRole("option", { name: mode, exact: true }).click();
    await expect(picker).toContainText("Ask First");
    await expect(dialog.getByRole("status")).toContainText(mode);
    await dialog.getByRole("button", { name: "Allow & set" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(picker).toContainText(mode);
    await expect(page.locator(".transcript")).toContainText("Local result");
    expect(page.url()).toBe(original);
    await send("/read note.txt");
    await expect(page.locator(".transcript")).toContainText("hello");
    await send("/write second.txt ok");
    if (mode === "Full Access") {
      await expect(page.getByText("Local result · excluded from model context")).toHaveCount(3);
    } else {
      await expect(dialog).toBeVisible();
      await toggle.click();
      await expect(dialog.getByRole("option", { name: "Auto Approve", exact: true })).toBeDisabled();
      await dialog.getByRole("option", { name: "Full Access", exact: true }).click();
      await dialog.getByRole("button", { name: "Deny" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(picker).toContainText("Auto Approve");
    }
    await expect(page.locator(".transcript")).not.toContainText("invalid journal");
  });
}
