import { readFile } from "node:fs/promises";
import { initSync as initDcap } from "@phala/dcap-qvl-web";
import { expect, it } from "vitest";
import { endpointCheck } from "../../core/conversation-receipt";
import { initSync as initChutes } from "../chutes/wasm/chutes_e2ee_wasm.js";
import { OpenAiCompatibleBrowserTransport, ProviderTransportError, type PhalaAuditCheck, type ProviderFetch } from "./browser-cloud";
import { CHUTES_PROVIDER, PHALA_PROVIDER, VENICE_PROVIDER } from "./official-providers";

// Each invocation explicitly selects ONE potentially billable turn. Never
// discover credentials in the workspace, provider profiles, or default keys.
const selection = process.env.AIRSHIP_LIVE_ENCRYPTED_TURN;
const prompt = "Reply with only the word OK.";
const system = "This is a connection test. Answer in one word.";

async function probe(
  provider: typeof CHUTES_PROVIDER | typeof VENICE_PROVIDER | typeof PHALA_PROVIDER,
  model: string,
  credential: string,
  send: ProviderFetch,
) {
  const chutes = provider.id === "chutes";
  const phala = provider.id === "phala";
  const invoke = chutes ? "https://api.chutes.ai/e2e/invoke" : "https://api.venice.ai/api/v1/chat/completions";
  const signal = AbortSignal.timeout(90_000);
  let stage = "configuration";
  let privateMetadata: string | undefined;
  let posts = 0;
  let audit: PhalaAuditCheck | undefined;
  let receiptRequests = 0;
  try {
    if (!credential || !model) throw new Error();
    if (phala) {
      initDcap({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
      stage = "gateway verification and catalog";
    }
    const transport = new OpenAiCompatibleBrowserTransport(provider, {
      connectionId: "live-" + provider.id,
      connectionGeneration: 1,
      getApiKey: () => {
        if (phala && stage !== "encrypted invocation" && stage !== "serving receipt") throw new Error();
        return credential;
      },
      onEncryptionEvidence: (_evidence, check) => { audit = check; },
      bridge: null,
      fetch: async (input, init) => {
        if (phala) {
          const outer = new Request(input, init);
          if (outer.url !== "https://inference.phala.com/.well-known/ohttp-gateway"
            || outer.credentials !== "omit" || outer.redirect !== "error" || outer.referrerPolicy !== "no-referrer"
            || outer.headers.has("authorization") || outer.headers.has("x-api-key")) throw new Error();
          if (outer.method === "POST") {
            if (outer.headers.get("content-type") !== "message/ohttp-chunked-req") throw new Error();
            const bytes = Buffer.from(await outer.arrayBuffer());
            if (!bytes.length || bytes.includes(prompt) || bytes.includes(system) || bytes.includes(credential)) throw new Error();
            // Attestation, catalog and receipt reads are also sealed POSTs.
            // Permit exactly one outbound message during the chat stage.
            if (stage === "encrypted invocation" && ++posts !== 1) throw new Error();
            if (stage === "serving receipt" && ++receiptRequests > 2) throw new Error();
          } else if (outer.method !== "GET" || stage === "encrypted invocation") throw new Error();
          return send(input, init);
        }
        const url = String(input);
        if (!init) throw new Error();
        const method = init.method;
        if (method === "POST") {
          stage = "encrypted invocation";
          if (++posts !== 1 || url !== invoke || init?.redirect !== "error") throw new Error();
          const body = init.body;
          if (chutes ? !(body instanceof Uint8Array) : typeof body !== "string") throw new Error();
          const bytes = typeof body === "string" ? Buffer.from(body) : Buffer.from(body as Uint8Array);
          if (!bytes.length || bytes.includes(prompt) || bytes.includes(system)) throw new Error();
        } else if (method !== "GET") throw new Error();
        else if (url === provider.modelsUrl) stage = "model catalog";
        else if (chutes && url.startsWith("https://api.chutes.ai/e2e/instances/")) stage = "instance lease";
        else if (chutes && url.startsWith("https://api.chutes.ai/chutes/")) stage = "endpoint verification";
        else if (chutes && (url.startsWith("https://api.chutes.ai/instances/") || url === "https://api.chutes.ai/servers/tdx/measurements")) stage = "endpoint verification";
        else if (!chutes && url.startsWith("https://api.venice.ai/api/v1/tee/attestation?")) stage = "endpoint verification";
        else throw new Error();
        const authorized = method === "POST" || url === provider.modelsUrl || url === privateMetadata
          || (chutes && (url.startsWith("https://api.chutes.ai/instances/") || url.startsWith("https://api.chutes.ai/e2e/instances/")));
        if (new Headers(init.headers).has("authorization") !== authorized || init.redirect !== "error") throw new Error();
        const response = await send(input, init);
        if (chutes && !authorized && [401, 403, 404].includes(response.status)
          && /^https:\/\/api\.chutes\.ai\/chutes\/[\w-]+$/u.test(url)) privateMetadata = url;
        if (method === "POST" && response.ok) stage = "encrypted response";
        return response;
      },
    });
    const models = await transport.listModels(signal);
    stage = "encrypted model selection";
    if (!models.some((entry) => entry.id === model)) throw new Error();
    stage = "WASM initialization";
    if (!phala) initDcap({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
    if (chutes) initChutes({ module: await readFile("src/inference/chutes/wasm/chutes_e2ee_wasm_bg.wasm") });
    const id = crypto.randomUUID();
    let answer = "";
    let completed = false;
    if (phala) stage = "encrypted invocation";
    for await (const event of transport.stream({
      requestId: id, sessionId: id, turnId: id, idempotencyKey: id, model,
      systemPrompt: system, messages: [{ role: "user", content: prompt }], tools: [],
    }, signal)) {
      if (event.type === "tool-call" || completed) throw new Error();
      if (event.type === "text-delta") answer += event.text;
      if (answer.length > 128) throw new Error();
      if (event.type === "completed") {
        stage = "completion evidence";
        const evidence = endpointCheck(event.endpoint);
        if (!evidence || evidence.protocol !== provider.contentEncryption || event.finishReason !== "stop") throw new Error();
        completed = true;
      }
    }
    stage = "decrypted answer";
    if (posts !== 1 || !completed || !/^ok[.!]?$/iu.test(answer.trim())) throw new Error();
    if (phala) {
      stage = "serving receipt";
      if (!audit) throw new Error();
      const result = await audit(signal);
      if (receiptRequests !== 2 || !["asserted", "refuted", "unknown"].includes(result.acceleratorStatus)) throw new Error();
      console.info("Verified Phala serving receipt; accelerator coverage:", result.acceleratorStatus);
    }
  } catch (error) {
    // Neither provider error text, response bodies, model IDs, URLs, headers,
    // nor the original exception's cause may reach a reporter.
    const status = error instanceof ProviderTransportError && Number.isInteger(error.status) ? " (HTTP " + error.status + ")" : "";
    throw new Error(provider.id + ": stopped at " + stage + status);
  }
}

for (const provider of [CHUTES_PROVIDER, VENICE_PROVIDER, PHALA_PROVIDER]) {
  it.runIf(selection === provider.id)("one live encrypted " + provider.id + " turn", async () => {
    const prefix = "AIRSHIP_LIVE_" + provider.id.toUpperCase();
    if (process.env.NODE_DEBUG || process.env.DEBUG) throw new Error("Disable debug logging before a live turn.");
    await probe(provider, process.env[prefix + "_MODEL"]?.trim() ?? "", process.env[prefix + "_KEY"]?.trim() ?? "", fetch);
  }, 100_000);

  if (provider === PHALA_PROVIDER) {
    it("stops Phala on a public gateway refusal without releasing the key", async () => {
      const requests: Request[] = [];
      await expect(probe(provider, "fixture-model", "synthetic-key", async (input, init) => {
        requests.push(new Request(input, init));
        return new Response("private refusal detail", { status: 401 });
      })).rejects.toEqual(new Error("phala: stopped at gateway verification and catalog"));
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("GET");
      expect(requests[0]!.headers.has("authorization")).toBe(false);
    });
    continue;
  }

  it("reports a sanitized " + provider.id + " refusal without an inference call", async () => {
    let calls = 0;
    await expect(probe(provider, "fixture-model", "synthetic-key", async () => {
      calls++;
      return new Response("private refusal detail", { status: 401 });
    })).rejects.toEqual(new Error(provider.id + ": stopped at model catalog (HTTP 401)"));
    expect(calls).toBe(1);
  });

  it("stops " + provider.id + " before submission on a setup refusal", async () => {
    const chutes = provider.id === "chutes";
    const stage = chutes ? "instance lease" : "endpoint verification";
    const model = chutes ? { id: "fixture-model", chute_id: "demo", confidential_compute: true } : {
      id: "e2ee-fixture", type: "text",
      model_spec: { capabilities: { supportsE2EE: true, supportsTeeAttestation: true, e2eeProtocols: ["v1"] } },
    };
    const requests: string[] = [];
    await expect(probe(provider, model.id, "synthetic-key", async (input, init) => {
      requests.push(init?.method ?? "");
      if (String(input) === provider.modelsUrl) return Response.json({ data: [model] });
      return new Response("private refusal detail", { status: 403 });
    })).rejects.toEqual(new Error(provider.id + ": stopped at " + stage + " (HTTP 403)"));
    expect(requests).toEqual(["GET", "GET"]);
  });
}
