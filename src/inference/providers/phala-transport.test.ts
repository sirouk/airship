import { afterEach, describe, expect, it, vi } from "vitest";
import type { InferenceEvent, InferenceRequest } from "../../core/contracts";
import { withInferenceRetry } from "../../core/inference-retry";
import { BrowserInferenceFabric } from "../fabric";
import { OpenAiCompatibleBrowserTransport } from "./browser-cloud";
import { PHALA_PROVIDER } from "./official-providers";

// Exercise the provider boundary separately from the gateway verifier.
const createChannel = vi.hoisted(() => vi.fn());
vi.mock("./phala-e2ee", () => ({ createPhalaChannel: createChannel }));

const model = "test/tee";
const row = { id: model, is_tee: true, supported_endpoints: ["/v1/chat/completions"] };
const request: InferenceRequest = {
  requestId: "request", sessionId: "session", turnId: "turn", idempotencyKey: "step",
  model, systemPrompt: "private instruction", messages: [{ role: "user", content: "private text" }], tools: [],
};
const key = "phala-test-only";
const args = { providerId: "phala", apiKey: key, acknowledgeDirectBrowserCredentialRisk: true } as const;
const frame = 'data: {"choices":[{"delta":{"content":"reply"},"finish_reason":"stop"}]}\n\n';
const done = "data: [DONE]\n\n";
const sse = { headers: { "content-type": "text/event-stream" } };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function scenario(reply: () => Response) {
  const direct = vi.fn();
  vi.stubGlobal("fetch", direct);
  const evidence = vi.fn((_response: Response, model: string, decryptedChunks: number) => ({
    model, decryptedChunks, checkedAt: "2026-12-24T00:00:00.000Z", mrTd: "1".repeat(96), composeHash: "2".repeat(64),
  }));
  const sealed = vi.fn(async (_url: string, init: RequestInit) => init.method === "GET"
    ? Response.json({ data: [
      row, { ...row, id: "not-tee", is_tee: false }, { ...row, id: "unknown", is_tee: "true" },
      { ...row, id: "embeddings", supported_endpoints: ["/v1/embeddings"] },
      { ...row, id: "malformed", supported_endpoints: "/v1/chat/completions" },
    ] }) : reply());
  const audit = vi.fn(async (_proof: unknown, _authorization: string, _signal: AbortSignal) => ({
    acceleratorStatus: "unknown" as const,
  }));
  createChannel.mockImplementation(() => ({ fetch: sealed, evidence, audit }));
  const fabric = new BrowserInferenceFabric();
  const { connection, models } = await fabric.connectCloud(args);
  const { transport } = await fabric.activate(connection.id, model);
  const events: InferenceEvent[] = [];
  async function run() {
    const resilient = withInferenceRetry(transport, { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 });
    for await (const event of resilient.stream(request, new AbortController().signal)) events.push(event);
  }
  function latest() {
    const proof = fabric.list()[0]?.lastEncryptionEvidence;
    if (!proof || !("composeHash" in proof)) throw new Error("Expected a Phala observation.");
    return proof;
  }
  return { fabric, connection, models, direct, sealed, evidence, events, run, latest, audit };
}

describe("Phala OHTTP connection", () => {
  it.each(["stop", "deadline"])("abandons stalled discovery on %s and starts a fresh verified connection", async (mode) => {
    const direct = vi.fn();
    vi.stubGlobal("fetch", direct);
    const stalled = vi.fn(() => new Promise(() => {}));
    createChannel.mockReturnValueOnce({ fetch: stalled })
      .mockReturnValueOnce({ fetch: async () => Response.json({ data: [row] }) });
    const fabric = new BrowserInferenceFabric();
    const stop = new AbortController();
    vi.useFakeTimers();
    const candidate = fabric.connectCloud({ ...args, signal: stop.signal });
    const refused = expect(candidate).rejects.toMatchObject({ code: mode === "stop" ? "cancelled" : "timeout" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(stalled).toHaveBeenCalledOnce();
    expect(createChannel).toHaveBeenCalledOnce();
    if (mode === "stop") stop.abort();
    else await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect(fabric.list()).toEqual([]);
    await fabric.connectCloud(args);
    expect(createChannel).toHaveBeenCalledTimes(2);
    expect(direct).not.toHaveBeenCalled();
  });

  it("respects a shorter configured catalog deadline without ever leasing the key", async () => {
    vi.useFakeTimers();
    const getApiKey = vi.fn(() => key);
    createChannel.mockReturnValue({ fetch: () => new Promise(() => {}) });
    const transport = new OpenAiCompatibleBrowserTransport(PHALA_PROVIDER, {
      connectionId: "test", connectionGeneration: 1, getApiKey, totalTimeoutMs: 100,
    });
    const refused = expect(transport.listModels()).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    expect(getApiKey).not.toHaveBeenCalled();
  });

  it("shares a verified channel across discovery, chat and refresh but never across connections", async () => {
    const response = new Response(frame + done, sse);
    const { fabric, connection, models, direct, sealed, evidence, events, run } = await scenario(() => response);
    expect(models.map((item) => item.id)).toEqual([model]);
    expect(fabric.list()[0]?.lastEncryptionEvidence).toBeUndefined();
    await run();
    await fabric.refreshModels(connection.id);
    expect(createChannel).toHaveBeenCalledOnce();
    expect(sealed).toHaveBeenCalledTimes(3);
    for (const [url, init] of sealed.mock.calls) {
      const sending = init.method === "POST";
      expect(url).toBe("https://inference.phala.com/v1/" + (sending ? "chat/completions" : "models"));
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
      expect(new Headers(init.headers).get("authorization")).toBe(sending ? "Bearer " + key : null);
      if (sending) expect(JSON.parse(String(init.body))).toMatchObject({ model, stream: true });
      else expect(init.body).toBeUndefined();
    }
    expect(evidence).toHaveBeenCalledWith(response, model, 1);
    expect(fabric.list()[0]?.lastEncryptionEvidence).toMatchObject({ model, decryptedChunks: 1 });
    expect(events.at(-1)).toMatchObject({ type: "completed", endpoint: { protocol: "phala-ohttp-v3", model } });
    await fabric.connectCloud({ ...args, apiKey: "other-test-only" });
    expect(createChannel).toHaveBeenCalledTimes(2);
    expect(direct).not.toHaveBeenCalled();
  });

  it("checks only the latest exact observation on demand; no key or callback enters the UI snapshot", async () => {
    const { run, audit, fabric, connection, latest } = await scenario(() => new Response(frame + done, sse));
    await run();
    const proof = latest();
    const signal = new AbortController().signal;
    expect(audit).not.toHaveBeenCalled();
    expect(Object.keys(proof).sort()).toEqual(["checkedAt", "composeHash", "decryptedChunks", "model", "mrTd"]);
    expect(JSON.stringify(fabric.list())).not.toContain(key);
    await expect(fabric.auditPhala(connection.id, { ...proof }, signal)).rejects.toThrow();
    await expect(fabric.auditPhala("other", proof, signal)).rejects.toThrow();
    expect(audit).not.toHaveBeenCalled();
    await expect(fabric.auditPhala(connection.id, proof, signal)).resolves.toEqual({ acceleratorStatus: "unknown" });
    expect(audit).toHaveBeenCalledWith(proof, "Bearer " + key, expect.any(AbortSignal));
    audit.mockRejectedValueOnce(new Error("Bearer " + key));
    await expect(fabric.auditPhala(connection.id, proof, signal)).rejects.toThrow(/^Phala serving receipt could not be verified\.$/u);
    await run();
    await expect(fabric.auditPhala(connection.id, proof, signal)).rejects.toThrow();
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it.each(["cancel", "disconnect", "new reply"])("cancels an in-flight receipt check on %s", async (action) => {
    const { run, audit, fabric, connection, latest } = await scenario(() => new Response(frame + done, sse));
    await run();
    audit.mockImplementationOnce(() => new Promise(() => {}));
    const stop = new AbortController();
    const pending = fabric.auditPhala(connection.id, latest(), stop.signal);
    expect(audit).toHaveBeenCalledOnce();
    if (action === "cancel") stop.abort();
    else if (action === "disconnect") fabric.disconnect(connection.id);
    else await run();
    await expect(pending).rejects.toThrow();
    expect(audit.mock.calls[0]![2].aborted).toBe(true);
  });

  it("refuses an unverified catalog before disclosing a key, with no direct fallback", async () => {
    const direct = vi.fn();
    vi.stubGlobal("fetch", direct);
    createChannel.mockReturnValue({ fetch: vi.fn(async () => { throw new Error(key); }) });
    const fabric = new BrowserInferenceFabric();
    await expect(fabric.connectCloud(args)).rejects.toThrow("Phala gateway check failed");
    expect(fabric.list()).toEqual([]);
    expect(direct).not.toHaveBeenCalled();
  });

  it("does not publish completion or evidence when authentication fails after [DONE]", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame + done)); },
      pull(controller) { controller.error(new Error("unauthenticated final frame")); },
    });
    const { run, evidence, events } = await scenario(() => new Response(body, sse));
    await expect(run()).rejects.toMatchObject({ code: "stream-interrupted" });
    expect(evidence).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "completed")).toBe(false);
  });

  it.each([408, 429, 503])("never replays a sealed HTTP %s refusal", async (status) => {
    const { run, evidence, sealed, direct } = await scenario(() => new Response(null, { status }));
    await expect(run()).rejects.toMatchObject({ code: "phala-refused", status });
    expect(sealed).toHaveBeenCalledTimes(2);
    expect(evidence).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
  });

  it.each([frame, done, frame + done + frame])("rejects incomplete or trailing SSE data %#", async (body) => {
    const { run, evidence } = await scenario(() => new Response(body, sse));
    await expect(run()).rejects.toThrow();
    expect(evidence).not.toHaveBeenCalled();
  });

  it("fails closed on verifier refusal without exposing its details or retrying", async () => {
    const { run, sealed, direct, events } = await scenario(() => { throw new Error(key); });
    await expect(run()).rejects.toMatchObject({ code: "encryption-failed", message: expect.not.stringContaining(key) });
    expect(events).toEqual([]);
    expect(sealed).toHaveBeenCalledTimes(2);
    expect(direct).not.toHaveBeenCalled();
  });
});
