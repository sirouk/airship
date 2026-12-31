import { expect, test, type Page, type Route } from "@playwright/test";

const DISPLAY_PREFERENCES = JSON.stringify({
  mode: "dark",
  typeScale: "default",
  density: "comfortable",
  corners: "subtle",
  bodyFont: "system-sans",
  vaultBackend: "ephemeral",
  approvalMode: "ask-first",
});

const STOCK_CLOUD_PROVIDERS = Object.freeze([
  ["openai", "OpenAI"],
  ["anthropic", "Anthropic"],
  ["xai", "xAI"],
  ["chutes", "Chutes"],
  ["venice", "Venice E2EE"],
  ["phala", "Phala"],
] as const);

test.beforeEach(async ({ page }) => {
  await page.addInitScript((preferences) => {
    localStorage.setItem("airship.display-preferences.v1", preferences);
  }, DISPLAY_PREFERENCES);
});

async function openProviders(page: Page): Promise<void> {
  await page.goto("/#connection");
  await expect(page).toHaveURL(/#connection$/u);
  await expect(page.locator(".topbar-destination")).toHaveText("Providers");
  await expect(page.getByRole("heading", { name: "Cloud and local models", level: 2 })).toBeVisible();
  await expect(page.locator(".provider-fabric")).toBeVisible();
}

function customProviderForm(page: Page) {
  return page.locator("form.provider-setup-card--custom");
}

test("Providers exposes six API-key presets and a separate local ChatGPT plan option", async ({ page }) => {
  await openProviders(page);

  const main = page.getByRole("main");
  await expect(main.getByRole("tablist")).toHaveCount(0);
  await expect(main.locator('a[href="#account"]')).toHaveCount(0);
  await expect(main.getByRole("tab", { name: /OAuth|Account/u })).toHaveCount(0);

  const localPlan = new URL(page.url()).origin === "http://127.0.0.1:4173";
  await expect(main.getByRole("button", { name: "Continue with ChatGPT" })).toHaveCount(localPlan ? 1 : 0);
  await expect(page.locator(".provider-fabric__cloud-grid > .provider-setup-card")).toHaveCount(STOCK_CLOUD_PROVIDERS.length);
  await expect(page.locator(".provider-fabric__cloud-grid input:visible")).toHaveCount(0);
  for (const [id, label] of STOCK_CLOUD_PROVIDERS) {
    const choice = page.locator(`button[aria-controls="provider-setup-${id}"]`);
    await expect(choice).toContainText(label);
    await choice.click();
    await expect(choice).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".provider-fabric__cloud-grid input[type=password]:visible")).toHaveCount(1);
    const card = page.locator(`#provider-setup-${id}`);
    await expect(card.getByRole("heading", { name: label, level: 4, exact: true })).toBeVisible();
    const keyLabel = id === "venice" ? "Venice" : label;
    await expect(card.getByLabel(`${keyLabel} API key · page memory only`, { exact: true })).toHaveAttribute("type", "password");
    await expect(card.getByRole("checkbox", { name: /I accept this browser-direct credential boundary/u })).toBeVisible();
    await expect(card.getByRole("button", { name: `Connect ${label}`, exact: true })).toBeDisabled();
    await expect(card.getByText("API key · page memory", { exact: true })).toBeVisible();
  }

  const phala = page.locator("#provider-setup-phala");
  await expect(phala.getByText(/Phala recommends server-side keys.*own key.*build you trust/u)).toBeVisible();
  await expect(phala.getByText(/Intel TDX gateway release, not the upstream model, GPU or NVLink/u)).toBeVisible();
  await phala.locator("summary").click();
  await expect(phala.getByText(/catalog is public.*OHTTP v3.*No plaintext fallback/u)).toBeVisible();
  await expect(customProviderForm(page)).toBeHidden();
  await page.locator(".provider-custom-disclosure > summary").click();
  await expect(customProviderForm(page).getByRole("heading", {
    name: "OpenAI-compatible endpoint",
    level: 4,
  })).toBeVisible();
});

test("the optional local gateway follows cloud presets and custom endpoints, without a provider sign-in", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 500 });
  await openProviders(page);
  const gateway = page.locator(".provider-gateway-disclosure");
  const summary = gateway.locator("summary").first();
  const form = gateway.locator("#provider-setup-ccs-cliproxy");
  await expect(form).toBeHidden();
  await expect(page.locator(".provider-custom-disclosure + .provider-gateway-disclosure")).toHaveCount(1);
  await expect(summary).toContainText("Optional local gateway · CCS / CLIProxy");
  await summary.click();
  await expect(form.getByLabel("Gateway key · page memory only")).toHaveAttribute("type", "password");
  await expect(form).toContainText("This does not sign you in to any provider");
  await expect(form.getByRole("checkbox", { name: /Text only/u })).not.toBeChecked();
  await expect(form.getByRole("checkbox", { name: /can forward prompts and files/u })).not.toBeChecked();
  await expect(form.getByRole("button", { name: "Connect CCS / CLIProxy" })).toBeDisabled();
  expect(await gateway.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test("Phala keeps optional serving claims separate from gateway verification", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 500 });
  // Replace only the encrypted channel. Keep the real fabric, transport, run record and UI.
  await page.route("https://inference.phala.com/**", route => route.abort());
  await page.route(/\/(?:src\/inference\/providers\/phala-e2ee\.ts|assets\/phala-e2ee-[\w-]+\.js)(?:\?.*)?$/u,
    route => route.fulfill({ contentType: "application/javascript", body: `
      export function createPhalaChannel() {
        const model = "test/tee";
        let checks = 0;
        return {
          async fetch(url, init) {
            if (init.method === "GET") return Response.json({ data: [
              { id: model, is_tee: true, supported_endpoints: ["/v1/chat/completions"] }
            ] });
            const frame = { choices: [{ delta: { content: "Synthetic reply" }, finish_reason: "stop" }] };
            return new Response("data: " + JSON.stringify(frame) + "\\n\\ndata: [DONE]\\n\\n",
              { headers: { "content-type": "text/event-stream" } });
          },
          evidence(response, model, decryptedChunks) {
            return { model, checkedAt: new Date().toISOString(), decryptedChunks,
              mrTd: "1".repeat(96), composeHash: "2".repeat(64) };
          },
          async audit() {
            if (++checks === 1) return { gpuArch: "BLACKWELL", gpuCount: 8, switchCount: 0,
              acceleratorStatus: "asserted", acceleratorSource: "provider_asserted", upstreamRequestDiffers: true };
            if (checks === 2) return { acceleratorStatus: "refuted", acceleratorSource: "verifier_derived" };
            if (checks === 3) return { acceleratorStatus: "unknown" };
            throw new Error("private diagnostic");
          }
        };
      }` }));
  await openProviders(page);
  const form = page.locator("#provider-setup-phala");
  await page.locator('button[aria-controls="provider-setup-phala"]').click();
  await form.getByLabel(/Phala API key/u).fill("test-only");
  await form.getByRole("checkbox").check();
  await form.getByRole("button", { name: "Connect Phala" }).click();
  const connection = page.getByRole("article", { name: "Phala", exact: true });
  const check = connection.getByRole("button", { name: "Check serving receipt" });
  await expect(connection).toContainText("Catalog only");
  await expect(connection).toContainText("First message checks access");
  await connection.getByText("Public catalog · no encrypted reply yet").click();
  await expect(check).toHaveCount(0);
  await connection.getByRole("button", { name: "Phala model for a new pinned conversation" }).click();
  await page.getByRole("option", { name: "test/tee", exact: true }).click();
  await connection.getByRole("button", { name: "Use in new conversation" }).click();
  await page.getByRole("combobox", { name: "Message Airship" }).fill("Synthetic request");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: /^Intel TDX gateway\. Provider phala/u })).toBeVisible();
  await page.evaluate(() => { window.location.hash = "#connection"; });
  await connection.getByText("Last reply · TDX gateway details").click();
  const status = connection.locator("details [role=status]");
  await expect(status).toBeEmpty();
  await check.click();
  await expect(status).toContainText("Phala reports:");
  await expect(status).toContainText("BLACKWELL");
  await expect(status.locator("dl div", { hasText: "NVSwitches" }).locator("dd")).toHaveText("0");
  await expect(status).toContainText("Reported complete");
  await expect(status).toContainText("Provider assertion");
  await expect(status).toContainText("Gateway forwarded a different request body");
  await expect(status).toContainText("does not independently verify GPUs or NVLink");
  expect(await connection.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await check.click();
  await expect(status).toContainText("Reported incomplete");
  await expect(status).toContainText("Verifier assessment");
  await expect(status).not.toContainText("BLACKWELL");
  await check.click();
  await expect(status).toContainText("Unconfirmed");
  await check.click();
  await expect(status).toHaveText("Serving receipt not verified. Encrypted reply unchanged.");
  await expect(connection).not.toContainText("private diagnostic");
});

test("a local callback clears its query and returns only to the waiting page", async ({ page, context, baseURL }) => {
  test.skip(baseURL !== "http://127.0.0.1:4173", "Root-path local OSS build only");
  await openProviders(page);
  const state = "a".repeat(43);
  const callback = await context.newPage();
  await page.evaluate((registration) => {
    const channel = new BroadcastChannel("airship-chatgpt-" + registration);
    channel.onmessage = (event) => {
      const query = new URLSearchParams(event.data);
      if (query.get("state") === registration && query.get("error") === "access_denied") {
        document.body.dataset.callbackAcknowledged = "yes";
      }
      channel.close();
    };
  }, state);
  await callback.goto(`/auth/callback?state=${state}&error=access_denied`);
  await expect(callback).toHaveURL(baseURL + "/auth/callback");
  await expect(callback.locator("main")).toHaveCount(0);
  await expect(page.locator("body")).toHaveAttribute("data-callback-acknowledged", "yes");
  await callback.close();
});

test("a real custom OpenAI-compatible form submits with Enter and discovers its live model catalog", async ({ page }) => {
  const catalogUrl = "https://models.e2e.example/v1/models";
  let catalogReads = 0;
  await page.route(catalogUrl, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await cors(route, 204, "");
      return;
    }
    catalogReads += 1;
    expect(route.request().headers().authorization).toBe("Bearer sk-custom-enter-e2e");
    await cors(route, 200, JSON.stringify({
      object: "list",
      data: [{
        id: "custom-chat-e2e",
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        supported_features: ["tools", "reasoning"],
      }],
    }), "application/json");
  });

  await openProviders(page);
  await page.locator(".provider-custom-disclosure > summary").click();
  const form = customProviderForm(page);
  await form.getByLabel("Provider name", { exact: true }).fill("E2E Custom");
  await form.getByLabel("API base URL · HTTPS", { exact: true }).fill("https://models.e2e.example/v1/");
  const key = form.getByLabel("API key · page memory only", { exact: true });
  await key.fill("sk-custom-enter-e2e");
  await form.getByRole("checkbox", { name: /I understand this tab sends the key directly/u }).check();

  // The credential is read from the input ref. It is not a successful-control
  // name that a browser could serialize into an accidental form submission.
  expect(await key.evaluate((input) => input.hasAttribute("name"))).toBe(false);
  await expect(form.getByRole("button", { name: "Connect custom endpoint" })).toBeEnabled();

  await key.press("Enter");

  const connections = page.getByRole("group", { name: "Connected inference providers" });
  const connected = connections.locator("article.provider-connection").filter({ hasText: "E2E Custom" });
  await expect(connected.getByRole("heading", { name: "E2E Custom", level: 3 })).toBeVisible();
  await expect(connected).toContainText("Page memory only");
  await expect(page.locator('.provider-fabric__notice[role="status"]'))
    .toContainText("E2E Custom is connected in page memory with 1 reported model");
  await expect(page).toHaveURL(/#connection$/u);
  expect(catalogReads).toBe(1);
});

test("custom validation routes the error to its exact field and preserves the unnamed credential", async ({ page }) => {
  await openProviders(page);
  await page.locator(".provider-custom-disclosure > summary").click();
  const form = customProviderForm(page);
  await form.getByLabel("Provider name", { exact: true }).fill("Unsafe transport");
  const baseUrl = form.getByLabel("API base URL · HTTPS", { exact: true });
  await baseUrl.fill("http://provider.e2e.example/v1/");
  const key = form.getByLabel("API key · page memory only", { exact: true });
  await key.fill("sk-preserved-after-validation");
  await form.getByRole("checkbox", { name: /I understand this tab sends the key directly/u }).check();

  // Enter exercises the form submit path. HTTP is syntactically a URL, so the
  // product validator, rather than the browser's native required check, owns
  // the refusal and its focus destination.
  await key.press("Enter");

  const error = form.locator(".provider-setup-card__error");
  await expect(error).toContainText("Provider base URL must use HTTPS.");
  await expect(error).toContainText("Correct the marked field");
  await expect(baseUrl).toHaveAttribute("aria-invalid", "true");
  await expect(baseUrl).toBeFocused();
  await expect(key).toHaveValue("sk-preserved-after-validation");
  expect(await key.evaluate((input) => input.hasAttribute("name"))).toBe(false);
  await expect(page.getByRole("group", { name: "Connected inference providers" })).toHaveCount(0);
});

test("local provider discovery keeps the full provider setup surface available", async ({ page }) => {
  await mockOllama(page);
  await openProviders(page);

  const ollama = page.locator('.provider-setup-card.local[data-provider="ollama"]');
  await expect(ollama.getByLabel("Endpoint · loopback allowlist only")).toHaveValue("http://127.0.0.1:11434");
  await ollama.getByRole("button", { name: "Check Ollama", exact: true }).click();

  const connections = page.getByRole("group", { name: "Connected inference providers" });
  const connected = connections.locator("article.provider-connection").filter({ hasText: "Ollama" });
  await expect(connected.getByRole("heading", { name: "Ollama", level: 3 })).toBeVisible();
  await expect(connected).toContainText("This machine · loopback");
  await page.locator('button[aria-controls="provider-setup-openai"]').click();
  await expect(page.locator("#provider-setup-openai")).toBeVisible();
  await expect(page.locator(".provider-custom-disclosure > summary")).toBeVisible();

  const capabilities = connected.getByRole("group", { name: "Capabilities reported for the selected model" });
  /*
   * The same card, one gesture apart, used to contradict itself.
   *
   * Measured on the built tree at 3114a9b against this exact catalog: the card
   * opened reading "The model catalog did not report capabilities", and
   * choosing a model in the picker directly above it — no reload — printed
   * Text input, Text output and Tools from the catalog the sentence had just
   * blamed. The card opens with nothing selected; that is what the sentence
   * was describing, and it named the wrong cause for it.
   */
  await expect(capabilities).toHaveText("Choose a model to see its reported capabilities");

  const model = connected.getByRole("button", { name: "Ollama model for a new pinned conversation" });
  await model.click();
  await page.getByRole("listbox", { name: "Ollama model for a new pinned conversation" })
    .getByRole("option", { name: "gemma3:latest", exact: true })
    .click();
  await expect(capabilities).toContainText("Text input");
  await expect(capabilities).toContainText("Text output");
  await expect(capabilities).toContainText("Tools");
  await expect(capabilities).not.toContainText("did not report capabilities");
});

test("switching provider forms isolates credentials and acknowledgements", async ({ page }) => {
  await openProviders(page);
  const openAi = page.locator('button[aria-controls="provider-setup-openai"]');
  await openAi.click();
  const first = page.locator("#provider-setup-openai");
  const second = page.locator("#provider-setup-anthropic");
  await first.locator("input[type=password]").fill("test-draft");
  await first.getByRole("checkbox").check();
  await page.locator('button[aria-controls="provider-setup-anthropic"]').click();
  await expect(first).toBeHidden();
  await expect(second.locator("input[type=password]")).toHaveValue("");
  await expect(second.getByRole("checkbox")).not.toBeChecked();
  await openAi.click();
  await expect(second).toBeHidden();
  await expect(first.locator("input[type=password]")).toHaveValue("test-draft");
  await expect(first.getByRole("checkbox")).toBeChecked();
  await openAi.click();
  await expect(first).toBeHidden();
});

test("every cloud provider form is reachable by keyboard alone", async ({ page }) => {
  await openProviders(page);

  const expected = ["custom", ...STOCK_CLOUD_PROVIDERS.map(([id]) => `provider-setup-${id}`)];
  const reached = new Set<string>();
  await page.locator(".provider-choice").first().focus();

  for (let step = 0; step < 60 && reached.size < expected.length; step += 1) {
    const card = await page.evaluate(() => {
      const owner = document.activeElement?.closest<HTMLElement>(".provider-setup-card");
      if (!owner) return "";
      return owner.id || (owner.classList.contains("provider-setup-card--custom") ? "custom" : "");
    });
    if (card && await page.locator("input:focus").count()) reached.add(card);
    if (await page.locator(".provider-choice:focus").count()) await page.keyboard.press("Enter");
    if (await page.locator(".provider-custom-disclosure > summary:focus").count()) await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
  }

  expect([...reached].sort()).toEqual([...expected].sort());
});

test("the Providers setup stays contained and its actions keep the pointer-appropriate control floor", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await openProviders(page);
  await page.locator(".provider-custom-disclosure > summary").click();

  const geometry = await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>(".provider-fabric");
    const grid = document.querySelector<HTMLElement>(".provider-fabric__cloud-grid");
    const cards = [...document.querySelectorAll<HTMLElement>(".provider-choice, .provider-setup-card--custom")];
    return {
      documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      surfaceOverflow: surface ? surface.scrollWidth - surface.clientWidth : Number.POSITIVE_INFINITY,
      gridOverflow: grid ? grid.scrollWidth - grid.clientWidth : Number.POSITIVE_INFINITY,
      cards: cards.map((card) => {
        const box = card.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width };
      }),
    };
  });

  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.surfaceOverflow).toBeLessThanOrEqual(1);
  expect(geometry.gridOverflow).toBeLessThanOrEqual(1);
  expect(geometry.cards).toHaveLength(STOCK_CLOUD_PROVIDERS.length + 1);
  for (const [index, card] of geometry.cards.entries()) {
    expect(card.left, `cloud card ${index} stays inside the viewport`).toBeGreaterThanOrEqual(-1);
    expect(card.right, `cloud card ${index} stays inside the viewport`).toBeLessThanOrEqual(321);
    expect(card.width, `cloud card ${index} has a measurable width`).toBeGreaterThan(0);
  }

  for (const [id] of STOCK_CLOUD_PROVIDERS) {
    await page.locator(`button[aria-controls="provider-setup-${id}"]`).click();
    const card = page.locator(`#provider-setup-${id}`);
    const box = await card.boundingBox();
    expect(box!.width).toBeGreaterThan(0);
    expect(box!.x).toBeGreaterThanOrEqual(-1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(321);
    expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    const action = await card.getByRole("button", { name: /^Connect /u }).boundingBox();
    expect(action!.height).toBeGreaterThanOrEqual(await page.evaluate(() => matchMedia("(pointer: coarse)").matches ? 44 : 40));
  }
  const actions = page.locator(".provider-choice, .provider-setup-card--custom > button");
  await expect(actions).toHaveCount(STOCK_CLOUD_PROVIDERS.length + 1);
  const controlFloor = await page.evaluate(() => matchMedia("(pointer: coarse)").matches ? 44 : 40);
  for (let index = 0; index < await actions.count(); index += 1) {
    const box = await actions.nth(index).boundingBox();
    expect(box?.height ?? 0, `cloud action ${index} control height`).toBeGreaterThanOrEqual(controlFloor);
  }
});

async function mockOllama(page: Page): Promise<void> {
  await page.route("http://127.0.0.1:11434/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "OPTIONS") {
      await cors(route, 204, "");
      return;
    }
    if (url.pathname === "/api/version") {
      await cors(route, 200, JSON.stringify({ version: "0.12.3" }), "application/json");
      return;
    }
    if (url.pathname === "/api/tags") {
      await cors(route, 200, JSON.stringify({
        models: [{
          name: "gemma3:latest",
          size: 3_338_801_804,
          digest: "sha256:providers-current-acceptance",
          modified_at: "2026-07-20T00:00:00Z",
          capabilities: ["completion", "tools"],
          details: {
            format: "gguf",
            family: "gemma3",
            parameter_size: "4.3B",
            quantization_level: "Q4_K_M",
          },
        }],
      }), "application/json");
      return;
    }
    await cors(route, 404, "not found");
  });
}

async function cors(route: Route, status: number, body: string, contentType = "text/plain"): Promise<void> {
  await route.fulfill({
    status,
    body,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization,content-type,x-api-key,anthropic-version",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Content-Type": contentType,
    },
  });
}
