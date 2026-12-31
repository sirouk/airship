import { createServer, get } from "node:http";
import { once } from "node:events";
import { chromium, expect, test, type Browser, type Route } from "@playwright/test";
import { chutesLogin } from "../scripts/chutes-preview.mjs";

const origin = "http://localhost:4173";
const numeric = "http://127.0.0.1:4173";
const callback = origin + "/auth/chutes/callback";
const client = "cid_airship_test_only";
const access = "cak_fixture_grant";

for (const appOrigin of [origin, numeric]) test(`local Chutes sign-in cancels, handles denied consent and pins the authorized model at ${appOrigin}`, async ({ baseURL, viewport, isMobile, hasTouch }) => {
  const calls: string[] = [];
  const relays: boolean[] = [];
  let grants = 0;
  let catalogs = 0;
  const login = chutesLogin("csc_" + "x".repeat(32), client, async (url: unknown, init?: RequestInit) => {
    expect(url).toBe("https://api.chutes.ai/idp/token");
    const form = init?.body as URLSearchParams;
    expect(form.get("code")).toBe("fixture-approved");
    grants++;
    return Response.json({
      access_token: access, refresh_token: "fixture-refresh", expires_in: 3600,
      scope: "chutes:invoke profile", token_type: "bearer",
    });
  });
  // Serve the real login middleware separately so the normal preview needs
  // no registration. Forward the browser's own Host, Origin and Fetch Metadata.
  const server = createServer((req, res) => {
    const path = new URL(req.url!, origin).pathname;
    if (path === "/auth/chutes/return") {
      relays.push("http://" + req.headers.host === numeric
        && /^\/auth\/chutes\/return\?state=[a-zA-Z0-9_-]{43}$/u.test(req.url!)
        && !req.headers.referer);
    }
    if (path.startsWith("/auth/chutes/")) res.on("finish", () => calls.push(path.split("/").at(-1) + ":" + res.statusCode));
    return login(req, res, () => get(baseURL! + req.url!, response => {
      res.writeHead(response.statusCode!, response.headers);
      response.pipe(res);
    }).on("error", () => res.writeHead(502).end()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let browser: Browser | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback port");
    browser = await chromium.launch({
      args: [`--host-resolver-rules=MAP localhost:4173 127.0.0.1:${address.port}, MAP 127.0.0.1:4173 127.0.0.1:${address.port}`],
    });
    // The installed shell needs its navigation worker. Only the provider is simulated.
    const context = await browser.newContext({ viewport, isMobile, hasTouch });
    const page = await context.newPage();
    const checkStockWorker = async () => {
      if (await page.locator('script[type="module"][src^="/assets/"]').count()) {
        expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
      }
    };
    const directory = "https://api.chutes.ai/e2e/instances/fixture";
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization" };
    const lookups: Route[] = [];
    let invocations = 0;
    await context.route(/^https:\/\/(api|llm)\.chutes\.ai\//u, async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/idp/authorize") {
        expect(url.searchParams.get("client_id")).toBe(client);
        expect(url.searchParams.get("redirect_uri")).toBe(callback);
        const state = url.searchParams.get("state");
        expect(state).toMatch(/^[\w-]{43}$/u);
        return route.fulfill({ contentType: "text/html", body:
          `<a href="${callback}?state=${state}&error=access_denied">Deny fixture</a>
           <a href="${callback}?state=${state}&code=fixture-approved">Approve fixture</a>` });
      }
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (request.method() !== "GET") {
        invocations++;
        return route.abort();
      }
      expect(request.headers().authorization === "Bearer " + access, "uses only the fixture grant").toBe(true);
      if (url.href === directory) {
        lookups.push(route); // Keep discovery pending until the composer is usable.
        return;
      }
      if (url.href !== "https://llm.chutes.ai/v1/models") return route.abort();
      catalogs++;
      return route.fulfill({ headers, json: { data: [{ id: "org/fixture", chute_id: "fixture" }] } });
    });
    // On a stock preview the callback host can already have its own
    // navigation worker. Exercise that return as well as a cold origin.
    if (appOrigin === numeric) {
      await page.goto(origin + "/#chat");
      await expect(page.getByRole("combobox", { name: "Message Airship" })).toBeVisible();
      await checkStockWorker();
    }
    await page.goto(appOrigin + "/#connection");
    expect(new URL(page.url()).origin).toBe(appOrigin);
    if (appOrigin === numeric) await expect(page.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
    await expect.poll(() => calls[0]).toBe("available:204");
    const card = page.locator("#provider-setup-chutes");
    await page.locator('button[aria-controls="provider-setup-chutes"]').click();
    const signIn = card.getByRole("button", { name: "Sign in to Chutes" });
    await expect(signIn).toBeEnabled();
    await checkStockWorker();
    await card.getByRole("button", { name: "Use an API key instead" }).click();
    await expect(card.locator("input[type=password]")).toBeVisible();
    await card.getByRole("button", { name: "Use Chutes sign-in" }).click();
    const open = async () => {
      const popup = context.waitForEvent("page");
      await signIn.click();
      const tab = await popup;
      await expect(tab.getByText("Approve fixture")).toBeVisible();
      return tab;
    };
    const cleared: string[] = [];
    function observeReturn(tab: typeof page) {
      tab.on("framenavigated", frame => {
        const url = new URL(frame.url());
        if (url.href === callback || url.href === numeric + "/auth/chutes/return") cleared.push(url.pathname);
      });
    }
    const cancelled = await open();
    await card.getByRole("button", { name: "Cancel sign-in" }).click();
    await expect.poll(() => calls).toContain("cancel:204");
    await expect(signIn).toBeEnabled();
    await expect(card.getByRole("status")).toContainText("Close the Chutes window");
    // COOP can leave the cross-origin popup outside Airship's control.
    // Even if the user then completes it, its flow is no longer valid.
    if (!cancelled.isClosed()) {
      await cancelled.getByText("Approve fixture").click();
      await expect.poll(() => calls).toContain("callback:400");
      await expect(cancelled).toHaveURL(callback);
      await expect(cancelled.getByRole("heading")).toHaveText("Sign-in expired or cancelled");
      await cancelled.close();
    }
    const denied = await open();
    observeReturn(denied);
    await expect(card.getByRole("status")).toHaveCount(0);
    await denied.getByText("Deny fixture").click();
    await expect(card.getByRole("alert")).toContainText(/Chutes sign-in/u);
    await expect.poll(() => denied.isClosed()).toBe(true);
    expect(grants).toBe(0);
    expect(catalogs).toBe(0);
    const approved = await open();
    observeReturn(approved);
    await approved.getByText("Approve fixture").click();
    await expect.poll(() => approved.isClosed()).toBe(true);
    const connected = page.locator("article.provider-connection", { hasText: "Chutes" });
    await connected.getByRole("button", { name: "Chutes model for a new pinned conversation" }).click();
    await page.getByRole("option", { name: "org/fixture", exact: true }).click();
    const activate = connected.getByRole("button", { name: "Use in new conversation" });
    const notice = "Activating a model checks it with Chutes. No message is sent.";
    await expect(connected.getByText(notice, { exact: true })).toBeVisible();
    await expect(activate).toHaveAccessibleDescription(notice);
    await expect(connected).not.toContainText("First message checks access");
    expect(lookups.length, "browsing the catalog is local").toBe(0);
    await activate.click();
    await expect.poll(() => lookups.length).toBe(1);
    await expect(page.getByRole("button", { name: /Chutes conversation model/u })).toContainText("org/fixture");
    const composer = page.getByRole("combobox", { name: "Message Airship" });
    const draft = "Editing while the endpoint check runs";
    await composer.fill(draft);
    await expect(composer).toHaveValue(draft);
    const [failed] = await Promise.all([
      page.waitForResponse(directory),
      lookups[0]!.fulfill({ status: 503, headers }),
    ]);
    expect(failed.status()).toBe(503);
    await expect(composer).toBeEditable();
    await expect(composer).toHaveValue(draft);
    expect(lookups.length).toBe(1);
    expect(invocations, "selecting a model must never send a prompt").toBe(0);
    expect(grants).toBe(1);
    expect(catalogs).toBe(1);
    expect(calls.filter(call => call === "callback:200")).toHaveLength(2);
    expect(relays).toEqual(appOrigin === numeric ? [true, true] : []);
    expect(cleared.filter(path => path.endsWith("/callback"))).toHaveLength(2);
    expect(cleared.filter(path => path.endsWith("/return"))).toHaveLength(appOrigin === numeric ? 2 : 0);
    expect(calls.filter(call => call.startsWith("finish:"))).toEqual(["finish:400", "finish:200"]);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    expect(storage).not.toMatch(/cak_fixture_grant|fixture-approved|fixture-refresh/u);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
});
