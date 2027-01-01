import { expect, test } from "@playwright/test";
import { setProfilePresentationDensity } from "./support/density";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("airship.display-preferences.v1", JSON.stringify({
    mode: "dark", typeScale: "default", density: "comfortable", corners: "subtle", bodyFont: "system-sans",
    vaultBackend: "ephemeral", approvalMode: "ask-first",
  })));
});

test("disconnected Chat keeps local commands live and offers one clear inference handoff", async ({ page }) => {
  // Balanced shows the producing runtime on the result, not a prediction
  // before the first request.
  await setProfilePresentationDensity(page, "Balanced");
  await page.goto("/#chat");
  const guidance = page.locator(".transcript-intro");
  await expect(guidance.getByRole("button", { name: "Open workspace" })).toBeVisible();
  await expect(guidance.getByRole("button", { name: "Terminal" })).toBeVisible();
  await expect(guidance).toContainText(/demo.*connect a model/iu);

  await expect(guidance.locator(".transcript-intro__tier")).toHaveCount(0);
  await guidance.getByRole("button", { name: /Insert \/help/u }).click();
  await expect(page.getByRole("combobox", { name: "Message Airship" })).toHaveValue("/help ");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Local command · excluded from model context").last()).toBeVisible();
  const localResult = page.getByRole("article", { name: "Airship message" }).last();
  await expect(localResult.locator(".message-capability-tier")).toContainText(/Browser (?:baseline|enhanced)/u);

  // One connect verb, and now exactly one control carrying it at every width:
  // the band's button, the desktop axis pill and the phone-only chip were three
  // renderings of one action. The banner button's visible text and accessible
  // name are the same string, so this reads what a sighted user reads.
  await expect(page.getByRole("button", { name: "Connect a model", exact: true })).toHaveCount(1);
  await page.getByRole("banner").getByRole("button", { name: "Connect a model", exact: true }).click();
  await expect(page).toHaveURL(/#connection$/);
  await expect(page.getByRole("heading", { name: "Cloud and local models", exact: true, level: 2 })).toBeVisible();
});

test("Capabilities states that runtime activation is provider-independent", async ({ page }) => {
  await page.goto("/#capabilities");
  await expect(page.getByRole("heading", { name: "Capabilities" })).toBeVisible();
  /*
   * AMENDED — relocation, with the reachability check the relocation owes.
   *
   * `#capabilities` joined the shared `<RouteHeader density="tool">`: one 44px
   * bar in place of a 194px slab whose h1 was the forbidden
   * `clamp(30px, 4vw, 47px)`. At tool density the route's own sentence is the
   * ⓘ panel's body rather than a visible paragraph — the same move the nine
   * routes already on the primitive made. The sentence is not shortened, not
   * reworded and not conditional, so this asserts three things where it used
   * to assert one: the disclosure says what it holds *before* you open it, it
   * opens, and the sentence inside it is the whole sentence.
   */
  const about = page.getByRole("button", { name: /^About Capabilities\./u });
  await expect(about).toHaveAccessibleName(/what this view does/u);
  await about.click();
  // Escape in the first animation frame. A passive-effect listener installs
  // too late for this lifecycle edge; the layout-effect listener does not.
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      resolve();
    });
  }));
  await expect(about).toHaveAttribute("aria-expanded", "false");
  await about.click();
  await expect(page.getByText("No inference provider is required for local activation.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(about).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText(/Every effect still follows the active approval policy/u)).toBeVisible();
  await page.getByRole("button", { name: "Browse slash tools" }).click();
  await expect(page).toHaveURL(/#chat\/[^/?#]+$/);
  await expect(page.locator(".session-bar__title")).toHaveText("Capability command");
  /*
   * The claims, not the phrasing.
   *
   * This pinned "New profile-scoped conversation · capability command
   * prefilled", a label. The notice now explains itself — why a new
   * conversation exists, that the command is ready, and what happened to the
   * thread the person was in — which is strictly more honest and is what the
   * Atlas asked for after measuring an 11-event thread replaced with no notice
   * at all. A test that fails when copy improves teaches people not to improve
   * copy, so this holds what the notice must say rather than how it says it.
   */
  const notice = page.locator(".composer-notice");
  await expect(notice).toContainText(/New conversation/u);
  await expect(notice).toContainText(/capability command pins its own runtime/u);
  await expect(notice).toContainText(/send it to run it/u);
  await expect(page.getByRole("combobox", { name: "Message Airship" })).toHaveValue("/help ");
});
