import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
    mode: "dark",
    typeScale: "default",
    density: "comfortable",
    corners: "subtle",
    bodyFont: "system-sans",
    vaultBackend: "ephemeral",
    approvalMode: "ask-first",
  })));
});

async function expectContainedLayout(page: Page): Promise<void> {
  const geometry = await page.evaluate(() => ({
    documentOverflow: document.documentElement.scrollWidth - innerWidth,
    mainOverflow: (document.querySelector<HTMLElement>("main.main")?.scrollWidth ?? 0)
      - (document.querySelector<HTMLElement>("main.main")?.clientWidth ?? 0),
  }));
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.mainOverflow).toBeLessThanOrEqual(1);
}

test("the real browser runtime stays coherent across the required device classes", async ({ page }, testInfo) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });

  await page.goto("/#chat");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: /Active session · Echo profile/u })).toBeVisible();
  await expect(page.getByText(/Inference local/i)).toHaveCount(0);

  // Derive the responsive contract from the same observable viewport that
  // drives the product CSS; project names are reporting metadata, not UI
  // behavior.
  const isPhone = (page.viewportSize()?.width ?? Number.POSITIVE_INFINITY) <= 640;
  if (isPhone) {
    await expect(page.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
    await expect(page.getByRole("banner").getByRole("button", { name: "Connect a model", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Session\./i })).toBeVisible();
    const stageHeight = await page.locator(".session-bar").evaluate((element) => element.getBoundingClientRect().height);
    expect(stageHeight).toBeLessThan(150);
  } else {
    const brand = page.getByRole("button", { name: "Open session", exact: true });
    await expect(brand).toBeVisible();
    await expect(page.getByText(/Airship runs in your browser\./u)).toBeVisible();
    // Compact rails keep the session button but drop the secondary wordmark.
    const edition = brand.getByText("edge runtime", { exact: true });
    if ((page.viewportSize()?.width ?? Infinity) > 1050) await expect(edition).toBeVisible();
    else await expect(edition).toBeHidden();
  }

  const message = page.getByRole("combobox", { name: "Message Airship" });
  // Use the canonical command name. `/ls` deliberately opens slash-command
  // completion first, so one Enter there accepts the completion rather than
  // executing a side effect.
  await message.fill("/list-files");
  await message.press("Escape");
  await message.press("Enter");
  await expect(page.getByText(/README\.md/i).last()).toBeVisible({ timeout: 15_000 });

  await page.goto("/#editor");
  await expect(page.getByRole("heading", { name: "Editor", exact: true })).toBeVisible();
  await expect(page.getByRole("tree", { name: "Workspace files" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /Source Control/i })).toBeVisible();

  await page.goto("/#terminal");
  await expect(page.getByRole("heading", { name: "Terminal", exact: true })).toBeVisible();
  await expect(page.getByLabel(/browser terminal/i)).toBeVisible({ timeout: 15_000 });
  const setup = page.locator("details.terminal-route__setup");
  if (isPhone) {
    const mobileTerminal = await page.evaluate(() => ({
      panelTop: document.querySelector<HTMLElement>(".terminal-panel")?.getBoundingClientRect().top ?? innerHeight,
      viewportHeight: innerHeight,
      disclosureHeight: document.querySelector<HTMLElement>(".terminal-route__setup > summary")?.getBoundingClientRect().height ?? 0,
    }));
    expect(mobileTerminal.panelTop / mobileTerminal.viewportHeight).toBeLessThan(.5);
    expect(mobileTerminal.disclosureHeight).toBeGreaterThanOrEqual(44);
  }
  if ((await setup.getAttribute("open")) === null) await setup.locator("summary").click();
  await expect(setup).toContainText("Type Git commands normally");
  await expect(setup).toContainText("BrowserGitClient");
  await expect(page.locator("form.terminal-git")).toHaveCount(0);

  await expectContainedLayout(page);
  expect(runtimeErrors).toEqual([]);

  await page.screenshot({
    path: testInfo.outputPath(`${testInfo.project.name}-terminal.png`),
    animations: "disabled",
  });
});

test("high-value controls remain usable without credentials on every device class", async ({ page }, testInfo) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });

  await page.goto("/#chat");
  const profileTrigger = page.locator("button[aria-label='Agent profile']:visible").first();
  await expect(profileTrigger).toBeVisible();
  await profileTrigger.click();
  const profileMenu = page.getByRole("listbox", { name: "Agent profile" });
  await expect(profileMenu).toBeVisible();
  await profileMenu.getByRole("option", { name: "Forge", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName(/Forge profile/u);

  await page.goto("/#profiles");
  const cards = page.locator(".profile-card");
  await expect(cards).toHaveCount(3);
  const boundaries = page.locator("details.profile-editor-disclosure").filter({ hasText: "Profile boundaries" });
  // A present boolean attribute serializes as the empty string. Testing its
  // truthiness closed this disclosure when it was already open, then waited
  // forever for the approval control the test itself had just hidden.
  if ((await boundaries.getAttribute("open")) === null) await boundaries.locator("summary").click();
  await boundaries.getByRole("button", { name: "Profile approval policy" }).click();
  const approvals = page.getByRole("listbox", { name: "Profile approval policy" });
  await expect(approvals).toBeVisible();
  await expect(approvals.getByRole("option", { name: "Ask First", exact: true })).toBeVisible();
  await expect(approvals.getByRole("option", { name: "Auto Approve", exact: true })).toBeVisible();
  await expect(approvals.getByRole("option", { name: "Full Access", exact: true })).toBeVisible();
  await approvals.getByRole("option", { name: "Ask First", exact: true }).click();

  page.on("dialog", (dialog) => void dialog.accept());
  await cards.filter({ has: page.getByTitle("Trace", { exact: true }) }).click();
  await expect(cards.filter({ has: page.getByTitle("Trace", { exact: true }) })).toHaveClass(/active/u);
  const danger = page.locator("details.profile-danger-disclosure");
  if ((await danger.getAttribute("open")) === null) await danger.locator("summary").click();
  const remove = page.getByRole("button", { name: "Remove profile" });
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(cards.filter({ has: page.getByTitle("Trace", { exact: true }) })).toHaveCount(0);
  await expect(page.getByText(/Removed from new work/u)).toBeVisible();
  await expectContainedLayout(page);

  await page.goto("/#vault");
  const provider = page.getByRole("button", { name: "Vault storage provider" });
  await provider.click();
  const providers = page.getByRole("listbox", { name: "Vault storage provider" });
  await expect(providers).toBeVisible();
  // The master lane owns a valid synthetic Google registration. Drive joins
  // the two stock local choices only in that configured build; adapter names
  // such as S3/MinIO and Walrus are not product destinations.
  await expect(providers.getByRole("option")).toHaveCount(3);
  await expect(providers.getByRole("option", { name: "Ephemeral", exact: true })).toBeVisible();
  await expect(providers.getByRole("option", { name: "Local Device", exact: true })).toBeVisible();
  await expect(providers.getByRole("option", { name: "Google Drive", exact: true })).toBeVisible();
  await expect(providers.getByRole("option", { name: /S3|MinIO|Walrus/u })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expectContainedLayout(page);

  await page.goto("/#connection");
  await expect(page).toHaveURL(/#connection$/u);
  await expect(page.locator(".topbar-destination")).toHaveText("Providers");
  await expect(page.getByRole("heading", { name: "Cloud and local models", level: 2 })).toBeVisible();
  await expect(page.getByText("Reloading disconnects providers.", { exact: true })).toBeVisible();
  const presets = ["OpenAI", "Anthropic", "xAI", "Chutes", "Venice", "Phala"];
  await expect(page.getByText("API key · page memory", { exact: true })).toHaveCount(presets.length);
  for (const name of presets) {
    await page.locator(`button[aria-controls="provider-setup-${name.toLowerCase()}"]`).click();
    const card = page.locator(`#provider-setup-${name.toLowerCase()}`);
    const label = name === "Venice" ? "Venice E2EE" : name;
    await expect(card.getByRole("heading", { name: label, exact: true, level: 4 })).toBeVisible();
    await expect(card.getByLabel(`${name} API key · page memory only`, { exact: true })).toBeVisible();
  }
  await page.locator(".provider-custom-disclosure > summary").click();
  await expect(page.locator("form.provider-setup-card--custom")).toBeVisible();
  await expect(page.getByRole("main").getByRole("tablist")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Choose a model" })).toHaveCount(0);
  await expectContainedLayout(page);

  expect(runtimeErrors).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath(`${testInfo.project.name}-connection.png`),
    animations: "disabled",
  });
});

test("the browser terminal executes Node and reconciles a real file into Editor and SCM", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });

  await page.goto("/#terminal");
  await expect(page.locator(".terminal-panel__bar strong", { hasText: "Running" })).toBeVisible({ timeout: 90_000 });
  const emulator = page.locator(".terminal-emulator");
  const input = emulator.locator(".xterm-helper-textarea");
  await expect(emulator.locator(".xterm-accessibility-tree")).toContainText("❯", { timeout: 30_000 });
  await input.focus();
  await expect(input).toBeFocused();
  await input.evaluate((element) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", "node -e \"require('fs').writeFileSync('master-terminal.txt','real-browser-process'); console.log(Buffer.from('QUlSU0hJUF9NQVNURVJfVEVSTUlOQUxfT0s=','base64').toString())\"");
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }));
  });
  await expect(emulator.locator(".xterm-accessibility-tree")).toContainText("QUlSU0hJUF9NQVNURVJfVEVSTUlOQUxfT0s=", { timeout: 30_000 });
  await input.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Input history · 1", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(emulator.locator(".xterm-accessibility-tree")).toContainText("AIRSHIP_MASTER_TERMINAL_OK", { timeout: 30_000 });

  await page.getByRole("button", { name: "Reconcile workspace" }).click();
  await expect(page.locator(".terminal-route__footer")).toContainText("Synced 1 revision-fenced workspace change", { timeout: 30_000 });
  await expectContainedLayout(page);

  await page.goto("/#editor");
  const file = page.getByRole("treeitem", { name: /master-terminal\.txt/ });
  await expect(file).toBeVisible();
  await file.click();
  await expect(page.getByRole("textbox", { name: "Edit master-terminal.txt" })).toHaveValue("real-browser-process");
  await page.getByRole("tab", { name: /Source Control/ }).click();
  await expect(page.getByRole("button", { name: "Stage master-terminal.txt" })).toBeVisible();
  await expectContainedLayout(page);
  expect(runtimeErrors).toEqual([]);

  await page.screenshot({
    path: testInfo.outputPath("desktop-chromium-terminal-reconciled.png"),
    animations: "disabled",
  });
});
