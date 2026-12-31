import { afterEach, describe, expect, it, vi } from "vitest";
import { base64url, exportJWK, generateKeyPair, SignJWT } from "jose";
import { BrowserInferenceFabric } from "../fabric";
import { supportsChatGPTPlan } from "./chatgpt-callback";

const publicLookup = vi.hoisted(() => vi.fn());
vi.mock("../bridge/client", () => ({
  pageExtensionBridge: () => ({ fetch: publicLookup }),
}));

const keys = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
const origin = "http://127.0.0.1:4173";
const clientId = "oaiapp_test";
const resource = "https://api.openai.com/v1";
const issuer = "https://auth.openai.com";
const access = "test-access-value";
const refresh = "test-rotation-value";
const model = "gpt-test-z";
const granted = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function scenario() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const local = {} as Window & { top: Window };
  Object.assign(local, { top: local });
  vi.stubGlobal("window", local);
  vi.stubGlobal("location", { origin });
  publicLookup.mockImplementation(async () => Response.json({ keys: [jwk] }));
  const authorizations: URL[] = [];
  const tokens: URLSearchParams[] = [];
  const revocations: URLSearchParams[] = [];
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  const keyRequests: RequestInit[] = [];
  let mode = "";
  let now = Date.now();
  const popup = {
    location: {
      replace(value: string) {
        const url = new URL(value);
        authorizations.push(url);
        const params = url.searchParams;
        const state = params.get("state")!;
        const channel = new BroadcastChannel("airship-chatgpt-" + state);
        if (mode === "bad-state-first") channel.postMessage("?state=wrong&code=never");
        const result = new URLSearchParams({ state, code: "test-code" });
        if (mode === "decline") result.set("error", "access_denied");
        if (mode === "substitute-client") result.set("client_id", "oaiapp_different");
        else if (params.get("client_id") === "dynamic_agent_client" && mode !== "no-issued-id") {
          result.set("client_id", clientId);
        }
        channel.postMessage("?" + result);
        channel.close();
      },
    },
  } as unknown as Window;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/auth/chatgpt/keys") {
      keyRequests.push(init);
      if (mode === "static") return new Response("<html>", { headers: { "content-type": "text/html" } });
      if (mode === "invalid-keys") return Response.json({ keys: [] });
      return Response.json({ keys: [jwk] });
    }
    if (url === issuer + "/api/accounts/oauth/revoke") {
      revocations.push(init.body as URLSearchParams);
      return new Response(null, { status: 200 });
    }
    if (url === issuer + "/api/accounts/oauth/token") {
      const params = init.body as URLSearchParams;
      tokens.push(params);
      const rotating = params.get("grant_type") === "refresh_token";
      if (mode === "expired-code" || (rotating && mode === "expired-refresh")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (rotating && mode === "unavailable") return new Response("", { status: 503 });
      const auth = authorizations.at(-1)!.searchParams;
      const idToken = await new SignJWT({ nonce: mode === "nonce" ? "different" : auth.get("nonce") })
        .setProtectedHeader({ alg: "RS256" })
        .setSubject(mode === "account" ? "other" : "test-account")
        .setAudience(mode === "audience" ? "other" : clientId)
        .setIssuer(mode === "issuer" ? "https://example.com" : issuer)
        .setExpirationTime(mode === "expired" ? 123 : "5m")
        .sign(keys.privateKey);
      return Response.json({
        id_token: mode === "signature" ? idToken.slice(0, -8) + "xxxxxxxx" : idToken,
        access_token: rotating ? "rotated-access" : access,
        refresh_token: mode === "identity-only" ? undefined : rotating ? "rotated-refresh" : refresh,
        scope: mode === "scope" || mode === "identity-only" ? "openid profile email" : granted,
        expires_in: 3600, token_type: "Bearer",
      });
    }
    requests.push({ url, headers: new Headers(init.headers), body: init.body });
    if (url === resource + "/models") {
      return Response.json({ models: [
        { slug: model, display_name: "GPT test", visibility: "list" },
        { slug: "hidden", display_name: "Internal", visibility: "hide" },
        { slug: "gpt-test-a", display_name: "Second", visibility: "list" },
      ] });
    }
    if (url !== resource + "/responses") throw new Error("Unexpected request.");
    const data = JSON.stringify({ type: "response.completed", response: { status: "completed" } });
    return new Response("data: " + data + "\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const fabric = new BrowserInferenceFabric({ now: () => now });
  return {
    fabric, authorizations, requests, storage, tokens, revocations, keyRequests,
    advance(seconds = 3550) {
      now += seconds * 1000;
      return now;
    },
    recover() { mode = ""; },
    signIn(value = "", signal = AbortSignal.timeout(4000)) {
      mode = value;
      return fabric.connectChatGPT(popup, signal);
    },
  };
}

describe("ChatGPT local OSS sign-in", () => {
  it("never enables the public client on hosted, localhost, other ports or nested builds", () => {
    expect(supportsChatGPTPlan(origin, "/")).toBe(true);
    expect(supportsChatGPTPlan("http://127.0.0.1:8080", "/")).toBe(true);
    for (const other of ["https://sirouk.github.io", "http://localhost:4173", "http://127.0.0.1:5173"]) {
      expect(supportsChatGPTPlan(other, "/")).toBe(false);
    }
    expect(supportsChatGPTPlan(origin, "/airship/")).toBe(false);
  });

  it("requires public signing keys before opening OpenAI authorization", async () => {
    const run = scenario();
    publicLookup.mockRejectedValueOnce(new Error("missing"));
    await expect(run.signIn("static")).rejects.toThrow("Companion");
    expect(run.authorizations).toHaveLength(0);
  });

  it("does not start authorization after cancellation or an invalid key set", async () => {
    const run = scenario();
    await expect(run.signIn("static", AbortSignal.abort())).rejects.toThrow();
    await expect(run.signIn("invalid-keys")).rejects.toThrow("signing keys");
    expect(publicLookup).not.toHaveBeenCalled();
    expect(run.authorizations).toHaveLength(0);
  });

  it("supports the development Companion on static loopback hosts without routing grants through it", async () => {
    const run = scenario();
    await run.signIn("static");
    expect(publicLookup).toHaveBeenCalledTimes(1);
    expect(publicLookup).toHaveBeenCalledWith({
      provider: "openai-jwks", url: issuer + "/.well-known/jwks.json",
      method: "GET", headers: {}, stream: false, signal: expect.any(AbortSignal),
    });
    expect(run.tokens).toHaveLength(1);
  });

  it("binds PKCE, state, account and issuer without a Companion on local preview", async () => {
    const run = scenario();
    const { connected, firstSignIn } = await run.signIn("bad-state-first");
    expect(firstSignIn).toBe(true);
    const auth = run.authorizations[0]!;
    const params = run.tokens[0]!;
    expect(auth.origin + auth.pathname).toBe(issuer + "/api/accounts/authorize");
    expect(Object.fromEntries(auth.searchParams)).toMatchObject({
      client_id: "dynamic_agent_client", agent_name_hint: "Airship", resource,
      redirect_uri: origin + "/auth/callback", code_challenge_method: "S256", scope: granted,
    });
    expect(Object.fromEntries(params)).toMatchObject({
      code: "test-code", client_id: clientId, grant_type: "authorization_code", resource,
      redirect_uri: origin + "/auth/callback",
    });
    const verifier = new TextEncoder().encode(params.get("code_verifier")!);
    const hash = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", verifier)));
    expect(auth.searchParams.get("code_challenge")).toBe(hash);
    expect(publicLookup).not.toHaveBeenCalled();
    expect(run.keyRequests).toEqual([{
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      signal: expect.any(AbortSignal),
    }]);
    expect(connected.connection.authKind).toBe("oauth-public-pkce");
    expect(connected.models.map((entry) => entry.label)).toEqual(["GPT test", "Second"]);
    const route = await run.fabric.activate(connected.connection.id, model);
    const events = [];
    for await (const event of route.transport.stream({
      requestId: "r", sessionId: "s", turnId: "t", idempotencyKey: "i", model,
      messages: [{ role: "user", content: "test" }], systemPrompt: "test", tools: [],
    }, new AbortController().signal)) events.push(event);
    expect(events.at(-1)?.type).toBe("completed");
    expect(run.requests.map((r) => r.url)).toEqual([resource + "/models", resource + "/responses"]);
    expect(JSON.parse(run.requests[1]!.body as string)).toMatchObject({ store: false, stream: true, model });
    expect(run.requests.every((r) => r.headers.get("authorization") === "Bearer " + access)).toBe(true);
    const visible = JSON.stringify([run.fabric.connections.snapshot(), run.fabric.list(), [...run.storage]]);
    for (const secret of [access, refresh, "test-account", "test-code", params.get("code_verifier")!]) {
      expect(visible).not.toContain(secret);
    }
    run.fabric.disconnect(connected.connection.id);
    const second = await run.signIn();
    expect(second.firstSignIn).toBe(false);
    const returning = run.authorizations[1]!.searchParams;
    expect(returning.get("client_id")).toBe(clientId);
    expect(returning.has("agent_name_hint")).toBe(false);
    expect(returning.get("ext_agent_host_id")).toBe(auth.searchParams.get("ext_agent_host_id"));
    expect(returning.get("nonce")).not.toBe(auth.searchParams.get("nonce"));
  });

  it.each(["issuer", "audience", "nonce", "expired", "signature", "scope", "decline", "no-issued-id"])(
    "rejects %s before requesting a catalog", async (mode) => {
      const run = scenario();
      await expect(run.signIn(mode)).rejects.toThrow();
      expect(run.requests).toEqual([]);
      expect(run.fabric.list()).toEqual([]);
      if (mode === "decline" || mode === "no-issued-id") expect(run.tokens).toHaveLength(0);
    },
  );

  it("never changes a saved registration when another account or client is returned", async () => {
    const run = scenario();
    await run.signIn();
    const saved = [...run.storage];
    await expect(run.signIn("substitute-client")).rejects.toThrow("registration");
    expect(run.tokens).toHaveLength(1);
    await expect(run.signIn("account")).rejects.toThrow("identity");
    expect([...run.storage]).toEqual(saved);
    expect(run.requests).toHaveLength(1);
  });

  it.each(["scope", "identity-only"])("keeps a verified %s registration for explicit re-consent, not inference", async mode => {
    const run = scenario();
    await expect(run.signIn(mode)).rejects.toThrow("Continue with ChatGPT");
    expect(run.requests).toHaveLength(0);
    expect(run.fabric.list()).toHaveLength(0);
    expect(run.revocations).toHaveLength(mode === "identity-only" ? 0 : 1);
    const { connected, firstSignIn } = await run.signIn();
    expect(firstSignIn).toBe(true);
    const again = run.authorizations[1]!.searchParams;
    expect(again.get("client_id")).toBe(clientId);
    expect(again.get("scope")).toBe(granted);
    expect(again.get("prompt")).toBe("consent");
    run.fabric.disconnect(connected.connection.id);
    await run.signIn();
    expect(run.authorizations[2]!.searchParams.has("prompt")).toBe(false);
  });

  it("keeps the issued ID only in memory after an expired code, and never reuses the failed code", async () => {
    const run = scenario();
    await expect(run.signIn("expired-code")).rejects.toThrow("Sign in again");
    expect(run.tokens).toHaveLength(1);
    expect(JSON.stringify([...run.storage])).not.toContain(clientId);
    await run.signIn();
    const again = run.authorizations[1]!.searchParams;
    expect(again.get("client_id")).toBe(clientId);
    expect(again.get("state")).not.toBe(run.authorizations[0]!.searchParams.get("state"));
    expect(again.get("code_challenge")).not.toBe(run.authorizations[0]!.searchParams.get("code_challenge"));
  });

  it("renews an idle ChatGPT plan on first use without replacing the pinned route", async () => {
    const run = scenario();
    const { connected } = await run.signIn();
    const id = connected.connection.id;
    const { pin } = await run.fabric.activate(id, model);
    const clock = vi.spyOn(Date, "now").mockReturnValue(run.advance(3605));
    try {
      expect(run.fabric.connections.require(id)).toMatchObject({ health: { state: "expired" }, refreshable: true });
      const route = run.fabric.preflight(pin);
      expect((await run.fabric.activate(id, model)).pin.connection).toEqual(pin.connection);
      expect(run.tokens).toHaveLength(1);
      const events = [];
      for await (const event of route.transport.stream({
        requestId: "r", sessionId: "s", turnId: "t", idempotencyKey: "i", model,
        messages: [{ role: "user", content: "test" }], systemPrompt: "test", tools: [],
      }, new AbortController().signal)) events.push(event);
      expect(events.at(-1)?.type).toBe("completed");
      expect(run.tokens).toHaveLength(2);
      expect(run.requests.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-access");
      expect(run.fabric.connections.require(id)).toMatchObject({ health: { state: "ready" }, generation: pin.connection.generation });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ["expired-refresh", "Disconnect and sign in again."],
    ["unavailable", "Check the connection and try again."],
  ])("explains renewal failure (%s) before sending the prompt", async (mode, recovery) => {
    const run = scenario();
    const { connected } = await run.signIn(mode);
    const route = await run.fabric.activate(connected.connection.id, model);
    run.advance();
    const reply = route.transport.stream({
      requestId: "r", sessionId: "s", turnId: "t", idempotencyKey: "i", model,
      messages: [{ role: "user", content: "test" }], systemPrompt: "test", tools: [],
    }, new AbortController().signal);
    await expect(reply[Symbol.asyncIterator]().next()).rejects.toThrow(recovery);
    expect(run.requests.map(request => request.url)).toEqual([resource + "/models"]);
  });

  it("serializes page-only token rotation and revokes the replacement on disconnect", async () => {
    const run = scenario();
    const { connected } = await run.signIn();
    run.advance();
    const registry = run.fabric.connections;
    const id = connected.connection.id;
    const read = () => registry.useCredential(id, {}, (lease) => lease);
    const leases = await Promise.all([read(), read()]);
    expect(leases.every((entry) => entry.kind === "oauth-access-token" && entry.value === "rotated-access")).toBe(true);
    expect(run.tokens).toHaveLength(2);
    expect(run.tokens[1]!.get("refresh_token")).toBe(refresh);
    const logout = registry.prepareChatGPTLogout(id)!;
    run.fabric.disconnect(id);
    expect(await logout()).toBe(true);
    expect(run.revocations[0]!.get("token")).toBe("rotated-refresh");
    expect(run.fabric.list()).toEqual([]);
  });

  it("stops using a rejected refresh grant and retains its registration for sign-in", async () => {
    const run = scenario();
    const { connected } = await run.signIn("expired-refresh");
    const { pin } = await run.fabric.activate(connected.connection.id, model);
    run.advance();
    const id = connected.connection.id;
    const registry = run.fabric.connections;
    const read = () => registry.useCredential(id, {}, lease => lease);
    await expect(read()).rejects.toThrow("sign in again");
    expect(registry.get(id)).toMatchObject({ health: { state: "expired" }, refreshable: false });
    expect(run.fabric.resolve(pin).state).toBe("connection-unavailable");
    expect(registry.prepareChatGPTLogout(id)).toBeUndefined();
    await expect(read()).rejects.toThrow("expired");
    expect(run.tokens).toHaveLength(2);
    run.fabric.disconnect(id);
    await run.signIn();
    expect(run.authorizations[1]!.searchParams.get("client_id")).toBe(clientId);
  });

  it("keeps the renewable grant across a temporary service outage", async () => {
    const run = scenario();
    const { connected } = await run.signIn("unavailable");
    run.advance();
    const read = () => run.fabric.connections.useCredential(connected.connection.id, {}, lease => lease);
    await expect(read()).rejects.toThrow("try again");
    run.recover();
    await expect(read()).resolves.toMatchObject({ value: "rotated-access" });
  });
});
