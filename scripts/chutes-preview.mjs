import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const origin = "http://localhost:4173";
const numeric = "http://127.0.0.1:4173";
const redirect = origin + "/auth/chutes/callback";
const issuer = "https://api.chutes.ai/idp/";
const scope = "profile chutes:invoke";
const nonce = () => randomBytes(32).toString("base64url");

// Opt-in, loopback preview only. No grant, code or verifier in browser storage.
// The random handle stays with the tab; the popup sees only the public state.
export function chutesLogin(secret, clientId = "cid_n2tusjazqmkkwon12jy3bo3u", exchange = fetch) {
  if (!/^csc_[a-zA-Z0-9_-]{24,256}$/u.test(secret) || !/^cid_[a-zA-Z0-9_-]{10,128}$/u.test(clientId)) {
    throw new Error("Set AIRSHIP_CHUTES_CLIENT_SECRET in the preview process, never in a VITE_ variable.");
  }
  const flows = new Map();
  return async (req, res, next) => {
    if (!req.url.startsWith("/auth/chutes/")) return next();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const reply = (status, body = {}) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const source = "http://" + req.headers.host;
    if ((source !== origin && source !== numeric) || !["127.0.0.1", "::1"].includes(req.socket.remoteAddress)) return reply(403);
    const url = new URL(req.url, source);
    if (url.pathname === "/auth/chutes/available" && req.method === "HEAD") {
      res.setHeader("X-Airship-Chutes", "1");
      return reply(204);
    }
    // The installed navigation worker applies the app's self-only script
    // policy. Serve the same fixed script with or without that worker.
    if (req.url === "/auth/chutes/return.js" && req.method === "GET") {
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.writeHead(200, { "Content-Type": "text/javascript;charset=UTF-8" });
      return res.end(`history.replaceState(null, "", location.pathname);
        const { state, relay } = document.currentScript.dataset;
        if (state && relay) {
          location.replace("${numeric}/auth/chutes/return?state=" + state);
        } else if (state) {
          const ch = new BroadcastChannel("airship-chutes-" + state);
          ch.onmessage = () => window.close();
          ch.postMessage("returned");
        }`);
    }
    const callback = url.pathname === "/auth/chutes/callback";
    if ((callback || url.pathname === "/auth/chutes/return") && req.method === "GET") {
      if (source !== (callback ? origin : numeric)) return reply(403);
      const params = url.searchParams;
      const state = params.get("state");
      const flow = flows.get(state);
      // Only localhost handles the registered callback. A numeric opener
      // needs a same-origin BroadcastChannel, not the code or an opener link.
      const pending = flow && (callback
        ? flow.code === undefined && params.getAll("state").length === 1
        : flow.source === numeric && flow.code !== undefined && !flow.returned
          && req.url === "/auth/chutes/return?state=" + state);
      const relay = pending && callback && flow.source === numeric;
      const csp = nonce();
      res.writeHead(pending ? 200 : 400, {
        "Content-Type": "text/html;charset=UTF-8",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; script-src 'nonce-" + csp + "'",
      });
      const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Airship sign-in</title>
        <script nonce="${csp}" src="/auth/chutes/return.js" data-state="${pending ? state : ""}"${relay ? ' data-relay="1"' : ""}></script>`;
      if (!pending) return res.end(page + `<h1>Sign-in expired or cancelled</h1>
        <p>Close this window. To try again, return to Providers in Airship and choose Sign in to Chutes.</p>`);
      if (callback) {
        const code = params.get("code");
        flow.code = !params.has("error") && params.getAll("code").length === 1 && code?.length <= 4096 ? code : null;
      }
      flow.returned = !relay;
      return res.end(page + "Return to Airship to check sign-in.");
    }
    if (req.method !== "POST" || req.headers.origin !== source || req.headers["x-airship-login"] !== "1"
      || req.headers["sec-fetch-site"] !== "same-origin") return reply(403);
    if (req.url === "/auth/chutes/start") {
      if (flows.size >= 16) return reply(429);
      const state = nonce(), verifier = nonce(), handle = nonce();
      const timer = setTimeout(() => flows.delete(state), 300_000);
      timer.unref();
      flows.set(state, { source, verifier, handle, timer });
      const authorize = new URL(issuer + "authorize");
      authorize.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, scope, state, response_type: "code",
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      return reply(200, { url: authorize.href, handle, state });
    }
    const state = req.headers["x-airship-state"];
    const flow = flows.get(state);
    if (!flow || flow.source !== source || flow.handle !== req.headers["x-airship-handle"]) return reply(403);
    if (req.url !== "/auth/chutes/cancel" && req.url !== "/auth/chutes/finish") return reply(404);
    flows.delete(state);
    clearTimeout(flow.timer);
    if (req.url === "/auth/chutes/cancel") return reply(204);
    if (!flow.returned || !flow.code) return reply(400);
    try {
      const issued = Date.now();
      const response = await exchange(issuer + "token", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        body: new URLSearchParams({
          client_id: clientId, client_secret: secret, redirect_uri: redirect,
          grant_type: "authorization_code", code: flow.code, code_verifier: flow.verifier,
        }),
      });
      if (!response.ok) return reply(response.status === 401 || response.status === 400 ? 401 : 502);
      const grant = await response.json();
      if (grant.token_type?.toLowerCase() !== "bearer" || !/^cak_[A-Za-z0-9._-]+$/u.test(grant.access_token)
        || !Number.isSafeInteger(grant.expires_in) || grant.expires_in <= 0
        || grant.scope?.split(" ").sort().join(" ") !== "chutes:invoke profile") return reply(502);
      // Drop refresh tokens; the session ends on reload or provider expiry.
      return reply(200, {
        accessToken: grant.access_token, scopes: scope.split(" "),
        expiresAt: new Date(issued + grant.expires_in * 1000).toISOString(),
      });
    } catch {
      return reply(502);
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const middleware = chutesLogin(process.env.AIRSHIP_CHUTES_CLIENT_SECRET, process.env.AIRSHIP_CHUTES_CLIENT_ID);
  delete process.env.AIRSHIP_CHUTES_CLIENT_SECRET;
  const { preview } = await import("vite");
  const server = await preview({
    preview: { host: "127.0.0.1", port: 4173, strictPort: true, cors: false },
    plugins: [{
      name: "airship-chutes-sign-in",
      configurePreviewServer(server) { server.middlewares.use(middleware); },
    }],
  });
  console.log("Airship with local Chutes and ChatGPT sign-in: " + numeric + "/#connection");
  server.bindCLIShortcuts({ print: false });
}
