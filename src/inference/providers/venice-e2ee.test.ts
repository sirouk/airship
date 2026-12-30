import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptChunk, deriveAESKey, deriveEthAddress, encryptMessage, fromHex, generateKeypair, toHex } from "venice-e2ee";
import type { InferenceEvent, InferenceRequest } from "../../core/contracts";
import { BrowserInferenceFabric } from "../fabric";
import { withInferenceRetry } from "../../core/inference-retry";
import { VENICE_PROVIDER } from "./official-providers";
import { js_get_collateral, js_verify } from "@phala/dcap-qvl-web";

// Only the hardware trust root is simulated. The actual browser protocol
// verifies the report bindings, encrypts messages, and decrypts streamed text.
vi.mock("@phala/dcap-qvl-web", () => ({
  default: vi.fn(async () => undefined),
  js_get_collateral: vi.fn(async () => ({})),
  js_verify: vi.fn(() => ({ status: "UpToDate", advisory_ids: [] })),
}));

const model = "e2ee-text-test";
const request: InferenceRequest = {
  requestId: "request", sessionId: "session", turnId: "turn", idempotencyKey: "test",
  model, systemPrompt: "private system prompt",
  messages: [{ role: "user", content: "private user text" }, { role: "assistant", content: "private reply" }],
  tools: [{ name: "private_tool", description: "private", inputSchema: {}, effect: "read" }],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function scenario(mode = "valid") {
  const remote = generateKeypair();
  const requests: { url: URL; headers: Headers; body?: string }[] = [];
  const row = {
    type: "text", id: model,
    model_spec: {
      availableContextTokens: 32000, maxCompletionTokens: 8192,
      capabilities: { supportsE2EE: true, supportsTeeAttestation: true, e2eeProtocols: ["v1"] },
    },
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const endpoint = new URL(url);
    requests.push({ url: endpoint, headers, body: init.body as string | undefined });
    if (url === VENICE_PROVIDER.modelsUrl) {
      return Response.json({ data: [
        row, { ...row, id: "plaintext-model" },
        { ...row, id: "e2ee-offline", model_spec: { ...row.model_spec, offline: true } },
        { ...row, id: "e2ee-unsupported", model_spec: { capabilities: {} } },
        { ...row, id: "e2ee-wrong-wire", model_spec: {
          capabilities: { ...row.model_spec.capabilities, e2eeProtocols: ["near-v4"] },
        } },
      ] });
    }
    if (endpoint.pathname.endsWith("/tee/attestation")) {
      if (mode === "retry-setup" && requests.length === 2) throw new TypeError("Lost the report.");
      const quote = new Uint8Array(632);
      quote[0] = 4;
      quote[4] = 0x81;
      if (mode === "debug") quote[168] = 1;
      const nonce = endpoint.searchParams.get("nonce")!;
      if (mode !== "wrong-key") quote.set(deriveEthAddress(remote.pubKeyHex), 568);
      if (mode !== "stale") quote.set(fromHex(nonce), 600);
      return Response.json({
        model: mode === "wrong-model" ? "e2ee-other" : model, signing_key: remote.pubKeyHex,
        intel_quote: toHex(quote), nonce, verified: mode !== "rejected",
      });
    }
    if (mode === "lost-post") throw new TypeError("Lost the response to an accepted request.");
    if (mode === "empty-stream") return new Response("", { headers: { "content-type": "text/event-stream" } });
    const aes = await deriveAESKey(remote.privateKey, headers.get("X-Venice-TEE-Client-Pub-Key")!);
    const answer = await encryptMessage(aes, remote.publicKey, "encrypted reply");
    const delta = mode === "plaintext" ? { content: "unsafe" }
      : mode === "plaintext-reasoning" ? { reasoning_content: "unsafe" }
      : mode === "tool" ? { tool_calls: [] }
      : mode === "tampered" ? { content: answer.slice(0, -1) + (answer.endsWith("0") ? "1" : "0") }
      : { content: answer };
    const frame = { choices: [{ delta, finish_reason: mode === "unfinished" ? null : "stop" }] };
    const formatting = mode === "padding" ? 'data: {"choices":[{"delta":{"content":" "}}]}\n\n' : "";
    const done = mode === "truncated" ? "" : mode === "cut-event" ? "data: [DONE]\n" : "data: [DONE]\n\n";
    return new Response(`${formatting}data: ${JSON.stringify(frame)}\n\n${done}`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const fabric = new BrowserInferenceFabric();
  const connected = await fabric.connectCloud({
    providerId: "venice", apiKey: "test-credential", acknowledgeDirectBrowserCredentialRisk: true,
  });
  const route = await fabric.activate(connected.connection.id, model);
  const events: InferenceEvent[] = [];
  async function run(input = request, signal = new AbortController().signal) {
    const resilient = withInferenceRetry(route.transport, { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 });
    for await (const event of resilient.stream(input, signal)) events.push(event);
  }
  return { requests, connected, route, remote, fabric, events, run };
}

describe("Venice E2EE only", () => {
  it("releases a stopped turn while the collateral library is still waiting", async () => {
    vi.mocked(js_get_collateral).mockImplementationOnce(() => new Promise(() => undefined));
    const { run, requests, events } = await scenario();
    const stop = new AbortController();
    const pending = run(request, stop.signal);
    await vi.waitFor(() => expect(js_get_collateral).toHaveBeenCalledOnce());
    stop.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(requests.filter((item) => item.body)).toHaveLength(0);
    expect(events).toEqual([]);
  });
  it("requests fresh evidence after an interrupted setup and sends the prompt once", async () => {
    const { run, requests, events } = await scenario("retry-setup");
    await run();
    expect(requests).toHaveLength(4);
    expect(requests[1].url.searchParams.get("nonce")).not.toBe(requests[2].url.searchParams.get("nonce"));
    expect(requests.filter((item) => item.body)).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("completed");
  });
  it.each(["lost-post", "empty-stream", "cut-event"])("leaves %s incomplete without redelivery or a receipt", async (mode) => {
    const { run, requests, events, fabric } = await scenario(mode);
    await expect(run()).rejects.toMatchObject({ code: mode === "lost-post" ? "network-or-cors" : "stream-truncated" });
    expect(requests).toHaveLength(3);
    expect(events.some((event) => event.type === "completed")).toBe(false);
    expect(fabric.list()[0].lastEncryptionEvidence).toBeUndefined();
  });
  it("discovers eligible text models and encrypts every message before leasing a key for the chat", async () => {
    const { requests, connected, route, remote, fabric, events, run } = await scenario();
    expect(connected.models.map((value) => value.id)).toEqual([model]);
    expect(route.pin.model).toMatchObject({
      contextWindowTokens: 32000, maxOutputTokens: 8192,
      capabilities: { "tool-calling": { state: "unsupported" }, "image-input": { state: "unsupported" } },
    });
    expect(route.transport.id).toBe("venice-e2ee-v1");
    expect(requests).toHaveLength(1);
    await run();
    expect(requests).toHaveLength(3);
    const [, report, chat] = requests;
    expect(report.url.origin).toBe("https://api.venice.ai");
    expect(report.headers.has("Authorization")).toBe(false);
    expect(chat.url.href).toBe("https://api.venice.ai/api/v1/chat/completions");
    expect(chat.headers.get("Authorization")).toBe("Bearer test-credential");
    expect(chat.headers.get("X-Venice-TEE-Model-Pub-Key")).toBe(remote.pubKeyHex);
    expect(chat.headers.get("X-Venice-TEE-Signing-Algo")).toBe("ecdsa");
    expect(chat.body).not.toContain("private");
    const payload = JSON.parse(chat.body!);
    expect(payload).toMatchObject({ stream: true, venice_parameters: { enable_e2ee: true } });
    expect(payload.tools).toBeUndefined();
    expect(await Promise.all(payload.messages.map(({ content }: { content: string }) =>
      decryptChunk(remote.privateKey, content)))).toEqual([request.systemPrompt, ...request.messages.map((m) => m.content)]);
    expect(events).toMatchObject([{ type: "text-delta", text: "encrypted reply" }, {
      type: "completed", finishReason: "stop",
      endpoint: { protocol: "venice-e2ee-v1", decryptedChunks: 1, mrTd: "0".repeat(96) },
    }]);
    expect(fabric.list()[0].lastEncryptionEvidence).toMatchObject({ model, encryptedMessages: 3, decryptedChunks: 1 });
    expect(JSON.stringify(fabric.list())).not.toContain("test-credential");
    await run();
    expect(requests[3].url.href).not.toBe(report.url.href);
    expect(requests[4].headers.get("X-Venice-TEE-Client-Pub-Key")).not.toBe(chat.headers.get("X-Venice-TEE-Client-Pub-Key"));
  });

  it("drops formatting-only padding without displaying or crediting it as an encrypted chunk", async () => {
    const { run, events, fabric } = await scenario("padding");
    await run();
    expect(events).toMatchObject([{ type: "text-delta", text: "encrypted reply" }, { type: "completed" }]);
    expect(fabric.list()[0].lastEncryptionEvidence?.decryptedChunks).toBe(1);
  });

  it.each(["stale", "wrong-model", "wrong-key", "debug", "rejected", "revoked"])(
    "never sends a prompt when the report is %s", async (mode) => {
      if (mode === "revoked") vi.mocked(js_verify).mockReturnValueOnce({ status: "Revoked" });
      const { run, requests, fabric } = await scenario(mode);
      await expect(run()).rejects.toMatchObject({ code: "encryption-failed" });
      expect(requests).toHaveLength(2);
      expect(fabric.list()[0].lastEncryptionEvidence).toBeUndefined();
    },
  );

  it.each(["plaintext", "plaintext-reasoning", "tool", "tampered", "truncated", "unfinished"])(
    "rejects %s without a fallback or success evidence", async (mode) => {
      const { run, requests, fabric, events } = await scenario(mode);
      await expect(run()).rejects.toMatchObject({
        code: ["truncated", "unfinished"].includes(mode) ? "stream-truncated" : "encryption-failed",
      });
      expect(requests).toHaveLength(3);
      expect(events.some((e) => e.type === "completed")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("unsafe");
      expect(fabric.list()[0].lastEncryptionEvidence).toBeUndefined();
    },
  );
});
