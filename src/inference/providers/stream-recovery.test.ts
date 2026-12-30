import { describe, expect, it, vi } from "vitest";
import type { InferenceEvent, InferenceRequest, InferenceTransport } from "../../core/contracts";
import { withInferenceRetry } from "../../core/inference-retry";
import {
  AnthropicBrowserTransport, OpenAiCompatibleBrowserTransport, ResponsesBrowserTransport,
  type ProviderFetch,
} from "./browser-cloud";
import { ANTHROPIC_PROVIDER, OPENAI_PROVIDER } from "./official-providers";

const request: InferenceRequest = {
  requestId: "r", turnId: "t", sessionId: "s", model: "example", idempotencyKey: "test",
  systemPrompt: "Test", messages: [], tools: [],
};
const options = { connectionGeneration: 1, connectionId: "fixture", getApiKey: () => "fixture-key", totalTimeoutMs: 100 };
const headers = { "content-type": "text/event-stream" };
const retry = { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 };
const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
const chat = (delta: object, finish_reason: string | null = null) => frame({ choices: [{ delta, finish_reason }] });
const tool = { tool_calls: [{ index: 0, id: "call", function: { name: "write", arguments: "{}" } }] };
const done = "data: [DONE]\n\n";

function transport(fetch: ProviderFetch, wire = "chat") {
  if (wire === "responses") return new ResponsesBrowserTransport(OPENAI_PROVIDER, { ...options, fetch });
  if (wire === "messages") return new AnthropicBrowserTransport(ANTHROPIC_PROVIDER, { ...options, fetch });
  return new OpenAiCompatibleBrowserTransport({ ...OPENAI_PROVIDER, protocol: "openai-compatible" }, { ...options, fetch });
}

async function run(provider: InferenceTransport, events: InferenceEvent[], signal = new AbortController().signal) {
  for await (const event of withInferenceRetry(provider, retry).stream(request, signal)) events.push(event);
}

describe("field recovery at the cloud stream boundary", () => {
  it.each(["dispatch", "headers", "hidden tool", "gateway"])("does not redeliver after an ambiguous %s loss", async (stage) => {
    const fetch = vi.fn(async () => {
      if (stage === "dispatch") throw new TypeError("connection lost");
      if (stage === "gateway") return new Response(null, { status: 504 });
      return new Response(stage === "hidden tool" ? chat(tool) : "", { headers });
    });
    const events: InferenceEvent[] = [];
    await expect(run(transport(fetch), events)).rejects.toThrow();
    expect(events).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("separates a dropped reader from malformed bytes and does not expose its untrusted diagnostic", async () => {
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("fixture-key")); },
    }), { headers }));
    const failure = await run(transport(fetch), []).catch((error) => error);
    expect(failure).toMatchObject({ code: "stream-interrupted", message: expect.stringMatching(/connection/i) });
    expect(failure.message).not.toContain("fixture-key");
    expect(failure.cause).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["chat", chat({ content: "partial" }) + chat({}, "stop").trimEnd()],
    ["responses", frame({ type: "response.completed" }).trimEnd() + "\n"],
    ["messages", frame({ type: "message_stop" }).trimEnd()],
  ])("does not commit a %s terminal event cut off before its blank line", async (wire, data) => {
    const events: InferenceEvent[] = [];
    const fetch = vi.fn(async () => new Response(data, { headers }));
    await expect(run(transport(fetch, wire), events)).rejects.toMatchObject({ code: "stream-truncated" });
    expect(events.some((event) => event.type === "completed")).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["chat", chat(tool, "length") + done],
    ["chat", chat(tool) + done],
    ["chat", chat({}, "stop") + chat(tool, "tool_calls") + done],
    ["chat", chat({}, "stop") + done],
    ["responses", frame({ type: "response.completed", response: { status: "failed" } })],
    ["responses", frame({ type: "response.output_item.added", item: { type: "function_call", id: "id", name: "write" } })
      + frame({ type: "response.completed", response: { status: "completed" } })],
    ["responses", frame({ type: "response.output_item.added", item: { type: "function_call", id: "id", name: "write" } })
      + frame({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } })],
    ["messages", frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "id", name: "write" } })
      + frame({ type: "message_delta", delta: { stop_reason: "max_tokens" } }) + frame({ type: "message_stop" })],
  ])("never releases tools from an incomplete %s response", async (wire, data) => {
    const events: InferenceEvent[] = [];
    await expect(run(transport(async () => new Response(data, { headers }), wire), events)).rejects.toThrow();
    expect(events.some((event) => event.type === "completed" || event.type === "tool-call")).toBe(false);
  });

  it.each([
    ["chat", chat({ content: "ok" }, "stop") + done],
    ["responses", frame({ type: "response.completed" })],
    ["messages", frame({ type: "message_stop" })],
  ])("settles on the %s terminal event even if the socket is kept open", async (wire, data) => {
    const cancel = vi.fn();
    const events: InferenceEvent[] = [];
    const provider = transport(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(data)); }, cancel,
    }), { headers }), wire);
    await run(provider, events);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
    expect(cancel).toHaveBeenCalledOnce();
  }, 500);

  it.each(["headers", "body"])("enforces its deadline even when a stalled %s promise ignores AbortSignal", async (stage) => {
    const fetch = vi.fn(async (): Promise<Response> => stage === "headers"
      ? new Promise(() => undefined) : new Response(new ReadableStream(), { headers }));
    await expect(run(transport(fetch), [])).rejects.toMatchObject({ code: "timeout" });
    expect(fetch).toHaveBeenCalledOnce();
  }, 500);
});
