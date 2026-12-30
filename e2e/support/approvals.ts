import { expect, type Page } from "@playwright/test";

/** Exercise a write decision on this chat, independent of the profile default. */
export async function selectAskFirst(page: Page): Promise<void> {
  const picker = page.getByRole("button", { name: "Conversation approval policy" });
  await picker.click();
  await page.getByRole("listbox", { name: "Conversation approval policy" })
    .getByRole("option", { name: "Ask First", exact: true }).click();
  await expect(picker).toContainText("Ask First");
}
