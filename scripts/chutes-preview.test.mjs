import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chutesLogin } from "./chutes-preview.mjs";

const origin = "http://localhost:4173";
const numeric = "http://127.0.0.1:4173";
const callback = origin + "/auth/chutes/callback";
const client = "cid_airship_test_only";
const secret = "csc_" + "x".repeat(32);
const grant = {
  access_token: "cak_fixture_grant", refresh_token: "fixture-refresh", token_type: "bearer",
  expires_in: 3600, scope: "chutes:invoke profile",
};

function fixture(result = grant) {
  const exchange = vi.fn(async () => Response.json(result));
  const login = chutesLogin(secret, client, exchange);
  async function request(path, { method = "POST", flow, headers = {}, remoteAddress = "127.0.0.1", source = origin } = {}) {
    const req = {
      method, url: "/auth/chutes/" + path, socket: { remoteAddress },
      headers: {
        host: new URL(source).host,
        ...(method === "POST" ? { origin: source, "x-airship-login": "1", "sec-fetch-site": "same-origin" } : {}),
        ...(flow ? { "x-airship-state": flow.state, "x-airship-handle": flow.handle } : {}),
        ...headers,
      },
    };
    const response = { headers: {} };
    await login(req, {
      setHeader(name, value) { response.headers[name] = value; },
      writeHead(status, values) { response.status = status; Object.assign(response.headers, values); },
      end(body) { response.body = body; },
    }, () => { throw new Error("Unexpected passthrough"); });
    return response;
  }
  const start = async () => JSON.parse((await request("start")).body);
  const returned = (flow, query = "code=fixture-approved") =>
    request("callback?state=" + flow.state + "&" + query, { method: "GET" });
  return { exchange, request, start, returned };
}

afterEach(() => vi.useRealTimers());

describe("loopback Chutes preview", () => {
  it("requires a configured registration and same-origin loopback requests", async () => {
    expect(() => chutesLogin(undefined, client)).toThrow("AIRSHIP_CHUTES_CLIENT_SECRET");
    const { request } = fixture();
    expect(await request("available", { method: "HEAD" })).toMatchObject({
      status: 204, headers: { "X-Airship-Chutes": "1", "Cache-Control": "no-store" },
    });
    for (const options of [
      { remoteAddress: "192.0.2.1" }, { headers: { host: "localhost:4174" } },
      { headers: { origin: "http://127.0.0.1:4173" } }, { headers: { "sec-fetch-site": "cross-site" } },
      { source: numeric, headers: { origin } }, { source: "http://127.0.0.1:8080" },
      { headers: { "x-airship-login": undefined } },
    ]) expect((await request("start", options)).status).toBe(403);
  });

  it("keeps the registered callback on localhost and binds return, finish and cancel to the initiating host", async () => {
    const { request, returned, exchange } = fixture();
    const fromNumeric = { source: numeric };
    const get = { ...fromNumeric, method: "GET" };
    expect((await request("available", { ...fromNumeric, method: "HEAD" })).status).toBe(204);
    const flow = JSON.parse((await request("start", fromNumeric)).body);
    expect(new URL(flow.url).searchParams.get("redirect_uri")).toBe(callback);
    const path = "return?state=" + flow.state;
    expect((await request(path, get)).status).toBe(400);
    expect((await request("callback?code=fixture-approved&state=" + flow.state, get)).status).toBe(403);
    const bridge = await returned(flow);
    expect(bridge.status).toBe(200);
    expect(bridge.body).toContain("data-relay");
    expect(bridge.headers["Referrer-Policy"]).toBe("no-referrer");
    expect((await request(path, { method: "GET" })).status).toBe(403);
    expect((await request(path + "&code=fixture-approved", get)).status).toBe(400);
    expect((await request(path + "&state=" + flow.state, get)).status).toBe(400);
    const result = await request(path, get);
    expect(result.status).toBe(200);
    expect(result.body).not.toContain("data-relay");
    for (const value of [flow.handle, "fixture-approved", secret]) {
      expect([bridge.body, result.body].join("")).not.toContain(value);
    }
    expect((await request("cancel", { flow })).status).toBe(403);
    expect((await request("finish", { flow })).status).toBe(403);
    expect(exchange).not.toHaveBeenCalled();
    expect((await request("finish", { ...fromNumeric, flow })).status).toBe(200);
    expect(exchange.mock.calls[0][1].body.get("redirect_uri")).toBe(callback);
    expect((await request(path, get)).status).toBe(400);
    expect((await request("finish", { ...fromNumeric, flow })).status).toBe(403);
    expect(exchange).toHaveBeenCalledOnce();
  });

  it("binds one callback to one pending tab, exchanges once and returns only the short-lived grant", async () => {
    const { request, start, returned, exchange } = fixture();
    const flow = await start();
    const url = new URL(flow.url);
    expect(url.origin + url.pathname).toBe("https://api.chutes.ai/idp/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: client, redirect_uri: callback, state: flow.state, response_type: "code",
      scope: "profile chutes:invoke", code_challenge_method: "S256",
    });
    expect(flow.state).not.toBe(flow.handle);
    expect(flow.url).not.toContain(flow.handle);
    const reply = await returned(flow);
    expect(reply.status).toBe(200);
    expect(reply.headers["Referrer-Policy"]).toBe("no-referrer");
    expect(reply.body).toContain('src="/auth/chutes/return.js"');
    expect(reply.body).toContain(`data-state="${flow.state}"`);
    const script = await request("return.js", { method: "GET" });
    expect(script.body).toContain("history.replaceState");
    expect(script.headers["Cache-Control"]).toBe("no-store");
    expect(script.body).not.toContain(flow.state);
    expect((await returned(flow)).status).toBe(400);
    expect((await request("finish", { flow: { ...flow, handle: "wrong-tab" } })).status).toBe(403);
    const [accepted, duplicate] = await Promise.all([request("finish", { flow }), request("finish", { flow })]);
    expect(accepted.status).toBe(200);
    expect(duplicate.status).toBe(403);
    expect(exchange).toHaveBeenCalledTimes(1);
    const [target, { body, method, redirect }] = exchange.mock.calls[0];
    expect([target, method, redirect]).toEqual(["https://api.chutes.ai/idp/token", "POST", "error"]);
    expect(Object.fromEntries(body)).toMatchObject({
      grant_type: "authorization_code", client_secret: secret, client_id: client,
      code: "fixture-approved", redirect_uri: callback,
    });
    const verifier = body.get("code_verifier");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(JSON.parse(accepted.body)).toEqual({
      accessToken: grant.access_token, scopes: ["profile", "chutes:invoke"], expiresAt: expect.any(String),
    });
    for (const value of [secret, grant.refresh_token, verifier, "fixture-approved"]) {
      expect(JSON.stringify([flow, reply, accepted])).not.toContain(value);
    }
  });

  it("cancels pending or returned flows and expires untouched popups", async () => {
    vi.useFakeTimers();
    const { start, request, returned, exchange } = fixture();
    const pending = await start(), approved = await start(), expired = await start();
    await returned(approved);
    for (const flow of [pending, approved]) {
      expect((await request("cancel", { flow })).status).toBe(204);
      expect((await returned(flow)).status).toBe(400);
      expect((await request("finish", { flow })).status).toBe(403);
    }
    vi.advanceTimersByTime(300_001);
    const stale = await returned(expired);
    expect(stale.status).toBe(400);
    expect(stale.headers["Content-Type"]).toContain("text/html");
    expect(stale.headers["Content-Security-Policy"]).toContain("default-src 'none'");
    expect(stale.body).toContain('data-state=""');
    expect(stale.body).not.toContain("BroadcastChannel");
    expect(stale.body).not.toContain(expired.state);
    expect(stale.body).not.toContain("fixture-approved");
    expect((await request("finish", { flow: expired })).status).toBe(403);
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each(["error=access_denied", "error=access_denied&code=unused", "code=first&code=second"])(
    "never exchanges a denied or ambiguous callback (%s)", async query => {
      const { start, request, returned, exchange } = fixture();
      const flow = await start();
      expect((await returned(flow, query)).status).toBe(200);
      expect((await request("finish", { flow })).status).toBe(400);
      expect((await request("finish", { flow })).status).toBe(403);
      expect(exchange).not.toHaveBeenCalled();
    },
  );

  it.each([{ scope: "profile" }, { scope: "profile chutes:invoke admin" }, { expires_in: 0 }, { token_type: "other" }])(
    "rejects a grant outside the preview contract: %o", async invalid => {
      const { start, returned, request } = fixture({ ...grant, ...invalid });
      const flow = await start();
      await returned(flow);
      const answer = await request("finish", { flow });
      expect(answer.status).toBe(502);
      expect(answer.body).toBe("{}");
    },
  );
});
