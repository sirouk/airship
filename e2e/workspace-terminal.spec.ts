import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { setProfilePresentationDensity } from "./support/density";

async function openEphemeralTerminal(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
    mode: "dark",
    typeScale: "default",
    density: "comfortable",
    corners: "subtle",
    bodyFont: "system-sans",
    vaultBackend: "ephemeral",
    approvalMode: "full-access",
  })));
  await page.goto("/#terminal");
  // Balanced shows the setup strip’s process, metadata and profile details.
  await setProfilePresentationDensity(page, "Balanced");
  await page.goto("/#terminal");
  await expect(page.getByRole("heading", { name: "Terminal", level: 1 })).toBeVisible();
  const setup = page.locator("details.terminal-route__setup");
  const boundary = page.getByText("This is not your device shell", { exact: false });
  if (await setup.locator("summary").isVisible()) {
    await expect(setup.locator("summary")).toContainText("airship-sh and Node.js");
    await setup.locator("summary").click();
    await expect(boundary).toBeVisible();
    await expect(boundary).toContainText("Node.js · WebContainer · jsh");
    await setup.locator("summary").click();
    await expect(boundary).toBeHidden();
  } else {
    await expect(boundary).toBeVisible();
  }
}

async function useRecordingPty(page: Page) {
  // Substitute only the process boundary. Keep the actual manager, xterm,
  // route, focus behavior and touch targets under test, without a live shell.
  // The installed build loads the chunk through a service worker, whose
  // requests belong to the browser context rather than the page.
  await page.context().route(/\/(?:src\/execution\/node-webcontainer-pack\.ts|assets\/node-webcontainer-pack-[\w-]+\.js)(?:\?.*)?$/u, (route) => route.fulfill({
    contentType: "application/javascript",
    body: `
      window.testPtyInput = [];
      export const getNodeWebContainerHostGeneration = () => 1;
      export const subscribeNodeWebContainerLifecycle = () => () => {};
      export const activateNodeWebContainerHost = async () => ({
        fs: { async rm() {}, async mkdir() {} },
        async mount(tree) { this.tree = tree; },
        async export() { return this.tree; },
        async spawn() {
          return {
            input: new WritableStream({ write(value) { window.testPtyInput.push(value); } }),
            output: new ReadableStream(), exit: new Promise(() => {}), resize() {}, kill() {},
          };
        }
      });`,
  }));
}

test("workspace shell executes on device when Node cannot boot, and survives a failed retry", async ({ page }) => {
  // Exercise the real WebContainer preflight. Blocking the chunk itself
  // would prevent the installed app's service worker from caching the shell.
  await page.addInitScript(() => { Object.defineProperty(globalThis, "SharedArrayBuffer", { value: undefined, configurable: true }); });
  await page.goto("/#terminal");
  const command = page.getByRole("textbox", { name: "Workspace command" });
  const output = page.getByRole("region", { name: "Workspace shell" }).getByRole("log");
  const submit = async (value: string) => {
    await command.fill(value);
    await command.press("Enter");
  };
  await submit("cd docs");
  await expect(page.locator(".workspace-sh label")).toHaveText("/workspace/docs $");
  await submit("echo $((6*7)) > answer.txt");
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await submit("cat answer.txt");
  await expect(output).toContainText("42");
  await submit("git help");
  await expect(output).toContainText("git status");
  expect(await output.evaluate(el => el.closest("section")!.scrollWidth <= el.closest("section")!.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "Restart Node", exact: true }).click();
  await expect(command).toBeVisible();
  await expect(output).toContainText("42");
  await page.evaluate(() => { location.hash = "editor"; });
  await expect(page.getByText("answer.txt", { exact: true }).first()).toBeVisible();
});

test("sh opens with the command field visible on a short phone", async ({ page, isMobile }) => {
  test.skip(!isMobile, "touch layout");
  await page.addInitScript(() => Object.defineProperty(globalThis, "SharedArrayBuffer", { value: undefined, configurable: true }));
  for (const [width, height] of [[844, 390], [743, 437], [320, 552]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/#terminal");
    await page.reload();
    const command = page.getByRole("textbox", { name: "Workspace command" });
    await expect(command).toBeInViewport({ ratio: 0.95 });
    await expect(page.getByRole("button", { name: "Run", exact: true })).toBeInViewport({ ratio: 0.95 });
    await expect(command).not.toBeFocused();
  }
});

test("New here keeps its hit target throughout a new terminal's startup", async ({ page }) => {
  await useRecordingPty(page);
  await page.goto("/#terminal");
  const bar = page.locator(".terminal-panel__bar");
  await expect(bar.locator("strong")).toHaveText("Running");
  const target = bar.getByRole("button", { name: "New terminal at current directory" });
  // Sample each rendered state, including Idle before the first PTY resize.
  // Looking only at the final Running state misses a one-frame misdirected tap.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const button = document.querySelector('[aria-label="New terminal at current directory"]');
      if (!button) return;
      const { x, y, width, height } = button.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      if (hit && !button.contains(hit)) document.body.dataset.obscured = hit.tagName;
      const position = Math.round(x + width / 2);
      const initial = document.body.dataset.newHere;
      if (!initial) document.body.dataset.newHere = String(position);
      else if (Math.abs(position - Number(initial)) > width / 2) document.body.dataset.moved = String(position);
    });
    observer.observe(document.querySelector(".terminal-workbench")!, { childList: true, subtree: true, characterData: true });
  });
  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Running Terminal 2" })).toBeVisible();
  await expect(target).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-new-here", /\d+/);
  await expect(page.locator("body")).not.toHaveAttribute("data-moved");
  await expect(page.locator("body")).not.toHaveAttribute("data-obscured");
});

test("terminal shortcuts and native paste deliver input once to the active PTY", async ({ page }, testInfo) => {
  await useRecordingPty(page);
  await page.goto("/#terminal");
  await expect(page.locator(".terminal-panel__bar strong")).toHaveText("Running");
  const keys = page.getByRole("group", { name: "Terminal shortcuts" });
  const input = page.getByRole("textbox", { name: "Terminal input" });
  const expected: string[] = [];
  if (testInfo.project.name === "mobile-chromium") {
    for (const name of ["Escape", "Tab", "Left arrow", "Up arrow", "Down arrow", "Right arrow", "Ctrl+C · interrupt"]) {
      const key = keys.getByRole("button", { name, exact: true });
      const bounds = await key.boundingBox();
      expect(Math.min(bounds!.width, bounds!.height)).toBeGreaterThanOrEqual(44);
      await key.tap();
      await expect(input).toBeFocused();
    }
    expected.push("\x1b", "\t", "\x1b[D", "\x1b[A", "\x1b[B", "\x1b[C", "\x03");
  } else {
    await expect(keys).not.toBeVisible();
    await input.focus();
    await page.keyboard.press("Control+c");
    expected.push("\x03");
  }
  await input.evaluate((textarea) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "sample text");
    textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  expected.push("sample text");
  await expect.poll(() => page.evaluate(() => (window as typeof window & { testPtyInput: string[] }).testPtyInput)).toEqual(expected);
});

test("the integrated terminal keeps an edit and caret through keyboard and touch round trips", async ({ page, isMobile }) => {
  await useRecordingPty(page);
  await page.goto("/#editor");
  await page.getByRole("treeitem", { name: /README/u }).click();
  const code = page.getByRole("textbox", { name: "Edit README.md" });
  await code.fill("unsaved workspace edit");
  await code.evaluate((textarea: HTMLTextAreaElement) => textarea.setSelectionRange(2, 7));
  const dock = page.getByRole("region", { name: "Workspace terminal dock" });
  const toggle = dock.getByRole("button", { name: /Terminal WebContainer/u });
  await code.press("Control+Backquote");
  await expect(dock.locator(".terminal-panel__bar strong")).toHaveText("Running");
  const input = dock.getByRole("textbox", { name: "Terminal input" });
  await expect(input).toBeFocused();
  await page.keyboard.type("pwd");
  await page.keyboard.press("Control+Backquote");
  await expect(code).toBeFocused();
  await expect(code).toHaveValue("unsaved workspace edit");
  expect(await code.evaluate((textarea: HTMLTextAreaElement) => [textarea.selectionStart, textarea.selectionEnd])).toEqual([2, 7]);
  await expect.poll(() => page.evaluate(() => (window as typeof window & { testPtyInput: string[] }).testPtyInput.join(""))).toBe("pwd");

  if (isMobile) {
    for (const [width, height] of [[320, 568], [390, 844], [932, 430]]) {
      await page.setViewportSize({ width, height });
      await toggle.tap();
      await expect(code).toBeHidden();
      await expect(dock.getByRole("button", { name: "Escape" })).toBeInViewport({ ratio: 1 });
      await expect(dock.locator(".terminal-emulator")).toBeInViewport({ ratio: 1 });
      for (const button of await dock.locator(".terminal-panel__bar button, .terminal-touch-keys button").all()) {
        const bounds = await button.boundingBox();
        expect(Math.min(bounds!.width, bounds!.height)).toBeGreaterThanOrEqual(44);
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      await dock.getByRole("button", { name: "Back to workspace" }).tap();
      await expect(code).toBeVisible();
      await expect(code).toHaveValue("unsaved workspace edit");
    }
  } else {
    await toggle.click();
    const separator = dock.getByRole("separator", { name: "Terminal dock height" });
    await expect(separator).toBeVisible();
    await separator.press("ArrowUp");
    const height = await separator.getAttribute("aria-valuenow");
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 540, height: 600 });
    await expect(separator).toHaveCount(0);
    await expect(dock.getByRole("button", { name: "Back to workspace" })).toBeVisible();
    await page.setViewportSize(size);
    await expect(separator).toHaveAttribute("aria-valuenow", height!);
    await expect(code).toBeVisible();
    await expect(dock.getByRole("tab")).toHaveCount(1);
  }
  await code.press("Control+s");
  await expect(page.locator(".editor-strip")).toContainText("Unchanged");
  await page.getByRole("tab", { name: /Source Control/u }).click();
  await page.getByRole("button", { name: /README\.md · Working modified/u }).click();
  await expect(page.getByRole("region", { name: "Working diff README.md" })).toContainText("unsaved workspace edit");
  await expect(page).toHaveURL(/#editor$/u);
});

test("desktop terminal manages page-local tabs without claiming host Bash", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "desktop terminal contract");
  await openEphemeralTerminal(page);

  const tabs = page.getByRole("tablist", { name: "Terminal tabs" });
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await expect(tabs.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Interactive process · this page")).toBeVisible();
  await expect(page.getByText("Metadata · Ephemeral · content not saved")).toBeVisible();
  await expect(page.getByText("Shared Git", { exact: true })).toHaveCount(0);

  await expect(tabs.getByRole("button")).toHaveCount(0);
  await page.getByRole("button", { name: /Rename Terminal 1/ }).click();
  const name = page.getByRole("textbox", { name: "Rename Terminal 1" });
  await name.fill("Build console");
  await name.press("Enter");
  await expect(tabs.getByRole("tab").first()).toBeFocused();
  await expect(tabs.getByRole("tab", { name: /Build console/ })).toBeVisible();

  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(tabs.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".terminal-emulator .xterm")).toBeVisible();
  await page.getByRole("button", { name: "New terminal at current directory" }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(3);
  await expect(page.getByText(/Input history · \d+/)).toBeVisible();
  await expect(page.getByText(/Audit lineage · \d+/)).toBeVisible();

  // `role="tab"` obliges the widget contract, not just the styling: ←/→ and
  // Home/End move selection *and* focus, and exactly one tab is in the tab
  // order. Without it a keyboard user reaches this strip and cannot leave the
  // tab they landed on, which is the whole defect the role was hiding.
  const tab = tabs.getByRole("tab");
  await tab.nth(2).focus();
  await expect(tab.nth(2)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tab.nth(1)).toBeFocused();
  await expect(tab.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(tab.nth(2)).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Home");
  await expect(tab.nth(0)).toBeFocused();
  await expect(tab.nth(0)).toHaveAttribute("aria-selected", "true");
  // One entry point, not one stop per tab: the roving tabindex the role means.
  await expect(tab.nth(0)).toHaveAttribute("tabindex", "0");
  await expect(tab.nth(1)).toHaveAttribute("tabindex", "-1");
  await expect(tab.nth(2)).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("End");
  await expect(tab.nth(2)).toBeFocused();
  await expect(tab.nth(2)).toHaveAttribute("aria-selected", "true");
  // A key the strip does not own is left alone rather than swallowed, so the
  // strip is not a keyboard trap.
  await page.keyboard.press("Tab");
  await expect(tab.nth(2)).not.toBeFocused();

  // Ending a live process is confirmed the same way deleting a file is, so the
  // tab count may not move until the modal's own verb is pressed.
  await page.getByRole("button", { name: "Close terminal tab" }).click();
  const closeConfirm = page.getByRole("dialog", { name: /^Close / });
  await expect(closeConfirm).toContainText("ends the process running in");
  await expect(tabs.getByRole("tab")).toHaveCount(3);
  await closeConfirm.getByRole("button", { name: "Close terminal", exact: true }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(tabs.getByRole("tab").nth(1)).toBeFocused();
  await expect(page.locator(".terminal-route__footer")).toContainText("Recent activity stays in this page until reload");
  await page.screenshot({ path: testInfo.outputPath("workspace-terminal-desktop.png"), fullPage: true });
});

test("short landscape touch screens keep terminal actions above the emulator", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "touch controls");
  await page.setViewportSize({ width: 743, height: 437 });
  await useRecordingPty(page);
  await page.goto("/#terminal");
  const interrupt = page.getByRole("button", { name: "Interrupt process" });
  await expect(interrupt).toBeVisible();
  for (const control of await page.locator(".terminal-panel__bar button").all()) {
    await control.click({ trial: true, timeout: 2500 });
  }
  const bar = await page.locator(".terminal-panel__bar").boundingBox();
  const output = await page.locator(".terminal-emulator").boundingBox();
  expect(bar!.y + bar!.height).toBeLessThanOrEqual(output!.y + 1);
  await interrupt.tap();
  await expect.poll(() => page.evaluate(() => (window as Window & { testPtyInput?: string[] }).testPtyInput)).toContain("\x03");
});

test("mobile terminal keeps process controls and horizontal tabs usable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "mobile terminal contract");
  await openEphemeralTerminal(page);

  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  const tabs = page.getByRole("tablist", { name: "Terminal tabs" });
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  const [setupBounds, tabsBounds] = await Promise.all([
    page.locator("details.terminal-route__setup summary").boundingBox(),
    tabs.boundingBox(),
  ]);
  expect(setupBounds).not.toBeNull();
  expect(tabsBounds).not.toBeNull();
  expect(
    setupBounds!.y + setupBounds!.height,
    "the setup control ends before the terminal tabs begin",
  ).toBeLessThanOrEqual(tabsBounds!.y);
  await expect(page.getByText(/Starting|Running|Failed|Restart required/, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Close terminal tab" })).toBeVisible();
  const newHere = page.getByRole("button", { name: "New terminal at current directory" });
  await expect(newHere).toBeVisible();
  expect((await newHere.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  // The phone rule sheds the words, not the glyphs. Written against
  // `button span` it also hid the `＋`, whose mark happens to live in a span —
  // a 44px box with nothing in it. Height alone cannot see that, so the mark
  // is measured: `toBeVisible` is false for a `display:none` span, and the
  // width proves the box is not merely present but painted.
  const newHereGlyph = newHere.locator('span[aria-hidden="true"]');
  await expect(newHereGlyph).toBeVisible();
  await expect(newHereGlyph).toHaveText("＋");
  expect((await newHereGlyph.boundingBox())?.width ?? 0).toBeGreaterThan(0);
  // Full Terminal has room for the label; only the height-locked Workspace
  // dock sheds words when it must preserve the editor floor.
  await expect(newHere.locator('span:not([aria-hidden="true"])')).toHaveText("New here");
  // The same full-route rule keeps the Close label beside its glyph.
  const close = page.getByRole("button", { name: "Close terminal tab" });
  expect((await close.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await expect(close).toContainText("×", { useInnerText: true });
  await expect(close).toContainText("Close", { useInnerText: true });
  await expect(page.getByText(/Input history · \d+/)).toBeVisible();
  await expect(page.getByText(/Audit lineage · \d+/)).toBeVisible();
  await expect(page.locator(".terminal-panel")).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("workspace-terminal-mobile.png"), fullPage: true });
});

test("Workspace opens, resizes, collapses, and promotes one profile-scoped terminal dock", async ({ page }, testInfo) => {
  test.skip(!["desktop-chromium", "mobile-chromium"].includes(testInfo.project.name), "browser workspace-terminal contract");
  await page.goto("/#workspace");
  // The full Terminal route shows its assurance chips at Balanced.
  await setProfilePresentationDensity(page, "Balanced");
  await page.goto("/#workspace");
  await expect(page.getByRole("region", { name: "Workspace editor" })).toBeVisible();
  const dock = page.getByRole("region", { name: "Workspace terminal dock" });
  await expect(dock).toHaveAttribute("data-open", "false");
  await expect(dock.getByText("Browser shells", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Actions for docs" }).click();
  await page.getByRole("menuitem", { name: "Open terminal here" }).click();

  await expect(page).toHaveURL(/#workspace$/);
  if (testInfo.project.name === "mobile-chromium") {
    await expect(dock.getByRole("button", { name: "Back to workspace" })).toBeVisible();
    await expect(dock.locator(".terminal-panel__bar code")).toHaveText("/home/airship-node/airship-workspace/docs");
    await dock.getByRole("button", { name: "Open full Terminal view" }).click();
  } else {
    await expect(dock).toHaveAttribute("data-open", "true");
    // The shell's own chrome leads with the path `pwd` prints, and names the
    // workspace spelling beside it rather than printing a `/workspace` the
    // WebContainer cannot resolve.
    await expect(dock.locator(".terminal-panel__bar code")).toHaveText("/home/airship-node/airship-workspace/docs");
    await expect(dock.locator(".terminal-panel__mirror")).toHaveText("= /workspace/docs");
    await expect(dock.getByText("Profile Echo", { exact: true })).toBeVisible();
    await expect(dock.getByText(/airship-sh or WebContainer · jsh · page-local, not Bash\/Linux/u)).toBeVisible();

    const splitter = dock.getByRole("separator", { name: "Terminal dock height" });
    const beforeDrag = Number(await splitter.getAttribute("aria-valuenow"));
    const bounds = await splitter.boundingBox();
    if (!bounds) throw new Error("Terminal dock splitter has no pointer geometry.");
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 + 28);
    await page.mouse.up();
    await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBeLessThan(beforeDrag);
    const initialHeight = Number(await splitter.getAttribute("aria-valuenow"));
    await splitter.focus();
    await splitter.press("ArrowDown");
    await expect(splitter).toHaveAttribute("aria-valuenow", String(Math.max(220, initialHeight - 24)));
    await splitter.press("Home");
    await expect(splitter).toHaveAttribute("aria-valuenow", "220");

    const tabCount = await dock.getByRole("tablist", { name: "Terminal tabs" }).getByRole("tab").count();
    await dock.getByRole("button", { name: "Collapse terminal dock" }).click();
    await expect(dock).toHaveAttribute("data-open", "false");
    await expect(dock.locator(".terminal-panel")).toHaveCount(0);
    await dock.locator(".workspace-terminal-dock__collapsed button").first().click();
    await expect(dock).toHaveAttribute("data-open", "true");
    await expect(dock.getByRole("tablist", { name: "Terminal tabs" }).getByRole("tab")).toHaveCount(tabCount);
    await expect(dock.locator(".terminal-panel__bar code")).toHaveText("/home/airship-node/airship-workspace/docs");

    await dock.getByRole("button", { name: "Open full Terminal view" }).click();
  }
  await expect(page).toHaveURL(/#terminal$/);
  await expect(page.getByRole("heading", { name: "Terminal", level: 1 })).toBeVisible();
  await expect(page.locator(".terminal-panel__bar code")).toHaveText("/home/airship-node/airship-workspace/docs");
  await expect(page.locator(".terminal-panel__mirror")).toHaveText("= /workspace/docs");
  const profile = page.getByText("Profile Echo", { exact: true });
  const setup = page.locator("details.terminal-route__setup");
  if (testInfo.project.name === "mobile-chromium") {
    await expect(profile).toBeHidden();
    await setup.locator("summary").tap();
    await expect(setup.getByText("Interactive process · this page")).toBeVisible();
    await expect(setup.getByText("Metadata · Ephemeral · content not saved")).toBeVisible();
  }
  await expect(profile).toBeVisible();
  if (testInfo.project.name === "mobile-chromium") {
    await setup.locator("summary").press("Enter");
    await expect(profile).toBeHidden();
    await page.goto("/#workspace");
    await expect(page.getByRole("tree")).toBeVisible();
    await dock.locator(".workspace-terminal-dock__collapsed button").first().tap();
    await expect(dock.locator(".terminal-panel__bar code")).toHaveText("/home/airship-node/airship-workspace/docs");
  }
});
