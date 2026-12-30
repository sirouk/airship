import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserInferenceFabric } from "../fabric";
import { OpenAiCompatibleBrowserTransport } from "./browser-cloud";
import { LOOPBACK_PROXY } from "./loopback-proxy";
import { normalizeProvider } from "./provider-catalog";

const setup = { gatewayKey: "gateway-only-fixture", acknowledgeForwarding: true } as const;
afterEach(() => vi.unstubAllGlobals());

describe("explicit loopback gateway", () => {
  it.each([false, true])("uses its own bearer key and respects textOnly=%s from the first turn", async (textOnly) => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === "GET") return Response.json({ data: [{ id: "fixture:chat" }] });
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const fabric = new BrowserInferenceFabric();
    const { connection, models } = await fabric.connectGateway({ ...setup, textOnly });
    expect(models.map((model) => model.id)).toEqual(["fixture:chat"]);
    const route = await fabric.activate(connection.id, "fixture:chat");
    expect(route.pin.provider.transportBoundary).toBe("loopback-proxy");
    expect(route.transport.posture).toBe("plaintext-remote");
    if (textOnly) {
      expect(models[0]?.capabilities["tool-calling"]).toMatchObject({ state: "unsupported", source: "manual" });
      expect(models[0]?.capabilities["image-input"]).toMatchObject({ state: "unsupported", source: "manual" });
    }
    expect(calls).toHaveLength(1);
    const events = [];
    for await (const event of route.transport.stream({
      requestId: "req", sessionId: "session", turnId: "turn", model: "fixture:chat", systemPrompt: "",
      messages: [{ role: "user", content: "hello" }], idempotencyKey: "once",
      tools: [{ name: "weather", description: "Fixture", inputSchema: { type: "object" }, effect: "read" }],
    }, new AbortController().signal)) events.push(event);
    expect(events).toEqual([{ type: "text-delta", text: "Hi" }, { type: "completed", finishReason: "stop" }]);
    expect(calls.map(({ url }) => String(url))).toEqual([
      "http://127.0.0.1:8317/v1/models", "http://127.0.0.1:8317/v1/chat/completions",
    ]);
    for (const { init } of calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${setup.gatewayKey}`);
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
    }
    const body = JSON.parse(String(calls[1]?.init?.body));
    expect(body).toMatchObject({ model: "fixture:chat", stream: true });
    if (textOnly) {
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("tool_choice");
    } else {
      expect(body.tools).toMatchObject([{ function: { name: "weather" } }]);
    }
    expect(JSON.stringify([fabric.list(), route.pin, calls[1]?.init?.body])).not.toContain(setup.gatewayKey);
    await expect(fabric.connectCloud({
      providerId: LOOPBACK_PROXY.id, apiKey: "direct-provider", acknowledgeDirectBrowserCredentialRisk: true,
    })).rejects.toThrow("dedicated gateway key");
    expect(fabric.disconnect(connection.id)).toBe(true);
    expect(() => fabric.preflight(route.pin)).toThrow();
  });

  it("never runs an unsolicited tool response on a text-only connection", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "chat" }] }))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: "a", type: "function", function: { name: "weather", arguments: "{}" },
        }] }, finish_reason: "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", request);
    const fabric = new BrowserInferenceFabric();
    const { connection } = await fabric.connectGateway({ ...setup, textOnly: true });
    const route = await fabric.activate(connection.id, "chat");
    const response = route.transport.stream({
      requestId: "req", sessionId: "session", turnId: "turn", model: "chat", systemPrompt: "",
      messages: [{ role: "user", content: "hello" }], idempotencyKey: "once", tools: [],
    }, new AbortController().signal);
    await expect(response[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "tool-call-invalid" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not send upstream credentials or publish failed gateway discovery", async () => {
    const request = vi.fn(async () => Response.json({ error: setup.gatewayKey }, { status: 401 }));
    vi.stubGlobal("fetch", request);
    const fabric = new BrowserInferenceFabric();
    await expect(fabric.connectGateway({ ...setup, acknowledgeForwarding: false as never })).rejects.toThrow("Confirm");
    await expect(fabric.connectGateway({ ...setup, gatewayKey: "eyJfixture.body.sig" })).rejects.toThrow("provider token");
    expect(() => normalizeProvider({ ...LOOPBACK_PROXY, modelsUrl: "https://example.org/models" })).toThrow("fixed");
    expect(() => normalizeProvider({ ...LOOPBACK_PROXY, baseUrl: "http://127.0.0.1:8318/v1/" })).toThrow("fixed");
    const other = fabric.connections.connectApiKey({
      id: "direct", providerId: "openai", authMethodId: "openai-api-key", apiKey: "direct-provider", label: "Direct",
    });
    const wrong = new OpenAiCompatibleBrowserTransport(LOOPBACK_PROXY, {
      connections: fabric.connections, connectionId: other.id, connectionGeneration: other.generation,
    });
    await expect(wrong.listModels()).rejects.toThrow("gateway key");
    expect(request).not.toHaveBeenCalled();
    await expect(fabric.connectGateway(setup)).rejects.toMatchObject({ status: 401 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(fabric.providers.get(LOOPBACK_PROXY.id)).toBeUndefined();
    expect(fabric.connections.snapshot().connections).toHaveLength(1);
  });
});
