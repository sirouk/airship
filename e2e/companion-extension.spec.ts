import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { resolve } from "node:path";

const extensionPath = resolve("extension/build/development/chromium");
const browserChannel = process.env.AIRSHIP_COMPANION_BROWSER_CHANNEL ?? "chromium";

function launchCompanion(profile: string) {
  return chromium.launchPersistentContext(profile, {
    channel: browserChannel,
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
}

test("the real Chromium companion reports, computes, and stores only after opt-in", async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "One real extension-host acceptance journey is sufficient.");
  test.setTimeout(60_000);

  let context: BrowserContext | undefined;
  try {
    context = await launchCompanion(testInfo.outputPath("companion-profile"));
    // Wait for the installed extension before navigating the page it must inject.
    if (!context.serviceWorkers().length) await context.waitForEvent("serviceworker", { timeout: 10_000 });
    const page = await context.newPage();
    await page.goto("http://127.0.0.1:4173/#connection");
    // The installed shell reloads once under its service worker before render.
    await expect(page.locator(".provider-fabric")).toBeVisible();

    const hello = await companionRequest(page, { kind: "hello" });
    expect(hello).toMatchObject({
      kind: "hello",
      version: "1.1.1",
      capabilities: {
        storage: {
          state: "available",
          enabled: false,
          boundary: "ciphertext-cache-only",
        },
        compute: {
          state: "available",
          execution: "extension-background",
        },
      },
    });

    const worker = context.serviceWorkers()[0]
      ?? await context.waitForEvent("serviceworker", { timeout: 10_000 });
    const workerUrl = new URL(worker.url());
    const extensionOrigin = `${workerUrl.protocol}//${workerUrl.host}`;
    const popup = await context.newPage();
    await popup.goto(`${extensionOrigin}/popup.html`);
    await expect(popup.locator("[data-build-channel]")).toHaveText("Development channel");
    await expect(popup.locator("[data-caller-rules]")).toContainText("http://localhost:4173/");
    await expect(popup.locator("[data-caller-rules]")).toContainText("http://127.0.0.1:4173/");
    await expect(popup.locator("[data-tab-state]")).toContainText(
      /caller allowlist|address is not available/u,
    );
    await expect(popup.locator("body")).not.toContainText("Provider relay is ready");
    await popup.locator("[data-cache-toggle]").check();
    await expect(popup.locator("[data-status]")).toHaveText("Extension-local encrypted cache is on.");

    const namespace = "n".repeat(43);
    const key = "k".repeat(43);
    const put = await companionRequest(page, {
      kind: "cache",
      operation: "put",
      namespace,
      key,
      data: btoa("ciphertext-fixture"),
      ciphertext: true,
    });
    expect(put).toMatchObject({ kind: "result", result: { stored: true } });
    expect(await companionRequest(page, {
      kind: "cache",
      operation: "list",
      namespace,
    })).toMatchObject({ kind: "result", result: { pages: [{ key, bytes: 18 }] } });
    expect(await companionRequest(page, {
      kind: "cache",
      operation: "get",
      namespace,
      key,
    })).toMatchObject({ kind: "result", result: { found: true, data: btoa("ciphertext-fixture") } });

    const digest = await companionRequest(page, {
      kind: "compute",
      operation: "sha256",
      data: btoa("airship"),
    });
    expect(digest).toMatchObject({
      kind: "result",
      result: { bytes: 7, digest: expect.stringMatching(/^sha256:[A-Za-z0-9_-]{43}$/u) },
    });

    await page.reload();
    await page.evaluate(() => { window.location.hash = "#capabilities"; });
    // The live Companion report now belongs to device Capabilities. The cache
    // protocol above already proves the exact one-page record; this card names
    // only the bridge state and operations that remain available after reload.
    const companion = page.locator(".capability-extension-surface");
    await expect(companion).toContainText("Airship Companion 1.1.1", { timeout: 15_000 });
    await expect(companion).toContainText(/Ciphertext cache\s*Enabled/u);
    await expect(companion).toContainText(/Background compute\s*sha256, cosine-top-k/u);
  } finally {
    await context?.close();
  }
});

for (const companion of [true, false]) {
  const source = companion ? "the Companion" : "local preview without an extension";
  test(`local ChatGPT sign-in uses ${source} only for public keys and asks again after identity-only consent`, async ({ baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "Compare both local signing key sources on Chromium.");
    test.setTimeout(60_000);
    const origin = new URL(baseURL!).origin;
    const profile = testInfo.outputPath("sign-in-profile");
    const context = companion ? await launchCompanion(profile) : await chromium.launchPersistentContext(profile);
    try {
      if (companion && !context.serviceWorkers().length) await context.waitForEvent("serviceworker", { timeout: 10_000 });
      const page = await context.newPage();
      const keys = await generateKeyPair("RS256");
      const jwk = await exportJWK(keys.publicKey);
      const client = "oaiapp_fixture";
      const issuer = "https://auth.openai.com";
      const headers = {
        "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "authorization,content-type",
      };
      let auth: URLSearchParams;
      let launches = 0, signingKeys = 0, exchanges = 0, catalogs = 0, revokes = 0;
      await context.route(origin + "/auth/chatgpt/keys", route => {
        expect(route.request().method()).toBe("GET");
        expect(route.request().headers().authorization).toBeUndefined();
        // A static loopback host has no Vite public-key route.
        if (companion) return route.fulfill({ status: 404 });
        signingKeys++;
        return route.fulfill({ json: { keys: [jwk] } });
      });
      // Cover both the extension worker and the sign-in popup; no live account or network.
      await context.route(/^https:\/\/(auth|api)\.openai\.com\//u, async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
        if (url.href === issuer + "/.well-known/jwks.json") {
          expect(companion).toBe(true);
          expect(request.serviceWorker()?.url()).toMatch(/^chrome-extension:/u);
          expect(request.headers().authorization).toBeUndefined();
          signingKeys++;
          return route.fulfill({ json: { keys: [jwk] } });
        }
        expect(request.serviceWorker()?.url() ?? "").not.toMatch(/^chrome-extension:/u);
        if (url.pathname === "/api/accounts/authorize") {
          launches++;
          auth = url.searchParams;
          expect(auth.get("client_id")).toBe(launches === 1 ? "dynamic_agent_client" : client);
          expect(auth.get("prompt")).toBe(launches === 1 ? null : "consent");
          expect(auth.get("redirect_uri")).toBe(origin + "/auth/callback");
          const query = new URLSearchParams({ state: auth.get("state")!, code: "fixture-" + launches, client_id: client });
          return route.fulfill({ status: 302, headers: { location: origin + "/auth/callback?" + query } });
        }
        if (url.pathname === "/api/accounts/oauth/token") {
          exchanges++;
          expect(new URLSearchParams(request.postData()!).get("code")).toBe("fixture-" + exchanges);
          const jwt = await new SignJWT({ nonce: auth.get("nonce") }).setProtectedHeader({ alg: "RS256" })
            .setSubject("test-only").setIssuer(issuer).setAudience(client).setExpirationTime("5m").sign(keys.privateKey);
          return route.fulfill({ headers, json: {
            id_token: jwt, token_type: "Bearer", access_token: "fixture-access", refresh_token: "fixture-rotation",
            expires_in: 3600, scope: exchanges === 1 ? "openid profile email" : auth.get("scope"),
          } });
        }
        if (url.pathname === "/api/accounts/oauth/revoke") {
          revokes++;
          return route.fulfill({ headers, status: 200, body: "" });
        }
        if (url.pathname === "/v1/models") {
          catalogs++;
          return route.fulfill({ headers, json: {
            models: [{ slug: "test-catalog", display_name: "Fixture model", visibility: "list" }],
          } });
        }
        return route.abort();
      });
      await page.goto(origin + "/#connection");
      const button = page.getByRole("button", { name: "Continue with ChatGPT", exact: true });
      await button.click();
      await expect(page.locator(".provider-plan-card [role=alert]")).toContainText("Plan access");
      expect(catalogs).toBe(0);
      await button.click();
      const dialog = page.getByRole("dialog", { name: /using your ChatGPT plan/iu });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Got it" }).click();
      await expect(page.locator("article.provider-connection", { hasText: "ChatGPT plan" })).toBeVisible();
      expect({ launches, signingKeys, exchanges, catalogs, revokes }).toEqual({
        launches: 2, signingKeys: 2, exchanges: 2, catalogs: 1, revokes: 1,
      });
    } finally {
      await context.close();
    }
  });
}

async function companionRequest(page: Page, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  return page.evaluate(async (requestFields) => {
    const id = crypto.randomUUID();
    return await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        window.removeEventListener("message", listener);
        rejectPromise(new Error("companion timeout"));
      }, 5_000);
      const listener = (event: MessageEvent<unknown>) => {
        if (event.source !== window || event.origin !== location.origin) return;
        const value = event.data;
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const record = value as Record<string, unknown>;
        if (record.airshipCompanion !== 1 || record.from !== "extension" || record.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener("message", listener);
        resolvePromise(record);
      };
      window.addEventListener("message", listener);
      window.postMessage({
        airshipCompanion: 1,
        from: "page",
        id,
        ...requestFields,
      }, location.origin);
    });
  }, fields);
}
