import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { setProfilePresentationDensity } from "./support/density";
import { waitForShellSettled } from "./support/settled";

/**
 * You can come back to a conversation while its own turn is still running.
 *
 * Measured on the build before this spec existed, with a real endpoint held
 * open in conversation A and a finished turn in conversation B: clicking A in
 * the rail did nothing a person could see. The address, the rail selection,
 * the session-bar title and the transcript all stayed on B, and B's composer
 * grew "You are reading a saved conversation. It cannot continue on this
 * route. Fork it to continue." with Send disabled — a refusal that names
 * nothing, attached to a conversation nobody navigated away from, and it did
 * not clear when either turn finished.
 */

const ENDPOINT = Object.freeze({
  label: "Held Endpoint",
  baseUrl: "https://held.endpoint.example/v1/",
  apiKey: "sk-held-endpoint-e2e",
  model: "held-chat-1",
});
const SLOW_PROMPT = "Take your time with the long answer.";
const SLOW_ANSWER = "Long answer, finally delivered.";
const FAST_PROMPT = "Answer this one immediately.";
const FAST_ANSWER = "Immediate answer.";
const FAIL_PROMPT = "Fail this request before returning an answer.";
const RECOVER_PROMPT = "Recover this request after startup loading fails.";
const RECOVER_ANSWER = "Recovered request delivered exactly once.";
const NEWER_PROMPT = "Keep this newer draft through navigation.";
const NEWER_ANSWER = "Newer draft delivered exactly once.";
const IMAGE_RECOVER_PROMPT = "Recover this image request after startup loading fails.";
const IMAGE_RECOVER_ANSWER = "Recovered image request delivered exactly once.";

// The release worker precaches the entry. Simulate eviction of only this
// asset in the isolated test context, then intercept the worker's network
// fetch as well as Vite's direct module request (including retry queries).
async function runtimeEntry(page: Page): Promise<(url: URL) => boolean> {
  const release = await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      if (!name.startsWith("airship-shell-")) continue;
      const cache = await caches.open(name);
      const entry = (await cache.keys()).find(({ url }) => /\/assets\/nodecode-browser-[^/]+\.js$/u.test(url));
      if (entry && await cache.delete(entry)) return new URL(entry.url).pathname;
    }
  });
  return (url) => url.pathname === (release ?? "/src/nodecode/nodecode-browser.ts");
}

const PREFERENCES = JSON.stringify({
  mode: "dark",
  typeScale: "default",
  density: "comfortable",
  corners: "subtle",
  bodyFont: "system-sans",
  vaultBackend: "ephemeral",
  approvalMode: "ask-first",
});

function chatCompletionsSse(content: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" } }] })}`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
}

type Held = {
  release: () => void;
  slowRequested: Promise<void>;
  requests: string[];
};

async function mockEndpoint(context: BrowserContext): Promise<Held> {
  let release = (): void => {};
  let markSlowRequested = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slowRequested = new Promise<void>((resolve) => { markSlowRequested = resolve; });
  const requests: string[] = [];
  await context.route(`${ENDPOINT.baseUrl}**`, async (route) => {
    const request = route.request();
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization,content-type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    };
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, body: "", headers: { ...headers, "Content-Type": "text/plain" } });
      return;
    }
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/models")) {
      await route.fulfill({
        status: 200,
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          object: "list",
          data: [{
            id: ENDPOINT.model,
            object: "model",
            input_modalities: ["text", "image"],
            supported_features: ["tools"],
          }],
        }),
      });
      return;
    }
    if (path.endsWith("/chat/completions")) {
      const body = request.postDataJSON() as {
        messages?: readonly { role?: unknown; content?: unknown }[];
      };
      const latest = body.messages?.at(-1);
      // Selected context can repeat Alpha's prompt earlier in Bravo's message.
      // Only the terminal current prompt controls this endpoint.
      const promptContent = latest?.role === "user" ? latest.content : undefined;
      const prompt = typeof promptContent === "string"
        ? promptContent.trimEnd()
        : Array.isArray(promptContent)
          ? promptContent.flatMap((part) => (
              part && typeof part === "object"
              && (part as { type?: unknown }).type === "text"
              && typeof (part as { text?: unknown }).text === "string"
                ? [(part as { text: string }).text]
                : []
            )).join("\n").trimEnd()
          : "";
      const slow = prompt.endsWith(SLOW_PROMPT);
      const fast = prompt.endsWith(FAST_PROMPT);
      const failed = prompt.endsWith(FAIL_PROMPT);
      const recovered = prompt.endsWith(RECOVER_PROMPT);
      const newer = prompt.endsWith(NEWER_PROMPT);
      const imageRecovered = prompt.endsWith(IMAGE_RECOVER_PROMPT);
      if (
        Number(slow) + Number(fast) + Number(failed) + Number(recovered)
        + Number(newer) + Number(imageRecovered) !== 1
      ) {
        throw new Error("The held endpoint received an unexpected current prompt.");
      }
      requests.push(prompt);
      if (failed) {
        await route.fulfill({
          status: 503,
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ error: { message: "Measured provider failure" } }),
        });
        return;
      }
      if (slow) {
        markSlowRequested();
        await held;
      }
      await route.fulfill({
        status: 200,
        headers: { ...headers, "Content-Type": "text/event-stream" },
        body: chatCompletionsSse(
          slow
            ? SLOW_ANSWER
            : recovered
              ? RECOVER_ANSWER
              : newer
                ? NEWER_ANSWER
                : imageRecovered ? IMAGE_RECOVER_ANSWER : FAST_ANSWER,
        ),
      });
      return;
    }
    await route.fulfill({ status: 404, body: "not mocked", headers: { ...headers, "Content-Type": "text/plain" } });
  });
  return { release: () => release(), slowRequested, requests };
}

function composer(page: Page) {
  return page.getByRole("combobox", { name: "Message Airship" });
}

function rail(page: Page) {
  return page.getByRole("navigation", { name: "Primary" });
}

function railRow(page: Page, title: string) {
  return rail(page).locator(".recent-conversation-row").filter({ hasText: title });
}

async function openRailRecents(page: Page): Promise<void> {
  const expand = rail(page).getByRole("button", { name: "Expand recent conversations" });
  if (await expand.count()) await expand.click();
}

async function rename(page: Page, title: string): Promise<void> {
  await page.locator(".session-bar__identity-button").dblclick();
  const input = page.getByRole("textbox", { name: "Conversation title" });
  await expect(input).toBeVisible();
  await input.fill(title);
  await input.press("Enter");
  await expect(page.locator(".session-bar__title")).toHaveText(title);
}

async function send(page: Page, text: string): Promise<void> {
  const box = composer(page);
  await box.click();
  await box.fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
}

async function connectEndpointAndPin(page: Page): Promise<void> {
  await page.goto("/#connection");
  await page.locator(".provider-custom-disclosure > summary").click();
  const form = page.locator("form.provider-setup-card--custom");
  await expect(form).toBeVisible({ timeout: 30_000 });
  await form.getByLabel("Provider name", { exact: true }).fill(ENDPOINT.label);
  await form.getByLabel("API base URL · HTTPS", { exact: true }).fill(ENDPOINT.baseUrl);
  await form.getByLabel("API key · page memory only", { exact: true }).fill(ENDPOINT.apiKey);
  await form.getByRole("checkbox", { name: /I understand this tab sends the key directly/u }).check();
  await form.getByRole("button", { name: "Connect custom endpoint" }).click();
  const connection = page.locator("article.provider-connection").filter({ hasText: ENDPOINT.label });
  await expect(connection).toBeVisible({ timeout: 30_000 });
  await connection.getByRole("button", { name: `${ENDPOINT.label} model for a new pinned conversation` }).click();
  await page.getByRole("listbox", { name: `${ENDPOINT.label} model for a new pinned conversation` })
    .getByRole("option").first().click();
  await connection.getByRole("button", { name: "Use in new conversation" }).click();
  await expect(page).toHaveURL(/#chat\/[^/?#]+$/u, { timeout: 30_000 });
}

test("returning to a conversation whose turn is still running opens that conversation", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one browser proves the switch");
  test.setTimeout(180_000);
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, PREFERENCES);
  const endpoint = await mockEndpoint(context);

  await page.goto("/#chat");
  await waitForShellSettled(page);
  // Minimal hides routine turn commentary, but must still surface warnings.
  await setProfilePresentationDensity(page, "Minimal");
  await connectEndpointAndPin(page);
  const alphaUrl = page.url();
  await rename(page, "Alpha");

  // Alpha opens a turn that the endpoint holds open.
  await send(page, SLOW_PROMPT);
  await endpoint.slowRequested;
  await expect(page.getByRole("button", { name: "Stop turn" })).toBeVisible({ timeout: 30_000 });

  // Bravo runs and finishes beside it.
  await rail(page).locator('button[aria-label="New conversation"]').click();
  await expect.poll(() => page.url(), { timeout: 30_000 }).not.toBe(alphaUrl);
  await rename(page, "Bravo");
  await send(page, FAST_PROMPT);
  await expect(page.locator(".message.assistant").last()).toContainText(FAST_ANSWER, { timeout: 40_000 });

  // Alpha is still working.
  await openRailRecents(page);
  await expect(railRow(page, "Alpha")).toContainText("Working…");

  // Click it. This is the whole finding.
  await railRow(page, "Alpha").locator("button.recent-conversation").click();

  await expect(page.locator(".session-bar__title")).toHaveText("Alpha", { timeout: 30_000 });
  await expect.poll(() => page.url(), { timeout: 30_000 }).toBe(alphaUrl);
  await expect(page.locator(".transcript")).toContainText(SLOW_PROMPT);
  // Its turn is still on screen as a running turn, in this conversation.
  await expect(page.getByRole("button", { name: "Stop turn" })).toBeVisible();
  const runningPrompt = page.locator('[data-transcript-card][data-message-role="user"]').last();
  const runningAnswer = page.locator('[data-transcript-card][data-message-role="assistant"]').last();
  // A live turn has no terminal event yet. That expected interim state must not
  // impersonate a durable replay warning on either row in the turn.
  await expect(runningPrompt.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  await expect(runningAnswer.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  await expect(runningPrompt).not.toContainText("Incomplete turn");
  await expect(runningAnswer).not.toContainText("Incomplete turn");
  // And nothing calls a live conversation a saved one.
  await expect(page.locator("p.composer-notice")).toHaveCount(0);

  // The answer lands in the conversation that asked for it.
  endpoint.release();
  await expect(page.locator(".message.assistant").last()).toContainText(SLOW_ANSWER, { timeout: 40_000 });
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0, { timeout: 30_000 });
  // Settlement updates both projected rows before the live marker retires. A
  // successful answer must not bring the interim warning back.
  await expect(runningPrompt.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  await expect(runningAnswer.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  await expect(runningPrompt).not.toContainText("Incomplete turn");
  await expect(runningAnswer).not.toContainText("Incomplete turn");
  await expect(page.locator(".transcript")).not.toContainText(FAST_PROMPT);

  // And the conversation that was never left carries no refusal about it. The
  // measured failure attached "You are reading a saved conversation" to Bravo —
  // the thread the person had not navigated away from — and left it there.
  await openRailRecents(page);
  await railRow(page, "Bravo").locator("button.recent-conversation").click();
  await expect(page.locator(".session-bar__title")).toHaveText("Bravo", { timeout: 30_000 });
  await expect(page.locator("p.composer-notice")).toHaveCount(0);

  // Re-open Alpha from the journal after terminal settlement. The same truth
  // must survive reprojection rather than only the page-local rewrite.
  await openRailRecents(page);
  await railRow(page, "Alpha").locator("button.recent-conversation").click();
  const replayedPrompt = page.locator('[data-transcript-card][data-message-role="user"]').last();
  const replayedAnswer = page.locator('[data-transcript-card][data-message-role="assistant"]').last();
  await expect(replayedAnswer).toContainText(SLOW_ANSWER, { timeout: 30_000 });
  for (const row of [replayedPrompt, replayedAnswer]) {
    await expect(row.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
    await expect(row).not.toContainText("Incomplete turn");
  }

  await openRailRecents(page);
  await railRow(page, "Bravo").locator("button.recent-conversation").click();
  await expect(page.locator(".session-bar__title")).toHaveText("Bravo", { timeout: 30_000 });
  await composer(page).fill("Bravo can still be sent to");
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
});

test("a pre-request loader failure resends once and preserves newer intent across navigation", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one browser proves exact resend admission");
  test.setTimeout(180_000);
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, PREFERENCES);

  let runtimeRequestCount = 0;
  let releaseRetryRuntime = (): void => {};
  let markRetryRuntimeRequested = (): void => {};
  const retryRuntimeHeld = new Promise<void>((resolve) => { releaseRetryRuntime = resolve; });
  const retryRuntimeRequested = new Promise<void>((resolve) => { markRetryRuntimeRequested = resolve; });
  const endpoint = await mockEndpoint(context);

  await page.goto("/#chat");
  await waitForShellSettled(page);
  await connectEndpointAndPin(page);
  await rename(page, "Recoverable request");
  const sourceUrl = page.url();

  await context.route(await runtimeEntry(page), async (route) => {
    runtimeRequestCount += 1;
    if (runtimeRequestCount === 1) {
      await route.abort("failed");
      return;
    }
    const response = await route.fetch();
    markRetryRuntimeRequested();
    await retryRuntimeHeld;
    await route.fulfill({ response });
  });

  await send(page, RECOVER_PROMPT);
  const resend = page.getByRole("button", { name: "Send this prompt again" });
  await expect(resend).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("article", { name: "Airship message — request failed" })).toBeVisible();
  await expect(page.getByRole("banner")).toContainText(/local state was kept/i);
  await expect(page.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  expect(endpoint.requests.filter((prompt) => prompt.endsWith(RECOVER_PROMPT))).toHaveLength(0);

  await resend.click();
  await retryRuntimeRequested;
  await composer(page).fill(NEWER_PROMPT);
  await rail(page).locator('button[aria-label="New conversation"]').click();
  await expect.poll(() => page.url(), { timeout: 30_000 }).not.toBe(sourceUrl);
  await rename(page, "Resend observer");
  releaseRetryRuntime();

  await expect.poll(
    () => endpoint.requests.filter((prompt) => prompt.endsWith(RECOVER_PROMPT)).length,
    { timeout: 40_000 },
  ).toBe(1);
  await openRailRecents(page);
  await railRow(page, "Recoverable request").locator("button.recent-conversation").click();
  await expect(page.locator(".message.assistant").last()).toContainText(RECOVER_ANSWER, { timeout: 40_000 });
  await expect(composer(page)).toHaveValue(NEWER_PROMPT);

  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message.assistant").last()).toContainText(NEWER_ANSWER, { timeout: 40_000 });
  expect(endpoint.requests.filter((prompt) => prompt.endsWith(RECOVER_PROMPT))).toHaveLength(1);
  expect(endpoint.requests.filter((prompt) => prompt.endsWith(NEWER_PROMPT))).toHaveLength(1);
});

test("a pre-request image failure resends its exact composer intent once", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one browser proves paired attachment ownership");
  test.setTimeout(180_000);
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, PREFERENCES);

  let runtimeRequestCount = 0;
  const endpoint = await mockEndpoint(context);
  await page.goto("/#chat");
  await waitForShellSettled(page);
  await connectEndpointAndPin(page);
  await context.route(await runtimeEntry(page), async (route) => {
    runtimeRequestCount += 1;
    if (runtimeRequestCount === 1) await route.abort("failed");
    else await route.fulfill({ response: await route.fetch() });
  });

  await page.locator('input[aria-label="Attach image"]').setInputFiles({
    name: "recovery.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  });
  await send(page, IMAGE_RECOVER_PROMPT);
  const resend = page.getByRole("button", { name: "Send this prompt again" });
  await expect(resend).toBeVisible({ timeout: 30_000 });
  await expect(composer(page)).toHaveValue(IMAGE_RECOVER_PROMPT);
  await expect(page.getByRole("group", { name: "Pending attachments" })).toContainText("recovery.png");

  await resend.click();
  await expect(page.locator(".message.assistant").last()).toContainText(IMAGE_RECOVER_ANSWER, { timeout: 40_000 });
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("group", { name: "Pending attachments" })).toHaveCount(0);
  expect(endpoint.requests.filter((prompt) => prompt.endsWith(IMAGE_RECOVER_PROMPT))).toHaveLength(1);
});

test("a reprojected stopped turn keeps its genuine durable warning", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one browser proves the disposition");
  test.setTimeout(180_000);
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, PREFERENCES);
  const endpoint = await mockEndpoint(context);

  await page.goto("/#chat");
  await waitForShellSettled(page);
  await setProfilePresentationDensity(page, "Minimal");
  await connectEndpointAndPin(page);
  const alphaUrl = page.url();
  await rename(page, "Alpha stopped");
  await send(page, SLOW_PROMPT);
  await endpoint.slowRequested;
  await expect(page.getByRole("button", { name: "Stop turn" })).toBeVisible({ timeout: 30_000 });

  await rail(page).locator('button[aria-label="New conversation"]').click();
  await expect.poll(() => page.url(), { timeout: 30_000 }).not.toBe(alphaUrl);
  await rename(page, "Bravo observer");
  await openRailRecents(page);
  await railRow(page, "Alpha stopped").locator("button.recent-conversation").click();
  await expect(page.locator(".session-bar__title")).toHaveText("Alpha stopped", { timeout: 30_000 });

  const liveAnswer = page.locator('[data-transcript-card][data-message-role="assistant"]').last();
  await expect(liveAnswer.getByRole("group", { name: "Durable turn disposition" })).toHaveCount(0);
  await page.getByRole("button", { name: "Stop turn" }).click();
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0, { timeout: 30_000 });

  // Leave and return only after cancellation so these assertions read the
  // journal projection, not merely the optimistic cards rewritten in-place.
  await openRailRecents(page);
  await railRow(page, "Bravo observer").locator("button.recent-conversation").click();
  await openRailRecents(page);
  await railRow(page, "Alpha stopped").locator("button.recent-conversation").click();
  const prompt = page.locator('[data-transcript-card][data-message-role="user"]').last();
  const answer = page.locator('[data-transcript-card][data-message-role="assistant"]').last();
  for (const row of [prompt, answer]) {
    const disposition = row.getByRole("group", { name: "Durable turn disposition" });
    await expect(disposition).toContainText(/cancelled turn/i);
    await expect(disposition).toContainText(/excluded from provider context/i);
  }
  await expect(answer).toHaveAttribute("aria-label", "Airship message");
  await expect(answer).not.toHaveAttribute("data-turn-failed", "true");
  endpoint.release();
});


test("a failed turn keeps its journal truth and recovery action after reprojection", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one browser proves the disposition");
  test.setTimeout(180_000);
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, PREFERENCES);
  await mockEndpoint(context);

  await page.goto("/#chat");
  await waitForShellSettled(page);
  await connectEndpointAndPin(page);
  await rename(page, "Failed turn");
  await send(page, FAIL_PROMPT);
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Send this prompt again" })).toBeVisible({ timeout: 30_000 });

  await rail(page).locator('button[aria-label="New conversation"]').click();
  await rename(page, "Failure observer");
  await openRailRecents(page);
  await railRow(page, "Failed turn").locator("button.recent-conversation").click();

  const prompt = page.locator('[data-transcript-card][data-message-role="user"]').last();
  const answer = page.locator('[data-transcript-card][data-message-role="assistant"]').last();
  for (const row of [prompt, answer]) {
    const disposition = row.getByRole("group", { name: "Durable turn disposition" });
    await expect(disposition).toContainText(/failed turn/i);
    await expect(disposition).toContainText(/excluded from provider context/i);
  }
  await expect(answer).toHaveAttribute("aria-label", "Airship message — failed turn");
  await expect(answer).toHaveAttribute("data-turn-failed", "true");
  await expect(page.getByRole("button", { name: "Send this prompt again" })).toBeVisible();
});
