import { expect, test, type Locator, type Page } from "@playwright/test";

// Hold a real Chromium touch contact until the menu appears, then release it.
// A tap synthesized on release must not open the file or toggle its folder.
async function pressMenu(page: Page, target: Locator, touch: boolean, atBottom = false) {
  await target.scrollIntoViewIfNeeded();
  const bounds = (await target.boundingBox())!;
  const x = bounds.width / 2;
  const y = atBottom ? bounds.height - 12 : bounds.height / 2;
  const menu = page.getByRole("menu");
  if (touch && page.context().browser()?.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: bounds.x + x, y: bounds.y + y }] });
      await expect(menu).toBeVisible();
    } finally {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    }
  } else if (touch) {
    // Playwright has no sustained touch API on WebKit/Firefox. Exercise the
    // pointer timer and release path without mislabelling this as a native tap.
    const contact = { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: bounds.x + x, clientY: bounds.y + y };
    await target.dispatchEvent("pointerdown", contact);
    await expect(menu).toBeVisible();
    await target.dispatchEvent("pointerup", contact);
    await target.dispatchEvent("mousedown", { detail: 1 });
    await target.dispatchEvent("click", { detail: 1 });
  } else await target.click({ button: "right", position: { x, y } });
  await expect(menu).toBeInViewport();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { async writeText(text: string) {
      if (document.body.dataset.denyCopy) throw new DOMException("Denied", "NotAllowedError");
      document.body.dataset.clipboard = text;
    } },
  }));
  await page.addInitScript(() => localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
    mode: "dark", typeScale: "default", density: "comfortable", corners: "subtle", bodyFont: "system-sans",
    vaultBackend: "ephemeral", approvalMode: "full-access",
  })));
});

test("workspace root, folder, file and document menus keep the selected draft and open the correct path", async ({ page, hasTouch }) => {
  await page.goto("/#workspace");
  const tree = page.getByRole("tree", { name: "Workspace files" });
  const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const docs = page.getByRole("treeitem", { name: "docs", exact: true });
  await expect(docs).toBeVisible();
  await pressMenu(page, docs, hasTouch);
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  await item("Collapse").click();
  await expect(docs).toHaveAttribute("aria-expanded", "false");
  await docs.press("Shift+F10");
  await item("Expand").press("Enter");
  const readme = page.getByRole("treeitem", { name: /README\.md/u });
  await pressMenu(page, readme, hasTouch);
  await expect(page.getByRole("textbox", { name: "Edit README.md" })).toBeHidden();
  await item("Copy path").click();
  await expect(page.locator("body")).toHaveAttribute("data-clipboard", "/workspace/README.md");
  await expect(readme).toBeFocused();
  await readme.press("Shift+F10");
  await item("Open preview").click();
  const tab = page.getByRole("tab", { name: /README\.md/u });
  await pressMenu(page, tab, hasTouch);
  await item("Keep open").click();
  await expect(tab).not.toHaveAccessibleName(/Preview/u);
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  await editor.fill("keep this draft");
  await page.evaluate(() => { document.body.dataset.denyCopy = "yes"; });
  await tab.press("Shift+F10");
  await item("Copy path").press("Enter");
  await expect(page.locator(".workbench-notice")).toContainText("Nothing was copied");
  await expect(editor).toHaveValue("keep this draft");
  await tab.press("Shift+F10");
  await item("Close").press("Enter");
  const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(editor).toHaveValue("keep this draft");
  await pressMenu(page, tab, hasTouch);
  await item("Reveal in Explorer").click();
  await expect(tree).toBeVisible();
  await expect(readme).toBeFocused();
  await expect(readme).toBeInViewport();
  // In a short Explorer the last 12px belong to a file, not empty space.
  // Exercise the equivalent root trigger without long-pressing that file.
  const freeSpace = await tree.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 12) === el;
  });
  const root = freeSpace ? tree : page.getByRole("button", { name: "New file", exact: true });
  await pressMenu(page, root, hasTouch, freeSpace);
  await expect(item("Delete…")).toHaveCount(0);
  await item("New file…").click();
  const create = page.getByRole("dialog", { name: "New file" });
  await create.getByRole("textbox").fill("menu-note.txt");
  await create.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator(".workbench-notice")).toContainText("Created menu-note.txt");
  await tab.click();
  await expect(editor).toHaveValue("keep this draft");
});

test("source actions save, stage, unstage, and keep a history diff without losing confirmation", async ({ page, hasTouch }) => {
  await page.goto("/#workspace");
  const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
  await page.getByRole("treeitem", { name: /README\.md/u }).click();
  await page.getByRole("textbox", { name: "Edit README.md" }).fill("context-menu change");
  await page.getByRole("tab", { name: /README\.md/u }).press("Shift+F10");
  await item("Save").press("Enter");
  await expect(page.locator(".workbench-notice")).toContainText("Saved README.md");
  await page.getByRole("tab", { name: /Source Control/u }).click();
  const working = page.getByRole("button", { name: /^README\.md · Working/u });
  await pressMenu(page, working, hasTouch);
  await item("Copy repository path").click();
  await expect(page.locator("body")).toHaveAttribute("data-clipboard", "README.md");
  await working.press("Shift+F10");
  await expect(item("Open working file")).toBeEnabled();
  await item("Stage").click();
  await page.getByRole("dialog", { name: /Allow git_stage once/u }).getByRole("button", { name: "Allow once" }).click();
  const staged = page.getByRole("button", { name: /^README\.md · Staged/u });
  await staged.press("Shift+F10");
  await item("Unstage").press("Enter");
  await page.getByRole("dialog", { name: /Allow git_unstage once/u }).getByRole("button", { name: "Allow once" }).click();
  await pressMenu(page, working, hasTouch);
  await item("Discard changes…").click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(working).toBeVisible();
  const commit = page.locator(".scm-history-row > button").first();
  await pressMenu(page, commit, hasTouch);
  await item("Copy commit ID").click();
  const revision = await page.locator("body").getAttribute("data-clipboard");
  expect(revision).toMatch(/^[0-9a-f]{40,64}$/u);
  expect(revision!.slice(0, 12)).toBe(await commit.locator(".scm-history-row__oid").textContent());
  await commit.press("Shift+F10");
  await item("Open and keep").click();
  const diff = page.locator('.editor-tabs [data-active="true"][data-preview="false"] [role=tab]');
  await expect(diff).toHaveAccessibleName(/Commit diff/u);
  await pressMenu(page, diff, hasTouch);
  await item("Close").click();
  await expect(page.getByRole("textbox", { name: "Edit README.md" })).toHaveValue("context-menu change");
});

test("a status diff opens its working file without overwriting the live draft", async ({ page, hasTouch }) => {
  await page.goto("/#workspace");
  await page.getByRole("treeitem", { name: /README\.md/u }).click();
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  await editor.fill("saved change");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".workbench-notice")).toContainText("Saved README.md");
  await editor.fill("unsaved change");
  await page.getByRole("tab", { name: /Source Control/u }).click();
  await page.getByRole("button", { name: /^README\.md · Working/u }).click();
  const diff = page.locator('.editor-tabs [data-active="true"] [role=tab]');
  await expect(diff).toHaveAccessibleName(/diff/iu);
  await pressMenu(page, diff, hasTouch);
  await page.getByRole("menuitem", { name: "Open working file", exact: true }).click();
  await expect(editor).toHaveValue("unsaved change");
  await expect(editor).toBeVisible();
});

test("memory result menus follow the indexed line to the live draft and open relationships", async ({ page, hasTouch }) => {
  await page.goto("/#workspace");
  await page.getByRole("treeitem", { name: /README\.md/u }).click();
  const editor = page.getByRole("textbox", { name: "Edit README.md" });
  const file = "Head\nconst auroraToken = 9;\n";
  await editor.fill(file);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".workbench-notice")).toContainText("Saved README.md");
  await editor.fill("unsaved\n" + file);
  await page.evaluate(() => { location.hash = "#memory"; });
  await page.getByRole("searchbox", { name: "Search every memory surface" }).fill("auroraToken");
  const row = page.locator('#memory-results .memory-hit[data-source-line="2"]').first();
  const jump = row.getByRole("button", { name: "Open in editor" });
  await expect(jump).toBeVisible();
  await pressMenu(page, hasTouch ? jump : row.locator("mark"), hasTouch);
  await page.getByRole("menuitem", { name: "Copy path and line" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-clipboard", "/workspace/README.md:2");
  await jump.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Browse relationships" }).click();
  await expect(page.locator(".memory-detail").getByRole("button", { name: "Open in editor · line 2" })).toBeVisible();
  await jump.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Open in editor · line 2" }).press("Enter");
  await expect(editor).toHaveValue("unsaved\n" + file);
  await expect(page.locator(".workbench-notice")).toContainText("README.md:3 · Unsaved edits preserved");
  await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe("auroraToken");
});

test("conversation hits retain native text selection and use the same cited event and source", async ({ page, hasTouch }) => {
  await page.goto("/#chat");
  await page.getByRole("combobox", { name: "Message Airship" }).fill("hello");
  await page.getByRole("button", { name: "Send message" }).click();
  const message = page.locator('[data-transcript-card][data-message-role="user"]').first();
  await expect(message).toContainText("hello");
  await page.evaluate(() => { location.hash = "#memory"; });
  await page.getByRole("searchbox", { name: "Search every memory surface" }).fill("hello");
  const open = page.getByRole("button", { name: "Open this conversation" });
  const hit = page.locator("#memory-results .memory-hit").filter({ has: open }).filter({ hasText: /hello/u }).first();
  const text = hit.locator(".memory-hit__text");
  expect(await text.evaluate((element) => {
    const selection = window.getSelection()!;
    selection.selectAllChildren(element);
    const native = element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    return native;
  })).toBe(true);
  await pressMenu(page, hasTouch ? hit.locator(".memory-hit__open") : text, hasTouch);
  await page.getByRole("menuitem", { name: "Copy text", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-clipboard", await text.innerText());
  await hit.locator(".memory-hit__open").press("Shift+F10");
  await page.getByRole("menuitem", { name: "Copy citation" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-clipboard", /hello[\s\S]*conversation [\s\S]*event /u);
  await hit.locator(".memory-hit__open").press("Shift+F10");
  await page.getByRole("menuitem", { name: "Open this conversation" }).press("Enter");
  const cited = await page.locator("body").getAttribute("data-clipboard");
  const conversation = cited?.match(/conversation ([\da-f-]+) · event /u)?.[1];
  expect(conversation).toBeTruthy();
  await expect.poll(() => new URL(page.url()).hash).toBe("#chat/" + conversation);
  await expect(message).toContainText("hello");
});

test("terminal context rename and close target the right session", async ({ page, hasTouch }) => {
  // No shell or network required to exercise the actual session manager.
  await page.context().route(/\/(?:src\/execution\/node-webcontainer-pack\.ts|assets\/node-webcontainer-pack-[\w-]+\.js)(?:\?.*)?$/u,
    (route) => route.fulfill({ contentType: "application/javascript", body:
      `export const getNodeWebContainerHostGeneration = () => 1;
      export const subscribeNodeWebContainerLifecycle = () => () => {};
      export const activateNodeWebContainerHost = async () => ({
        fs: { async rm(){}, async mkdir(){} },
        async mount(tree) { this.tree = tree }, async export() { return this.tree },
        async spawn() {
          let finish, stream;
          const exit = new Promise(resolve => { finish = resolve });
          const output = new ReadableStream({ start(controller) { stream = controller } });
          return { input: new WritableStream(), output, exit, resize(){}, kill(){ stream.close(); finish(0); } };
        }
      });` }));
  await page.goto("/#terminal");
  const tabs = page.getByRole("tablist", { name: "Terminal tabs" }).getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await pressMenu(page, tabs.first(), hasTouch);
  await expect(page.getByRole("menuitem", { name: "Close others" })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const name = page.getByRole("textbox", { name: "Rename Terminal 1" });
  await name.fill("Review");
  await name.press("Enter");
  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  await expect(tabs).toHaveCount(2);
  await pressMenu(page, tabs.first(), hasTouch);
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const editing = page.getByRole("textbox", { name: "Rename Review" });
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await editing.fill("Not saved");
  await editing.press("Escape");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAccessibleName(/Review/u);
  await page.getByRole("button", { name: "Rename Review" }).click();
  await editing.fill("Review 2");
  await editing.blur();
  await expect(tabs.first()).toHaveAccessibleName(/Review 2/u);
  await tabs.nth(1).click();
  await tabs.first().click({ button: "middle" });
  const confirmation = page.getByRole("dialog", { name: /^Close /u });
  await expect(confirmation).toContainText("ends the process");
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(tabs).toHaveCount(2);
  await pressMenu(page, tabs.first(), hasTouch);
  await page.getByRole("menuitem", { name: "Close others" }).click();
  await page.getByRole("dialog", { name: /Keep only Review 2/ }).getByRole("button", { name: "Cancel" }).click();
  await expect(tabs).toHaveCount(2);
  await tabs.nth(1).press("Shift+F10");
  await page.getByRole("menuitem", { name: "Close", exact: true }).press("Enter");
  await expect(tabs).toHaveCount(2);
  await confirmation.getByRole("button", { name: "Close terminal", exact: true }).click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAccessibleName(/Review 2/u);
  await expect(tabs.first()).toBeFocused();
});
