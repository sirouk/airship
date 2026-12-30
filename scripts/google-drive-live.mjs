import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { createServer } from "vite";
import { isolateDriveRun } from "./google-drive-live-scope.mjs";

// Standalone, not a Playwright Test project: never save a trace, screenshot,
// browser state, request dump, or failure context from the consent ceremony.
const mode = process.argv[2];
const live = mode === "--live";
const origin = "http://localhost:4193";
const folder = "Airship acceptance " + randomUUID();
const marker = "Airship round trip " + randomUUID();
const drive = "https://www.googleapis.com";
const timeout = 300_000;
let stage = "configuration";
let browser;
let server;
const permitted = isolateDriveRun(folder, marker);

function requireCheck(condition) {
  if (!condition) throw new Error();
}

async function checkCors(url, method, headers) {
  // OPTIONS only, no Authorization value or real file ID. A success here
  // does not prove the response exposes ETag or enforces If-Match.
  const response = await fetch(url, {
    method: "OPTIONS", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Origin: origin, "Access-Control-Request-Method": method, "Access-Control-Request-Headers": headers.join(",") },
  });
  await response.body?.cancel();
  const allowed = (name) => response.headers.get("access-control-allow-" + name)?.toLowerCase().split(/\s*,\s*/u) ?? [];
  requireCheck(response.ok && [origin, "*"].includes(response.headers.get("access-control-allow-origin"))
    && allowed("methods").includes(method.toLowerCase()) && headers.every((header) => allowed("headers").includes(header)));
}

async function openDrive() {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const gis = page.waitForResponse("https://accounts.google.com/gsi/client").catch(() => undefined);
  await page.goto(origin + "/#vault");
  await page.getByRole("heading", { name: "Connect your Google Drive" }).waitFor();
  requireCheck((await gis)?.ok());
  await page.waitForFunction(() => typeof globalThis.google?.accounts?.oauth2?.initTokenClient === "function");
  requireCheck(await page.getByRole("button", { name: "Recover with Google Drive" }).isEnabled());
  return page;
}

async function journey(reopen, address) {
  stage = "Google Identity Services preparation";
  const page = await openDrive();
  const counts = { folders: 0, uploads: 0, indexCommits: 0, ranges: 0, reads: 0 };
  let violation = false;
  // Do not let either browser read or write files outside this fresh run.
  await page.route(drive + "/**", async (route) => {
    const request = route.request();
    if (violation || !await permitted(request, reopen).catch(() => false)) {
      violation = true;
      stage = "test-folder isolation";
      await route.abort();
      return;
    }
    const url = new URL(request.url());
    const method = request.method();
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      counts.folders++;
    } else if (url.pathname.startsWith("/upload/drive/v3/files")) {
      const payload = request.postDataBuffer();
      if (method === "POST" && payload?.includes('"ciphertext"')) counts.uploads++;
    }
    await route.continue();
  });
  page.on("response", (response) => {
    if (!response.url().startsWith(drive + "/") || !response.ok()) return;
    const url = new URL(response.url());
    if (url.pathname.startsWith("/upload/drive/v3/files/") && response.request().method() === "PATCH") counts.indexCommits++;
    if (url.searchParams.get("alt") === "media") counts.reads++;
    if (response.status() === 206) counts.ranges++;
  });
  if (!reopen) {
    await page.getByRole("button", { name: "Create a new workspace" }).click();
    await page.getByLabel("New workspace folder").fill(folder);
    console.log("Save the displayed recovery key privately, confirm in Airship, then click Create with Google Drive. Use a test account.");
  } else {
    console.log("In the fresh browser, enter only the key just saved in Airship. Click Recover with Google Drive and choose the same account.");
  }
  stage = reopen ? "manual recovery and fresh Google consent" : "manual key confirmation and Google consent";
  await page.getByText("Google Drive · encrypted", { exact: true }).waitFor({ timeout });
  stage = "Drive contract and encrypted runtime adoption";
  await page.getByText("Encrypted runtime active", { exact: true }).waitFor({ timeout });
  await page.locator(".vault-view__configuration").filter({ hasText: folder }).waitFor();
  const checks = page.getByRole("list", { name: "Vault capability checks" });
  for (const label of ["Conditional create", "Compare and swap", "Exact ranges", "Encrypted journal", "Encrypted workspace"]) {
    await checks.getByRole("listitem").filter({ hasText: label }).getByText("Passed", { exact: true }).waitFor();
  }
  requireCheck(!violation && counts.folders === (reopen ? 0 : 3) && counts.ranges && counts.reads && counts.indexCommits);
  stage = reopen ? "read back encrypted conversation" : "commit encrypted conversation";
  await page.goto(address ?? origin + "/#chat");
  if (!reopen) {
    await page.getByRole("combobox", { name: "Message Airship" }).fill(marker);
    const before = { ...counts };
    await page.getByRole("button", { name: "Send message" }).click();
    await page.locator(".message.assistant").filter({ hasText: "deterministic demo provider" }).last().waitFor({ timeout });
    requireCheck(counts.uploads > before.uploads && counts.indexCommits > before.indexCommits);
  }
  await page.locator(".message.user").filter({ hasText: marker }).waitFor({ timeout });
  const url = page.url();
  requireCheck(!violation && /^#chat\/[0-9a-f-]{36}$/u.test(new URL(url).hash) && (!reopen || url === address));
  console.log(reopen ? "Recovered the exact saved conversation." : "Committed the test conversation.", counts);
  await page.context().close();
  return url;
}

try {
  if (!["--preflight", "--live"].includes(mode)) {
    console.error("Specify --preflight (no account or writes) or --live (interactive test account).");
    throw new Error();
  }
  if (live) {
    const id = process.env.VITE_GOOGLE_CLIENT_ID?.trim();
    if (!/^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/u.test(id ?? "") || id.startsWith("123456789012-")) {
      console.error("Set a real VITE_GOOGLE_CLIENT_ID for " + origin + ". No client secret.");
      throw new Error();
    }
    requireCheck(process.stdin.isTTY && !process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG);
    console.log("This creates a test folder and encrypted data in Google Drive. Airship trashes disposable probes only. Remove the folder manually.");
    console.log("Folder: " + folder);
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try { requireCheck(await input.question("Type CREATE to continue: ") === "CREATE"); }
    finally { input.close(); }
  } else {
    // Enables the normal UI only. No token client, popup or OAuth request.
    process.env.VITE_GOOGLE_CLIENT_ID = "123456789012-airship-browser-acceptance.apps.googleusercontent.com";
  }
  process.env.VITE_AIRSHIP_DEFAULT_VAULT_PROVIDER = "google-drive";
  stage = "loopback test server (close any process on localhost:4193)";
  server = await createServer({
    envDir: false, logLevel: "silent", base: "/",
    server: { host: "localhost", port: 4193, strictPort: true, open: false, hmr: false },
  });
  await server.listen();
  stage = "fresh browser";
  browser = await chromium.launch(live ? { headless: false, channel: "chrome" } : {});
  if (live) {
    const address = await journey(false);
    await journey(true, address);
    console.log("PASS: one-writer live Drive round trip. Remove only the named test folder manually if no longer needed.");
  } else {
    stage = "public Google Identity Services script";
    const page = await openDrive();
    stage = "unauthenticated Drive response";
    const status = await page.evaluate(async () => {
      const response = await fetch("https://www.googleapis.com/drive/v3/files?fields=nextPageToken&pageSize=1", {
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      });
      await response.body?.cancel();
      return response.status;
    });
    requireCheck(status === 401 || status === 403);
    stage = "public UserInfo and Drive CORS preflights";
    await Promise.all([
      checkCors("https://openidconnect.googleapis.com/v1/userinfo", "GET", ["authorization"]),
      checkCors(drive + "/drive/v3/files", "GET", ["authorization", "range"]),
      checkCors(drive + "/upload/drive/v3/files?uploadType=multipart", "POST", ["authorization", "content-type"]),
      checkCors(drive + "/upload/drive/v3/files/airship-preflight?uploadType=media", "PATCH", ["authorization", "content-type", "if-match"]),
    ]);
    console.log("PASS: real GIS loaded; anonymous Drive HTTP " + status + "; UserInfo and Drive CORS preflights passed. No consent, authorized reads or writes tested.");
  }
} catch {
  console.error("Drive acceptance stopped at: " + stage + ". No credential, key, account or response details logged.");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
}
