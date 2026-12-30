import { expect, test } from "@playwright/test";

test("small screens lead with actual matches and keep the conversation list readable", async ({ page, hasTouch }) => {
  if (hasTouch) await page.setViewportSize({ width: 320, height: 600 });
  await page.goto("/#profiles");
  const input = page.locator(".profile-editor").getByRole("textbox", { name: "Name" });
  await expect(input).toBeVisible();
  if (hasTouch) expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await page.goto("/#memory");
  const results = page.locator("#memory-results");
  await expect(results.locator(".memory-scopes > span")).toHaveCount(3);
  const lanes = results.locator(".memory-result-lane");
  await expect(lanes).toHaveCount(0);
  const graph = page.getByRole("button", { name: "Relationships graph" });
  const index = page.getByRole("button", { name: "Index", exact: true });
  await expect(graph).toBeInViewport();
  await expect(index).toBeInViewport();
  const query = page.getByRole("searchbox", { name: "Search every memory surface" });
  await query.fill("browser");
  await expect(lanes.first().locator(".memory-hit").first()).toBeVisible();
  await expect(lanes).toHaveCount(3);
  await expect(results.getByRole("button", { name: /Open in editor/u }).first()).toBeInViewport();
  await graph.press("Enter");
  await expect(page.locator("#memory-relationships > summary")).toBeFocused();
  await expect(page.getByText("Graph matches for “browser”", { exact: true })).toBeInViewport();
  await page.locator(".memory-graph-stats summary").click();
  await expect(page.getByRole("group", { name: "Relationship graph statistics" })).toBeVisible();
  await index.click();
  await expect(page.locator("#memory-index > summary")).toBeFocused();
  await expect(page.getByRole("status", { name: "Shared Memory query in the workspace index" })).toContainText("Following “browser”");
  await expect(query).toHaveValue("browser");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.goto("/#sessions");
  const search = page.getByRole("searchbox", { name: "Search titles, models and profiles" });
  await expect(search).toBeVisible();
  expect(await search.evaluate((node: HTMLInputElement) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = getComputedStyle(node).font;
    return ctx.measureText(node.placeholder).width <= node.clientWidth;
  })).toBe(true);
  const first = page.locator(".session-library-row").first();
  for (const selector of [".session-library-card-top strong", ".session-library-card-model"]) {
    const label = first.locator(selector);
    await expect(label).toBeVisible();
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await first.getByRole("checkbox").click();
  expect((await page.locator(".session-library-bulk").getByRole("button", { name: "Pin", exact: true }).boundingBox())!.width)
    .toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
