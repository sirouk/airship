import { expect, test, type Page } from "@playwright/test";
import { expectNothingHiddenFromView, expectRenderedText, renderedText } from "./support/rendered-text";
import { POPOVER_HOVER_INTENT_MS } from "../src/ui/popover";
import { waitForShellSettled } from "./support/settled";

/**
 * The folder tier, end to end, against real browser machinery.
 *
 * `showDirectoryPicker` cannot be driven from Playwright — there is no protocol
 * for choosing a directory in the browser's own dialog — so the picker is the
 * one thing this journey substitutes. Everything it returns is real: an OPFS
 * `FileSystemDirectoryHandle`, the same class and the same interface the picker
 * hands back, stored in the real IndexedDB, read through the real permission
 * query, walked and written through the real `FileSystemFileHandle`. The
 * permission methods are shimmed only if this Chromium does not define them, so
 * a build where they exist exercises them.
 */
const FOLDER = "airship-e2e-folder";
const SEED = "# notes on this device\n";

async function installFolderPicker(page: Page, filename = "NOTES.md"): Promise<void> {
  await page.addInitScript(([folder, seed, name]) => {
    const handlePrototype = (self as unknown as { FileSystemHandle?: { prototype: Record<string, unknown> } }).FileSystemHandle?.prototype;
    if (handlePrototype && typeof handlePrototype.queryPermission !== "function") {
      handlePrototype.queryPermission = async () => "granted";
      handlePrototype.requestPermission = async () => "granted";
    }
    (self as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(folder, { create: true });
      let seeded = true;
      try {
        await directory.getFileHandle(name);
      } catch {
        seeded = false;
      }
      if (!seeded) {
        const file = await directory.getFileHandle(name, { create: true });
        const writable = await file.createWritable();
        await writable.write(new TextEncoder().encode(seed));
        await writable.close();
      }
      return directory;
    };
  }, [FOLDER, SEED, filename] as const);
}

/** The Explorer draws collapsed directories; the folder is two levels down. */
async function revealFolderFile(page: Page): Promise<void> {
  await page.getByRole("treeitem", { name: /^local\b/u }).click();
  await page.getByRole("treeitem", { name: new RegExp(`^${FOLDER}\\b`, "u") }).click();
}

async function readFolderFile(page: Page, name: string): Promise<string> {
  return page.evaluate(async ([folder, file]) => {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(folder);
    return (await (await directory.getFileHandle(file)).getFile()).text();
  }, [FOLDER, name] as const);
}

test("opens a folder on this device, reads it, has the agent edit it with approval, and reopens it after a reload", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one File System Access contract is sufficient");
  test.setTimeout(120_000);
  await installFolderPicker(page);
  await page.addInitScript(() => {
    if (sessionStorage.getItem("airship-local-folder-seeded")) return;
    sessionStorage.setItem("airship-local-folder-seeded", "1");
    localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
      mode: "dark",
      typeScale: "default",
      density: "comfortable",
      corners: "subtle",
      bodyFont: "system-sans",
      vaultBackend: "ephemeral",
      approvalMode: "ask-first",
    }));
  });

  await page.goto("/#workspace");
  await waitForShellSettled(page);

  const panel = page.getByRole("region", { name: "Folder on this device" });
  /*
   * Rendered text, not `textContent`.
   *
   * Every assertion in this file used to be a `toContainText`, which reads
   * `textContent` — and the whole tier lived inside a `<details>` that was
   * closed on load and never opened. So these four promises were asserted, and
   * passed, against 995 characters the panel did not draw. `renderedText` is
   * `innerText`, which is the browser's own answer to what is on screen.
   */
  await expectRenderedText(panel, "None open");
  await expect(panel.locator("details")).toHaveCount(0);

  const ask = panel.getByRole("button", { name: "Open a folder…" });
  const box = await ask.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.height), "coarse-pointer floor on the tier's primary control")
    .toBeGreaterThanOrEqual(44);

  /*
   * The governing terms are already on screen and describe the direct picker
   * button. Full comparison detail is optional, not an interstitial.
   */
  await expectRenderedText(panel, "This Profile reads opened folders in place");
  await expectRenderedText(panel, "Airship stores no copy");
  await expectRenderedText(panel, "Agent reads enter that conversation");
  await expectRenderedText(panel, "writes need approval");
  await expectRenderedText(panel, "Terminal stays blocked");
  await expect(ask).toHaveAccessibleDescription(
    /No folder open.*This Profile reads opened folders in place.*Airship stores no copy.*Agent reads enter that conversation.*writes need approval.*Terminal stays blocked/u,
  );
  await panel.getByRole("button", { name: "Folder terms" }).click();
  await expectRenderedText(panel, "stores no copy of the folder");
  await expectRenderedText(panel, "becomes part of that conversation");
  await expectRenderedText(panel, "refused rather than shown in part");
  await expectRenderedText(panel, "Revoking permission · moving the folder");
  await expectNothingHiddenFromView(panel);
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel.locator("details")).toHaveCount(0);

  // One press now reaches the browser picker directly.
  await ask.click();
  await expectRenderedText(panel, `“${FOLDER}” is open at /workspace/local/${FOLDER} for this profile only.`, 20_000);
  const folderDetails = panel.getByRole("button", { name: "Folder details" });
  const stayedClosed = await folderDetails.evaluate((button, duration) => new Promise<boolean>((resolve) => {
    let opened = button.getAttribute("aria-expanded") === "true";
    const observer = new MutationObserver(() => {
      opened ||= button.getAttribute("aria-expanded") === "true";
    });
    observer.observe(button, { attributes: true, attributeFilter: ["aria-expanded"] });
    const started = performance.now();
    function observeFrame(now: number): void {
      if (opened || now - started >= duration) {
        observer.disconnect();
        resolve(!opened);
      } else requestAnimationFrame(observeFrame);
    }
    requestAnimationFrame(observeFrame);
  }), POPOVER_HOVER_INTENT_MS * 2);
  expect(stayedClosed, "a replacement Details trigger does not treat a stationary pointer as hover intent").toBe(true);
  // The facts that govern ordinary work stay visible in the compact strip.
  await expectRenderedText(panel, "Agent writes always need approval");
  await expectRenderedText(panel, "including Full Access");
  await expectRenderedText(panel, "The Terminal cannot access it.");
  await expectRenderedText(panel, "Files the agent reads enter that conversation.");

  // The full storage comparison is explicit, keyboard reachable, and no
  // longer subtracts hundreds of pixels from the editor at rest.
  await folderDetails.click();
  await expectRenderedText(panel, "stores no copy of the folder");
  await expectRenderedText(panel, "Nothing on your device is deleted or moved");
  await expectRenderedText(panel, "Revoking permission · moving the folder");
  await expectNothingHiddenFromView(panel);
  await panel.getByRole("button", { name: "Done" }).click();

  // A short laptop keeps the workbench, rather than spending two thirds of it
  // on an attachment's explanatory prose.
  await page.setViewportSize({ width: 1280, height: 720 });
  const compactFolder = await panel.evaluate((element) => element.getBoundingClientRect().height);
  const compactWorkbench = await page.locator(".workbench-shell").evaluate((shell) => shell.getBoundingClientRect().height);
  expect(Math.round(compactFolder), "attached-folder strip height at 1280×720").toBeLessThanOrEqual(120);
  expect(Math.round(compactWorkbench), "workbench height at 1280×720").toBeGreaterThanOrEqual(440);
  await page.setViewportSize({ width: 1440, height: 1000 });
  /*
   * Attaching a folder is an event, and a screen reader has to hear it.
   *
   * The panel used to assign a `live` ref on attach and on forget and render it
   * nowhere, and its only `role="status"` was sealed inside the closed
   * disclosure. The status region is the visible sentence now, so what is
   * announced and what is on screen are the same words.
   */
  const announced = panel.locator("[role=status]");
  await expect(announced).toHaveCount(1);
  await expect(announced).toContainText(`is open at /workspace/local/${FOLDER}`);
  expect(await renderedText(announced)).toContain("The Terminal cannot access it.");

  // Mounting adds one tier; it must not unwrap the Profile namespace that owns
  // the ordinary workspace beside it.
  await expect(page.getByRole("treeitem", { name: /^README\.md/u })).toBeVisible();

  // The folder's own file, in the Explorer, read through the workspace port.
  await revealFolderFile(page);
  const notes = page.getByRole("treeitem", { name: /^NOTES\.md/u });
  await expect(notes).toBeVisible({ timeout: 20_000 });
  await notes.dblclick();
  await expect(page.getByRole("textbox", { name: "Edit NOTES.md" })).toHaveValue(SEED);
  const destination = page.locator(".editor-strip__meta").getByText("Device folder", { exact: true });
  await expect(destination).toBeVisible();
  await expect(destination).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".editor-strip")).not.toContainText("Clears on reload");

  // The agent's own write path: the registered `write_file` tool, adjudicated
  // by the same approval broker a model's tool call goes through.
  await page.goto("/#chat");
  await waitForShellSettled(page, { composer: true });
  await page.getByRole("combobox", { name: "Message Airship" })
    .fill(`/write local/${FOLDER}/NOTES.md edited-through-approvals`);
  await page.getByRole("button", { name: "Send message" }).click();
  const decision = page.getByRole("dialog", { name: /Allow write_file once/u });
  await expect(decision).toBeVisible();
  await decision.getByRole("button", { name: "Allow once" }).click();
  await expect(page.getByText(/edited-through-approvals/u).last()).toBeVisible({ timeout: 30_000 });

  // On disk, in the folder the person opened — and nowhere else.
  await expect.poll(async () => readFolderFile(page, "NOTES.md"), { timeout: 20_000 })
    .toBe("edited-through-approvals");

  await page.reload();
  await waitForShellSettled(page, { composer: true });
  await page.goto("/#workspace");
  await waitForShellSettled(page);
  await expectRenderedText(
    page.getByRole("region", { name: "Folder on this device" }),
    `“${FOLDER}” is open at /workspace/local/${FOLDER} for this profile only.`,
    20_000,
  );
  await revealFolderFile(page);
  const reopened = page.getByRole("treeitem", { name: /^NOTES\.md/u });
  await expect(reopened).toBeVisible({ timeout: 20_000 });
  await reopened.dblclick();
  await expect(page.getByRole("textbox", { name: "Edit NOTES.md" })).toHaveValue("edited-through-approvals");

  // Forgetting is revocation, not deletion: Airship stops reading the folder
  // and the bytes stay exactly where they were.
  await page.getByRole("region", { name: "Folder on this device" })
    .getByRole("button", { name: "Forget folder" }).click();
  await expectRenderedText(page.getByRole("region", { name: "Folder on this device" }), "None open", 20_000);
  // Forgetting is the other event a screen reader has to hear.
  const forgottenStatus = page.getByRole("region", { name: "Folder on this device" }).locator("[role=status]");
  await expect(forgottenStatus).toContainText("No folder open.");
  await expectRenderedText(forgottenStatus, "This Profile reads opened folders in place; Airship stores no copy.");
  await expect(page.getByRole("treeitem", { name: /^NOTES\.md/u })).toHaveCount(0);
  expect(await readFolderFile(page, "NOTES.md")).toBe("edited-through-approvals");
});

test("tells a browser without the File System Access API the truth and keeps every other capability", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "the refusal is browser-independent; the picker is what is removed");
  await page.addInitScript(() => {
    delete (self as unknown as Record<string, unknown>).showDirectoryPicker;
  });
  await page.goto("/#workspace");
  await waitForShellSettled(page);

  const panel = page.getByRole("region", { name: "Folder on this device" });
  await expectRenderedText(panel, "only Chromium browsers");
  await expectRenderedText(panel, "Everything else in Airship works in this browser");
  await expect(panel.getByRole("button")).toHaveCount(0);
  // The rest of the route is untouched: the workspace it always had is there.
  await expect(page.getByRole("treeitem", { name: /^README\.md/u })).toBeVisible({ timeout: 20_000 });
});

/**
 * The terms are rendered text on a phone too, and the workbench survives them.
 *
 * Both halves are measured because the first nearly cost the second. With every
 * sentence rendered at full height at 390×664 the workbench measured exactly
 * 0px — `.main` is `overflow: hidden` for this route, so a panel taller than the
 * frame does not scroll it, it subtracts from the surface below, and the
 * Explorer simply stopped existing. The band in `editor-view.css` is what bounds
 * the terms; this is what proves the bound is real and that bounding it did not
 * put any of the words back inside a fold.
 */
test("a phone shows the attached folder's terms and keeps a usable workbench", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "the geometry this measures is the phone's");
  test.setTimeout(120_000);
  const filename = "device-notes-with-a-name-wider-than-the-phone-screen.md";
  await installFolderPicker(page, filename);
  // The same 390×844 phone `responsive-breakpoints.spec.ts` measures the
  // folder-free workbench on, so the two readings are comparable.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#workspace");
  await waitForShellSettled(page);

  const panel = page.getByRole("region", { name: "Folder on this device" });
  await expectRenderedText(panel, "None open");
  await expectRenderedText(panel, "This Profile reads opened folders in place; Airship stores no copy");
  await panel.getByRole("button", { name: "Open a folder…" }).click();
  await expectRenderedText(panel, `is open at /workspace/local/${FOLDER}`, 20_000);

  // The governing facts remain visible on a 390px screen.
  await expectRenderedText(panel, "Agent writes always need approval");
  await expectRenderedText(panel, "The Terminal cannot access it.");
  await expectRenderedText(panel, "Files the agent reads enter that conversation.");

  // Comparison and revocation detail opens as the shared phone sheet.
  await panel.getByRole("button", { name: "Folder details" }).click();
  await expectRenderedText(panel, "Nothing on your device is deleted or moved");
  await expectRenderedText(panel, "Revoking permission · moving the folder");
  await expectNothingHiddenFromView(panel);
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel.locator("details")).toHaveCount(0);

  // And the surface this route exists for is still the dominant surface.
  const workbench = await page.locator(".workbench-shell").evaluate((shell) => shell.getBoundingClientRect().height);
  expect(Math.round(workbench), "workbench height with a folder attached").toBeGreaterThanOrEqual(320);
  await expect(page.getByRole("treeitem", { name: /^local\b/u })).toBeVisible({ timeout: 20_000 });
  await page.setViewportSize({ width: 320, height: 664 });
  await revealFolderFile(page);
  await page.getByRole("treeitem", { name: filename }).tap();
  const editor = page.getByRole("textbox", { name: `Edit ${filename}` });
  await expect(editor).toHaveValue(SEED);
  await editor.fill("Edited on this device");
  const destination = page.locator(".editor-strip__meta").getByText("Device folder", { exact: true });
  await expect(destination).toBeVisible();
  await expect(destination).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Save", exact: true }).tap();
  await expect.poll(() => readFolderFile(page, filename)).toBe("Edited on this device");
  await expect(destination).toBeInViewport({ ratio: 1 });
});
