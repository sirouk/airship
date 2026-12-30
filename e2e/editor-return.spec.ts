import { expect, test, type Locator } from "@playwright/test";

function position(editor: Locator) {
  return editor.evaluate((field: HTMLTextAreaElement) => ({
    start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection,
    top: field.scrollTop, left: field.scrollLeft,
  }));
}

test("a draft returns to the selection and viewport left in that tab, including after leaving the editor", async ({ page }, info) => {
  const touch = Boolean(info.project.use.hasTouch);
  const activate = (target: Locator) => touch ? target.tap() : target.click();
  await page.goto("/#workspace");
  await activate(page.getByRole("treeitem", { name: /README\.md/u }).first());
  const first = page.getByRole("textbox", { name: "Edit README.md" });
  await expect(first).toBeVisible();
  const wrap = page.getByRole("button", { name: "Wrap", exact: true });
  if (await wrap.getAttribute("aria-pressed") === "true") await activate(wrap);
  const draft = "work in progress\n".repeat(65) + "x".repeat(300) + " anchor\n" + "next line\n".repeat(90);
  await first.fill(draft);
  await first.evaluate((field: HTMLTextAreaElement) => {
    const start = field.value.indexOf("anchor");
    field.setSelectionRange(start, start + 6, "backward");
    field.scrollTop = 1111;
    field.scrollLeft = 475;
  });
  const original = await position(first);
  expect(original.top).toBeGreaterThan(0);
  expect(original.left).toBeGreaterThan(0);

  const explorer = page.locator(".workbench-mobile-switch").getByRole("tab", { name: "Explorer" });
  if (await explorer.isVisible()) await activate(explorer);
  await activate(page.getByRole("treeitem", { name: /architecture\.md/u }).first());
  const second = page.getByRole("textbox", { name: "Edit architecture.md" });
  await expect(second).toBeVisible();
  await second.fill("second draft\n".repeat(140));
  await second.evaluate((field: HTMLTextAreaElement) => {
    field.setSelectionRange(413, 413);
    field.scrollTop = 303;
  });
  const other = await position(second);

  await activate(page.getByRole("tab", { name: /README\.md/u }));
  await expect(first).toHaveValue(draft);
  await expect.poll(() => position(first)).toEqual(original);
  await activate(page.getByRole("tab", { name: /architecture\.md/u }));
  await expect.poll(() => position(second)).toEqual(other);
  await page.evaluate(() => { location.hash = "#chat"; });
  await expect(second).toHaveCount(0);
  await page.evaluate(() => { location.hash = "#editor"; });
  await expect(second).toHaveValue("second draft\n".repeat(140));
  await expect.poll(() => position(second)).toEqual(other);
  await expect(second).not.toBeFocused();
  await activate(page.getByRole("tab", { name: /README\.md/u }));
  await expect.poll(() => position(first)).toEqual(original);
  await expect.poll(() => page.locator(".code-gutter").evaluate((el) => el.scrollTop)).toBe(original.top);
  await expect.poll(() => page.locator(".code-highlight").evaluate((el) => [el.scrollTop, el.scrollLeft])).toEqual([original.top, original.left]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a wrapped, saved tab resumes after the route remount but closing it releases its position", async ({ page }, info) => {
  const touch = Boolean(info.project.use.hasTouch);
  const activate = (target: Locator) => touch ? target.tap() : target.click();
  await page.goto("/#workspace");
  const open = page.getByRole("treeitem", { name: /README\.md/u }).first();
  await activate(open);
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  const wrap = page.getByRole("button", { name: "Wrap", exact: true });
  if (await wrap.getAttribute("aria-pressed") !== "true") await activate(wrap);
  const source = ("long wrapped line ".repeat(11) + "\n").repeat(80);
  await editor.fill(source);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".workbench-notice")).toContainText("Saved README.md");
  await editor.evaluate((field: HTMLTextAreaElement) => {
    field.setSelectionRange(894, 905, "forward");
    field.scrollTop = 700;
  });
  const saved = await position(editor);
  expect(saved.top).toBeGreaterThan(0);
  await page.evaluate(() => { location.hash = "#chat"; });
  await expect(editor).toHaveCount(0);
  await page.evaluate(() => { location.hash = "#workspace"; });
  await expect(open).toBeVisible();
  const returnToEditor = page.locator(".workbench-mobile-switch").getByRole("tab", { name: /Editor/u });
  if (await returnToEditor.isVisible()) await activate(returnToEditor);
  await expect(editor).toHaveValue(source);
  await expect.poll(() => position(editor)).toEqual(saved);
  await expect.poll(() => page.locator(".code-gutter").evaluate((el) => el.scrollTop)).toBe(saved.top);
  await activate(page.getByRole("button", { name: "Close README.md" }));
  await expect(editor).toHaveCount(0);
  await activate(open);
  await expect(editor).toHaveValue(source);
  await expect.poll(() => position(editor)).toMatchObject({ start: 0, end: 0, top: 0, left: 0 });
});
