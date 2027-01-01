import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { completeLocalDeviceCeremony } from "./support/vault-ceremony";

type Route = Readonly<{
  hash: string;
  label: string;
  heading: RegExp;
  headingLevel?: 1 | 2;
  primaryMobile?: boolean;
  deepLinkOnly?: boolean;
}>;

const routes: readonly Route[] = Object.freeze([
  { hash: "chat", label: "Chat", heading: /.+/, primaryMobile: true },
  { hash: "sessions", label: "All conversations", heading: /^All conversations$/i },
  { hash: "workspace", label: "Workspace", heading: /^Workspace$/i, primaryMobile: true },
  { hash: "editor", label: "Editor", heading: /^Editor$/i },
  { hash: "terminal", label: "Terminal", heading: /^Terminal$/i },
  { hash: "memory", label: "Memory", heading: /^Memory$/i, primaryMobile: true },
  { hash: "context", label: "Memory · Index", heading: /^Memory · Index$/i, deepLinkOnly: true },
  { hash: "profiles", label: "Profiles", heading: /^Profiles$/i },
  { hash: "capabilities", label: "Capabilities", heading: /^Capabilities$/i },
  { hash: "skills", label: "Skills", heading: /^Skills$/i },
  { hash: "vault", label: "Vault", heading: /^Vault$/i },
  // Providers currently starts with its provider-fabric section heading while
  // the persistent shell header carries the destination name.
  { hash: "connection", label: "Providers", heading: /^Cloud and local models$/iu, headingLevel: 2, primaryMobile: true },
]);

// Store only the explicit route screenshots, never the recovery-key ceremony.
test.use({ trace: "off", video: "off", screenshot: "off" });

// Select the stock cases with -g "stock" on builds without the optional S3 lab.
// A broken provisioned lab must still fail its own adoption and storage checks.
test("every desktop and mobile route remains usable in the live local lab", async ({ page }, testInfo) => {
  await auditRoutes(page, testInfo, "local-lab");
});

test("every stock route remains usable in page memory", async ({ page }, testInfo) => {
  await auditRoutes(page, testInfo, "ephemeral");
});

test("every stock route remains usable after Local Device enrollment", async ({ page }, testInfo) => {
  await auditRoutes(page, testInfo, "local-device");
});

test("stock Memory index keeps its identity and a readable summary at double text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/#context");
  const summary = page.locator(".context-index-status__toggle");
  await expect(summary).toBeVisible();
  await expect(page).toHaveTitle("Airship — Memory · Index");
  await expect(page.getByRole("heading", { level: 1, name: "Memory · Index" })).toBeVisible();
  await expect(page.locator(".topbar-destination")).toHaveText("Memory · Index");
  await expect(page.locator("#memory-index")).toHaveAttribute("open", "");
  await expect(page.locator("main")).toHaveJSProperty("scrollTop", 0);
  await page.evaluate(() => {
    const root = document.documentElement;
    root.style.fontSize = parseFloat(getComputedStyle(root).fontSize) * 2 + "px";
  });
  await summary.focus();
  await expect(summary).toBeInViewport();
  const counts = summary.locator("span:not([aria-hidden])");
  expect(await counts.evaluate(el => el.clientWidth / parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(6);
  const metrics = page.locator(".context-metric");
  await expect(metrics).toHaveCount(5);
  expect(await metrics.locator("> *").evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
  await expect(page.getByRole("status", { name: "Shared Memory query in the workspace index" })).toBeEmpty();
  expect(await page.locator("main").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("stock More sheet keeps keyboard focus through both boundaries and returns it on Escape", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/#chat");
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.press("Enter");
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet).toBeFocused();
  for (const [key, name] of [["Shift+Tab", /^Settings/], ["Tab", /^Close$/], ["Tab", /Command Center/], ["Shift+Tab", /^Close$/]] as const) {
    await page.keyboard.press(key);
    await expect(sheet.getByRole("button", { name })).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(more).toBeFocused();
});

test("stock Preferences scrolls to wrapped controls and keeps Tab inside the dialog", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/#chat");
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.press("Enter");
  await page.getByRole("dialog", { name: "More" }).getByRole("button", { name: /^Settings/ }).press("Enter");
  const preferences = page.getByRole("dialog", { name: "Preferences" });
  await expect(preferences).toBeFocused();
  for (const [key, name] of [["Shift+Tab", "Reset preferences"], ["Tab", "Done"], ["Tab", "Manage in Profiles"], ["Shift+Tab", "Done"]] as const) {
    await page.keyboard.press(key);
    const stop = preferences.getByRole("button", { name, exact: true });
    await expect(stop).toBeFocused();
    await expect(stop).toBeInViewport();
  }
  await page.keyboard.press("Escape");
  await expect(preferences).toBeHidden();
  await expect(more).toBeFocused();
});

async function auditRoutes(page: Page, testInfo: TestInfo, backend: "ephemeral" | "local-device" | "local-lab") {
  test.setTimeout(120_000);
  const lab = backend === "local-lab";
  await page.addInitScript(vaultBackend => localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
    mode: "dark", typeScale: "default", density: "comfortable", corners: "subtle", bodyFont: "system-sans", vaultBackend, approvalMode: "ask-first",
  })), backend);
  const runtimeErrors: string[] = [];
  let activeRoute = "bootstrap";
  if (!lab) page.on("request", request => {
    if (request.url().startsWith("http://127.0.0.1:9900/")) runtimeErrors.push(`[${activeRoute}] stock route contacted MinIO`);
  });
  page.on("pageerror", (error) => runtimeErrors.push(`[${activeRoute}] pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    /*
     * 404 and 412 are the conditional-write protocol answering. 403 joined them
     * when the Vault probe began reclaiming the objects it creates: the lab's
     * MinIO credential grants Get/Put/List and not Delete, so every probe key
     * is refused. That refusal is a supported deployment, not a fault — the
     * reclamation receipt records the retained keys and the runtime reports
     * `deletionAvailableInRuntime: false` rather than claiming a sweep it did
     * not get — and the browser logs the response either way.
     */
    const expectedConditionalS3Response = lab && message.location().url.startsWith("http://127.0.0.1:9900/")
      && /status of (?:403|404|412)/u.test(message.text());
    if (!expectedConditionalS3Response) {
      runtimeErrors.push(`[${activeRoute}] console: ${message.text()} (${message.location().url || "unknown source"})`);
    }
  });

  const namespace = `airship-live-v2/e2e/route-audit-${testInfo.project.name}-${Date.now().toString(36)}`;
  // Prove that the verified object-store runtime, rather than a merely ready
  // probe or a hidden responsive duplicate, is authoritative before auditing
  // the routes that consume it. Adoption can include a genuine .git migration.
  const routeUrl = (hash: string): string => lab ? `/?airshipLabNamespace=${encodeURIComponent(namespace)}#${hash}` : `/#${hash}`;
  const expectedState = lab ? "Encrypted runtime active" : backend === "local-device" ? "Encrypted device Vault ready" : "This tab only";
  const assertBackend = () => expect(page.getByRole("main").getByText(expectedState, { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.goto(routeUrl("vault"));
  if (backend === "local-device") await completeLocalDeviceCeremony(page, { setup: page.locator(".local-device-vault") });
  await assertBackend();
  const mobile = testInfo.project.name === "mobile-chromium";
  const gutterOffsets: number[] = [];
  const displaySteps = new Set<string>();
  const headingFamilies = new Set<string>();

  for (const route of routes) {
    activeRoute = route.hash;
    await navigate(page, route, mobile, routeUrl);
    await expect(page).toHaveURL(new RegExp(
      route.hash === "chat"
        ? "#chat/[^/?#]+$"
        : `#${route.hash}(?:\\?.*)?$`,
    ));
    const main = page.getByRole("main");
    // The loading shell shares this title. Measure the actual library.
    if (route.hash === "sessions") await expect(main.getByRole("search", { name: "Filter conversations" })).toBeVisible();
    const heading = main.getByRole("heading", {
      name: route.heading,
      level: route.headingLevel ?? 1,
    }).first();
    await expect(heading).toBeVisible({ timeout: 10_000 });
    await expect(main.getByRole("alert", { name: /could not be displayed/i })).toHaveCount(0);

    const geometry = await heading.evaluate((headingElement, hash) => {
      const mainElement = headingElement.closest<HTMLElement>("main.main");
      if (!mainElement) return undefined;
      const mainBox = mainElement.getBoundingClientRect();
      const headingBox = headingElement.getBoundingClientRect();
      // Resolve the live rem/scale ramp to pixels independently of the h1.
      // Only the narrow Workspace and Editor headers use the compact step.
      const step = (hash === "workspace" || hash === "editor") && matchMedia("(max-width: 760px)").matches
        ? "--fs-title" : "--fs-display";
      const probe = document.createElement("span");
      probe.hidden = true;
      probe.style.fontSize = `var(${step})`;
      document.body.append(probe);
      const expectedSize = getComputedStyle(probe).fontSize;
      probe.remove();
      return {
        step, expectedSize,
        gutter: headingBox.left - mainBox.left,
        documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
        mainOverflow: mainElement.scrollWidth - mainElement.clientWidth,
        headingLeft: headingBox.left,
        headingRight: headingBox.right,
        viewportWidth: window.innerWidth,
        headingFontSize: getComputedStyle(headingElement).fontSize,
        headingFontFamily: getComputedStyle(headingElement).fontFamily,
        displayStep: getComputedStyle(document.documentElement).getPropertyValue("--fs-display").trim(),
      };
    }, route.hash);
    expect(geometry, `${route.label} has route geometry`).toBeDefined();
    expect(geometry!.documentOverflow, `${route.label} must not overflow the viewport`).toBeLessThanOrEqual(1);
    expect(geometry!.mainOverflow, `${route.label} must contain horizontal overflow`).toBeLessThanOrEqual(1);
    expect(geometry!.headingLeft, `${route.label} heading starts inside viewport`).toBeGreaterThanOrEqual(0);
    expect(geometry!.headingRight, `${route.label} heading ends inside viewport`).toBeLessThanOrEqual(geometry!.viewportWidth + 1);
    if (route.hash !== "chat") gutterOffsets.push(geometry!.gutter);
    if (route.hash !== "chat" && (route.headingLevel ?? 1) === 1) {
      expect(geometry!.headingFontSize, `${route.label} must use ${geometry!.step}`).toBe(geometry!.expectedSize);
      displaySteps.add(geometry!.displayStep);
      headingFamilies.add(geometry!.headingFontFamily.split(",")[0]!.trim());
    }

    const unnamedButtons = await main.locator("button:visible").evaluateAll((buttons) => buttons
      .filter((button) => {
        const element = button as HTMLElement;
        return !(element.getAttribute("aria-label") || element.getAttribute("aria-labelledby") || element.textContent?.trim() || element.title);
      })
      .length);
    expect(unnamedButtons, `${route.label} has no unnamed visible buttons`).toBe(0);
    if (route.hash === "vault") {
      await assertBackend();
      if (lab) {
        await expect(main).toContainText("Cross-device sync is not evaluated by this probe.");
        await expect(main).toContainText("Private local object state");
        await expect(main).not.toContainText("Private cloud state");
      } else {
        await expect(main.getByRole("button", { name: "Vault storage provider" })).toContainText(backend === "local-device" ? "Local Device" : "Ephemeral");
        await expect(main).toContainText(backend === "local-device" ? "Local Device · encrypted and offline" : "No cloud or device Vault is attached.");
      }
    }
    if (["vault", "connection"].includes(route.hash)) {
      await expect(main.getByRole("navigation")).toHaveCount(0);
    }
    const screenshotPath = testInfo.outputPath(`${testInfo.project.name}-${route.hash}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: !mobile, animations: "disabled" });
    await testInfo.attach(`${testInfo.project.name}-${route.hash}`, { path: screenshotPath, contentType: "image/png" });
  }

  expect(Math.max(...gutterOffsets) - Math.min(...gutterOffsets), "route headings share one outer gutter").toBeLessThanOrEqual(1);

  /*
   * One heading face across every route-level h1, with sizes checked above.
   * Providers currently exposes its content section as an h2 under the shell's
   * destination label, so it is measured for geometry above but not called an h1.
   *
   * Six routes rendered a second page-header primitive whose h1 was
   * `font-size: clamp(30px, 4vw, 47px)` — the construction `tokens.css`
   * forbids by name, citing WCAG 1.4.4, because a px-literal clamp pins the
   * largest text in the product against the reader's Type scale preference.
   * Measured before this landed: 47px on `#profiles`, `#capabilities` and
   * `#skills` against 29.75px everywhere else, and 28.9px for the same three
   * on a phone. The assertion is against the responsive ramp rather than a
   * number, so it keeps holding when the preference moves the ramp.
   */
  expect(displaySteps.size, "one --fs-display value across the audit").toBe(1);
  expect([...headingFamilies], "every route-level h1 uses the one display face").toHaveLength(1);
  expect(runtimeErrors, runtimeErrors.join("\n")).toEqual([]);

  // Already-shipped aliases still land on current product surfaces and emit
  // the canonical hashes. Each navigation keeps the isolated lab namespace.
  await page.goto(routeUrl("sources"));
  await expect(page).toHaveURL(/#editor$/u);
  await expect(page.getByRole("heading", { name: "Editor", level: 1 })).toBeVisible();

  await page.goto(routeUrl("access"));
  await expect(page).toHaveURL(/#connection$/u);
  await expect(page.locator(".topbar-destination")).toHaveText("Providers");
  await expect(page.getByRole("heading", { name: "Cloud and local models", level: 2 })).toBeVisible();

  // Alias navigation must not dislodge the adopted storage runtime.
  await page.goto(routeUrl("vault"));
  await assertBackend();
  await navigate(page, routes[0]!, mobile, routeUrl);
  await expect(page.getByRole("main").getByRole("heading").first()).toBeVisible();
  expect(runtimeErrors, runtimeErrors.join("\n")).toEqual([]);
}

async function navigate(page: Page, route: Route, mobile: boolean, routeUrl: (hash: string) => string): Promise<void> {
  // FIXED: the deep-link branch used to `goto("/#<hash>")`, a fresh document
  // navigation that dropped `airshipLabNamespace`. The audit therefore left its
  // own isolated MinIO namespace part-way through the loop and re-booted
  // against the shared `airship-live-v2/local-user` prefix, so every route
  // after `#context` audited a runtime the test had not established. Carrying
  // the namespace keeps navigation scoped to the store this run owns.
  if (route.deepLinkOnly) { await page.goto(routeUrl(route.hash)); return; }
  if (!mobile) {
    const primary = page.getByRole("navigation", { name: "Primary" });
    // AMENDED: three destinations are no longer resting rail rows. `All
    // conversations` is the pinned last row of the rail's conversation
    // disclosure, `Editor`/`Terminal` are behind the Workspace expander, and
    // `Profiles` is the pinned profile row's `Manage profiles`. Every one is
    // still reached from the rail by pointer, one gesture deeper, and this
    // helper is what asserts that — a missing disclosure fails the whole audit.
    if (route.hash === "sessions") {
      // The audit visits every route repeatedly, and the disclosure stays open
      // between visits — so expand only when it is actually collapsed, exactly
      // as the Workspace expander below already does.
      const expander = primary.getByRole("button", { name: "Expand recent conversations" });
      if (await expander.count()) await expander.click();
    } else if (route.hash === "editor" || route.hash === "terminal") {
      const expander = primary.getByRole("button", { name: "Expand Workspace" });
      if (await expander.count()) await expander.click();
    } else if (route.hash === "profiles") {
      await openProfileHub(page);
      return;
    } else if (route.hash === "skills" || route.hash === "capabilities") {
      // The rail has no `profiles` row, so it has no nested rows under one
      // either: these two are tabs of the profile hub, and the pointer path is
      // the pinned profile row's `Manage profiles` followed by the strip. Enter
      // through the hub only when it is not already mounted — the audit visits
      // Profiles immediately before these, and re-entering would assert a
      // gesture nobody makes.
      const hub = page.getByRole("navigation", { name: "Agent configuration" });
      if (!(await hub.count())) await openProfileHub(page);
      await hub.getByRole("button", { name: route.label, exact: true }).click();
      return;
    }
    await primary.getByRole("button", { name: route.label, exact: true }).click();
    return;
  }
  if (route.primaryMobile) {
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", {
      name: new RegExp(`^${route.label}(?:\\b|$)`, "i"),
    }).click();
    return;
  }
  const mobileNavigation = page.getByRole("navigation", { name: "Mobile navigation" });
  await mobileNavigation.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("dialog", { name: "More" }).getByRole("button").filter({ hasText: route.label }).first().click();
}

/** The one pointer entrance to the profile hub: the rail's pinned profile row. */
async function openProfileHub(page: Page): Promise<void> {
  await page.locator(".sidebar .profile-switcher").getByRole("button", { name: "Manage profiles" }).click();
}
