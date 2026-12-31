import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatGPTPlanKeys } from "./chatgpt-plan-keys";

const path = "/auth/chatgpt/keys";
const key = { kty: "RSA", use: "sig", kid: "fixture", alg: "RS256", n: "test", e: "AQAB" };
const headers = { host: "127.0.0.1:4173", "sec-fetch-site": "same-origin" };
const socket = { localAddress: "127.0.0.1", localPort: 4173, remoteAddress: "127.0.0.1" };

async function request(overrides = {}) {
  const req = { url: path, method: "GET", headers, socket, ...overrides } as IncomingMessage;
  const res = { setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
  const next = vi.fn();
  await chatGPTPlanKeys(req, res as unknown as ServerResponse, next);
  return { ...res, next };
}

afterEach(() => vi.unstubAllGlobals());

describe("ChatGPT preview public key lookup", () => {
  it.each([4173, 8080])("fetches only the fixed issuer signing fields on numeric loopback port %s", async port => {
    const upstream = vi.fn(async () => Response.json({ keys: [{ ...key, extra: "omitted" }], extra: "omitted" }));
    vi.stubGlobal("fetch", upstream);
    const reply = await request({
      headers: { ...headers, host: "127.0.0.1:" + port, "x-ignore": "never-forward" },
      socket: { ...socket, localPort: port },
    });
    expect(upstream).toHaveBeenCalledExactlyOnceWith("https://auth.openai.com/.well-known/jwks.json", {
      credentials: "omit", redirect: "error", cache: "no-store", signal: expect.any(AbortSignal),
    });
    expect(reply.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.setHeader).toHaveBeenCalledWith("Cross-Origin-Resource-Policy", "same-origin");
    expect(reply.writeHead).toHaveBeenCalledWith(200, { "Content-Type": "application/json" });
    expect(JSON.parse(reply.end.mock.calls[0]![0])).toEqual({ keys: [key] });
  });

  it("leaves callbacks alone and rejects any non-local, modified or credentialed request before lookup", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    expect((await request({ url: "/auth/callback" })).next).toHaveBeenCalledOnce();
    for (const altered of [
      { url: path + "?x" }, { url: path + "/" }, { method: "POST" }, { method: "HEAD" },
      { socket: { ...socket, remoteAddress: "192.0.2.1" } }, { socket: { ...socket, localPort: 8080 } },
      { socket: { ...socket, localPort: 5173 }, headers: { ...headers, host: "127.0.0.1:5173" } },
      { headers: { ...headers, host: "localhost:4173" } }, { headers: { ...headers, cookie: "fixture" } },
      { headers: { ...headers, authorization: "fixture" } }, { headers: { ...headers, "content-length": "1" } },
      { headers: { ...headers, "sec-fetch-site": "cross-site" } },
      { headers: { ...headers, origin: "http://127.0.0.1:8080" } },
    ]) {
      expect((await request(altered)).writeHead).toHaveBeenCalledWith(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not relay redirects, errors, non-JSON, empty, non-signing or oversized responses", async () => {
    for (const upstream of [
      Response.redirect("https://example.org"), Response.json({ keys: [key] }, { status: 403 }),
      new Response(JSON.stringify({ keys: [key] })), Response.json({ keys: [] }),
      Response.json({ keys: [{ ...key, use: "enc" }] }),
      Response.json({ keys: [key], extra: "x".repeat(128 * 1024) }),
    ]) {
      vi.stubGlobal("fetch", async () => upstream);
      const reply = await request();
      expect(reply.writeHead).toHaveBeenCalledWith(502);
      expect(reply.end).toHaveBeenCalledWith();
    }
  });
});
