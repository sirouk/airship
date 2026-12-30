import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, hkdfSync, randomBytes, sign } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { initSync } from "../chutes/wasm/chutes_e2ee_wasm.js";
import { OpenAiCompatibleBrowserTransport } from "./browser-cloud";
import { CHUTES_PROVIDER } from "./official-providers";
import { InferenceConnectionRegistry } from "./connection-registry";
import { InferenceProviderCatalog } from "./provider-catalog";
import { createLocalReceipt } from "../../core/conversation-receipt";
import { withInferenceRetry } from "../../core/inference-retry";
import type { InferenceEvent, InferenceRequest } from "../../core/contracts";

// This test substitutes only hardware reports. A separate implementation acts
// as the receiving endpoint, exercising the actual shipped WASM end to end.
vi.mock("./intel-tdx", () => ({ verifyDcap: vi.fn(async () => ({})) }));
vi.mock("../chutes/nvidia-gpu", () => ({
  verifyNvidiaGpuEvidence: vi.fn(async () => ({ state: "matched", verifiedCount: 1 })),
  certificateSpki: (fixture: Uint8Array) => fixture,
}));
const responder = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = responder.publicKey.export({ type: "spki", format: "der" });
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest();
initSync({ module: readFileSync("src/inference/chutes/wasm/chutes_e2ee_wasm_bg.wasm") });
const request: InferenceRequest = {
  requestId: "request", sessionId: "session", turnId: "turn", idempotencyKey: "test",
  model: "org/example", systemPrompt: "only in ciphertext", tools: [],
  messages: [{ role: "user", content: "hello" }],
};

function endpoint(mode: string, options: {
  hosts?: string[];
  keys?: ReturnType<typeof ml_kem768.keygen>;
  connections?: InferenceConnectionRegistry;
  beforeReport?: (number: number) => Promise<void>;
} = {}) {
  const keys = options.keys ?? ml_kem768.keygen();
  const key = Buffer.from(keys.publicKey).toString("base64");
  const routes: string[] = [];
  const evidence = vi.fn();
  const setup = vi.fn();
  const sent: string[] = [];
  let directoryReads = 0;
  let reports = 0;
  const events: InferenceEvent[] = [];
  const host = () => options.hosts?.[directoryReads - 1] ?? "instance";
  const transport = new OpenAiCompatibleBrowserTransport(CHUTES_PROVIDER, {
    connectionId: "local-test", connectionGeneration: options.connections?.require("local-test").generation ?? 1,
    ...(options.connections ? { connections: options.connections } : { getApiKey: () => "test" }),
    onEncryptionEvidence: evidence,
    fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(String(url));
      routes.push(pathname);
      if (mode === "retry-setup" && pathname === "/e2e/instances/demo" && routes.length === 2) {
        throw new TypeError("Lost the connection before requesting an instance.");
      }
      const headers = new Headers(init?.headers);
      if (options.connections && !pathname.startsWith("/chutes/") && !pathname.startsWith("/servers/")) {
        expect(headers.get("authorization")).toBe("Bearer synthetic-oauth-grant");
      }
      if (pathname === "/v1/models") return Response.json({ data: [{ id: request.model, chute_id: "demo" }] });
      const privateMeta = pathname === "/chutes/demo" && mode === "private" && routes.filter((route) => route === pathname).length === 2;
      expect(headers.has("authorization")).toBe(privateMeta || (!pathname.startsWith("/chutes/") && pathname !== "/servers/tdx/measurements"));
      if (pathname === "/e2e/instances/demo") {
        if (mode === "discovery-unreachable") throw new TypeError("private-network-diagnostic");
        if (mode === "limit-discovery") return new Response(null, { status: 429 });
        const next = ++directoryReads > 1;
        const renewal = routes.filter((path) => path === pathname).length === 2 && mode.startsWith("slow");
        const ttl = mode === "expired" ? -1 : mode.startsWith("slow") && (!renewal || mode === "slow-again") ? 3 : 60;
        return Response.json({
          nonce_expires_at: mode === "no-expiry" ? undefined : Math.floor(Date.now() / 1000) + ttl,
          instances: [...(mode === "public-partial" || mode === "public-contradiction" || mode === "public-rotated"
            || (next && mode.startsWith("public-warm")))
            ? [{ instance_id: "other", config_id: "config", version: "version", e2e_pubkey: key, nonces: ["other"] }] : [], {
            instance_id: next && (mode === "slow-instance" || mode === "rotate-instance") ? "different" : host(),
            config_id: mode === "public-rotated" || (next && (mode === "slow-config" || mode === "rotate-config")) ? "changed" : "config",
            version: (next && (mode === "slow-version" || mode === "rotate-version"))
              || (mode === "rollback-version" && directoryReads === 2) ? "changed" : "version",
            e2e_pubkey: next && (mode === "slow-key" || mode === "rotate-key") ? "different" : key,
            nonces: [next && mode !== "slow-repeat" ? "fresh" + directoryReads : "nonce"],
          }],
        });
      }
      if (pathname === "/chutes/demo" && mode === "private" && !privateMeta) return new Response(null, { status: 404 });
      if (pathname === "/chutes/demo") return Response.json({
        chute_id: mode === "route" ? "different" : "demo", tee: mode !== "no-tee", public: !mode.startsWith("private"),
        node_selector: { gpu_count: mode === "missing" ? undefined : ["selector", "unsigned"].includes(mode) ? 2 : 1 },
      });
      if (pathname === "/servers/tdx/measurements") {
        const mrtd = "0".repeat(96);
        const row = { gpu_count: mode === "undersized" ? 0 : 8, mrtd,
          version: mode === "legacy" ? "1.5.0" : mode === "malformed-version" ? "1.6.1foo" : "1.6.1",
          nvswitch_count: mode === "wrong-switches" ? 1 : 0, rtmr0: mrtd, rtmr1: mrtd, rtmr2: mrtd,
          rtmr3: mode === "runtime" ? "1".repeat(96) : mrtd };
        return Response.json(mode === "ambiguous" ? [row, { ...row, version: "1.5.0" }] : [row]);
      }
      if (pathname.startsWith("/instances/") && (mode.startsWith("public") || mode === "private-refusal")) {
        return new Response(null, { status: mode === "public-forbidden" ? 403 : 401 });
      }
      if (pathname === "/instances/other/evidence" || pathname === "/instances/different/evidence") {
        return Response.json({ instance_id: "instance" });
      }
      if (pathname.startsWith("/instances/") || pathname === "/chutes/demo/evidence") {
        if (mode === "public-interrupted") return new Response("not for display", { status: 502 });
        const instance = pathname.startsWith("/instances/") ? pathname.split("/")[2] : host();
        reports++;
        await options.beforeReport?.(reports);
        if ((mode === "public-wait" && reports === 1) || mode === "public-limit") {
          return new Response(null, { status: 429, headers: { "retry-after": "43" } });
        }
        if (mode === "public-hidden" && reports === 1) return new Response(null, { status: 429 });
        const quote = Buffer.alloc(636);
        quote[0] = 4; quote[4] = 0x81;
        const nonce = searchParams.get("nonce")!;
        expect(nonce).toMatch(/^[0-9a-f]{64}$/u);
        const gpus = mode === "unsigned" ? [{}, {}] : [{}];
        const gpuText = JSON.stringify(gpus, null, 2);
        const workload = { image_digest: "sha256:" + "ad".repeat(32),
          chute_id: mode === "workload" ? "different" : "demo", config_id: mode === "config" ? "changed" : "config" };
        const n = sha(nonce + key);
        const digest = mode === "legacy" || mode === "downgrade" ? n : sha(Buffer.concat([
          n, Buffer.from(workload.image_digest.slice(7), "hex"),
          sha(workload.chute_id), sha(workload.config_id), sha(gpuText), sha("[]"),
        ]));
        if (mode !== "stale" && mode !== "public-stale" && !(mode === "public-warm-stale" && reports > 1)
          && !(mode === "stale-second" && reports === 2)) quote.set(digest, 568);
        if (mode !== "wrong-cert") quote.set(sha(spki), 600);
        if (mode === "debug") quote[168] = 1;
        if (mode === "unknown") quote[184] = 1;
        const signed = { quote: quote.toString("base64"), gpu_evidence: gpuText,
          nvswitch_evidence: mode === "legacy" ? null : "[]", workload: mode === "legacy" ? null : workload };
        const body = Buffer.from(JSON.stringify({ nonce: mode === "bad-challenge" ? "other" : nonce, evidence: signed }));
        const report = {
          instance_id: instance, quote: signed.quote, gpu_evidence: mode === "altered-gpu" ? [{ altered: true }] : gpus,
          gpu_evidence_raw: mode === "altered-raw" ? JSON.stringify(gpus) : gpuText,
          nvswitch_evidence_raw: signed.nvswitch_evidence, workload: signed.workload, certificate: spki.toString("base64"),
          attested_body: body.toString("base64"),
          signature: mode === "no-signature" ? null
            : sign("sha256", mode === "invalid-signature" ? Buffer.from("other") : body, responder.privateKey).toString("base64"),
        };
        if (pathname.startsWith("/instances/")) return Response.json(report);
        if (mode === "public-malformed") return Response.json(report);
        if (mode === "public-partial" || mode === "public-rotated" || mode === "public-contradiction") {
          return Response.json({ evidence: [report], failed_instance_ids: mode === "public-contradiction"
            ? ["other", "instance"] : ["other"] });
        }
        return Response.json({ evidence: [{ instance_id: "other" },
          ...mode === "public-missing" ? [] : mode === "public-duplicate" ? [report, report] : [report]] });
      }
      expect(pathname).toBe("/e2e/invoke");
      if (mode === "limit-invoke") return new Response(null, { status: 429 });
      if (mode === "lost-post") throw new TypeError("Lost the response to an accepted request.");
      sent.push(headers.get("x-e2e-nonce")!);
      const sequence = Number(headers.get("x-e2e-nonce")!.replace("fresh", "")) || 1;
      expect(headers.get("x-instance-id")).toBe(options.hosts?.[sequence - 1] ?? "instance");
      expect(headers.get("content-type")).toBe("application/octet-stream");
      const body = Buffer.from(init!.body as Uint8Array);
      expect(body.includes(request.systemPrompt)).toBe(false);
      const ct = body.subarray(0, 1088);
      const secret = ml_kem768.decapsulate(ct, keys.secretKey);
      const reqKey = hkdfSync("sha256", secret, ct.subarray(0, 16), "e2e-req-v1", 32);
      const dec = createDecipheriv("chacha20-poly1305", Buffer.from(reqKey), body.subarray(1088, 1100), { authTagLength: 16 });
      dec.setAuthTag(body.subarray(-16));
      const payload = JSON.parse(gunzipSync(Buffer.concat([dec.update(body.subarray(1100, -16)), dec.final()])).toString());
      expect(payload.messages[0].content).toBe(request.systemPrompt);
      const { sharedSecret, cipherText } = ml_kem768.encapsulate(Buffer.from(payload.e2e_response_pk, "base64"));
      const stream = hkdfSync("sha256", sharedSecret, cipherText.subarray(0, 16), "e2e-stream-v1", 32);
      const frame = (v: object) => "data: " + JSON.stringify(v) + "\r\n\r\n";
      const encrypt = (text: string) => {
        const iv = randomBytes(12);
        const enc = createCipheriv("chacha20-poly1305", Buffer.from(stream), iv, { authTagLength: 16 });
        return frame({ e2e: Buffer.concat([iv, enc.update(text), enc.final(), enc.getAuthTag()]).toString("base64") });
      };
      const start = frame({ e2e_init: Buffer.from(cipherText).toString("base64") });
      const delta = frame({ choices: [{ delta: { content: "Hello" }, finish_reason: null }] });
      const last = frame({ choices: [{ delta: {}, finish_reason: "stop" }] });
      const finish = "data: [DONE]\n\n";
      const first = encrypt(delta.slice(0, -3));
      const inner = mode === "cut-event" ? last.trimEnd()
        : (mode === "partial" ? "" : last) + (["outer-only", "missing-done"].includes(mode) ? "" : finish);
      const rest = mode === "repeated" ? first : encrypt(delta.slice(-3) + inner);
      const outer = ["inner-only", "missing-done"].includes(mode) ? "" : finish;
      return new Response(start + first + rest + outer, { headers: { "content-type": "text/event-stream" } });
    },
  });
  async function read(signal = new AbortController().signal) {
    const resilient = withInferenceRetry(transport, { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 });
    for await (const event of resilient.stream(request, signal, setup)) events.push(event);
    return events;
  }
  return { routes, read, events, evidence, sent, setup };
}

describe("Chutes WebAssembly transport", () => {
  it.each(["valid", "public"])("reuses the exact A proof after A → B → A on %s, with three fresh leases", async mode => {
    const { read, evidence, sent, routes, setup } = endpoint(mode, { hosts: ["A", "B", "A"] });
    for (let i = 0; i < 3; i++) await read();
    expect(routes.filter(path => path === "/e2e/instances/demo")).toHaveLength(3);
    expect(routes.filter(path => path.startsWith("/instances/"))).toEqual(["/instances/A/evidence", "/instances/B/evidence"]);
    expect(sent).toEqual(["nonce", "fresh2", "fresh3"]);
    expect(evidence.mock.calls[1]![0]).toMatchObject({ instanceId: "B", verification: "fresh" });
    expect(evidence.mock.calls[2]).toEqual([{ ...evidence.mock.calls[0]![0], instanceId: "A", verification: "cached" }]);
    expect(setup.mock.calls.flat().join(" ")).toContain("Endpoint changed");
  });
  it("drops previous evidence after version rotation even if discovery rolls back", async () => {
    const { read, evidence } = endpoint("rollback-version");
    for (let i = 0; i < 3; i++) await read();
    expect(evidence.mock.calls.map(([value]) => value.verification)).toEqual(["fresh", "fresh", "fresh"]);
  });
  it("fails a bad B check without substituting A or evicting it, and rechecks B later", async () => {
    const { read, evidence, sent, routes } = endpoint("stale-second", { hosts: ["A", "B", "A", "B"] });
    await read();
    await expect(read()).rejects.toThrow("Chutes key binding check failed");
    await read();
    await read();
    expect(sent).toEqual(["nonce", "fresh3", "fresh4"]);
    expect(evidence.mock.calls.map(([value]) => value.verification)).toEqual(["fresh", "cached", "fresh"]);
    expect(routes.filter(path => path.startsWith("/instances/"))).toEqual([
      "/instances/A/evidence", "/instances/B/evidence", "/instances/B/evidence",
    ]);
  });
  it("checks the oldest host again after a full cache of distinct hosts", async () => {
    const hosts = Array.from({ length: 17 }, (_, i) => "host-" + i);
    const { read, evidence } = endpoint("valid", { hosts: [...hosts, "host-0", "host-16"] });
    for (let i = 0; i < 19; i++) await read();
    expect(evidence.mock.calls.slice(-2).map(([value]) => value.verification)).toEqual(["fresh", "cached"]);
  });
  it("binds cached checks to one OAuth connection generation while keeping public evidence anonymous", async () => {
    const connections = new InferenceConnectionRegistry(new InferenceProviderCatalog([CHUTES_PROVIDER]));
    const keys = ml_kem768.keygen();
    const connect = () => connections.connectOAuth({
      id: "local-test", providerId: "chutes", authMethodId: "chutes-local", label: "Test",
      accessToken: "synthetic-oauth-grant", scopes: ["profile", "chutes:invoke"],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    connect();
    const first = endpoint("public", { connections, keys });
    await first.read();
    await first.read();
    expect(first.sent).toEqual(["nonce", "fresh2"]);
    expect(first.routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(1);
    expect(first.events.at(-1)).toMatchObject({ type: "completed", finishReason: "stop" });
    connect();
    await expect(first.read()).rejects.toThrow();
    expect(first.sent).toHaveLength(2);
    const second = endpoint("public", { connections, keys });
    await second.read();
    expect(second.evidence.mock.calls[0]![0].verification).toBe("fresh");
    expect(second.routes).toContain("/chutes/demo/evidence");
  });
  it.each([
    ["discovery-unreachable", "Chutes endpoint discovery interrupted (network or browser access)"],
    ["public-interrupted", "Chutes endpoint verification interrupted (HTTP 502)"],
  ])("identifies %s without exposing provider content or sending a prompt", async (mode, stage) => {
    const { read, sent } = endpoint(mode);
    await expect(read()).rejects.toMatchObject({
      code: "setup-interrupted", message: stage + ". No prompt was sent on this attempt.",
    });
    expect(sent).toHaveLength(0);
  });
  it("prefers a still-listed verified key despite roster shuffling and renews the original check on expiry", async () => {
    const { read, routes, sent, evidence, setup } = endpoint("public-warm");
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await read();
      now.mockReturnValue(start + 119_000);
      await read();
      expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(1);
      expect(sent).toEqual(["nonce", "fresh2"]);
      expect(evidence.mock.calls[0]![0].verification).toBe("fresh");
      expect(evidence.mock.calls[1]).toEqual([{ ...evidence.mock.calls[0]![0], verification: "cached" }]);
      now.mockReturnValue(start + 120_000);
      // The provider shuffles the roster. Recheck the previous endpoint,
      // not the unrelated first row. Never recycle the old proof or nonce.
      await read();
      expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(2);
      expect(routes).not.toContain("/instances/other/evidence");
      expect(evidence.mock.calls[2]![0].verification).toBe("fresh");
      expect(setup.mock.calls.flat().join(" ")).toContain("Verification expired");
      expect(evidence.mock.calls[2]![0].quoteDigest).not.toBe(evidence.mock.calls[0]![0].quoteDigest);
      expect(sent).toEqual(["nonce", "fresh2", "fresh3"]);
    } finally { now.mockRestore(); }
  });
  it("never substitutes stale evidence when the new challenge fails", async () => {
    const { read, sent } = endpoint("public-warm-stale");
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await read();
      now.mockReturnValue(start + 120_000);
      await expect(read()).rejects.toThrow("Chutes key binding check failed. No prompt was sent");
      expect(sent).toEqual(["nonce"]);
    } finally { now.mockRestore(); }
  });
  it("uses a new verified lease from a partial public batch without repeating the quote request", async () => {
    const { read, sent, routes, evidence } = endpoint("public-partial");
    await read();
    await read();
    expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(1);
    expect(evidence.mock.calls[1]![0]).toMatchObject({ verification: "cached", instanceId: "instance" });
    expect(sent).toEqual(["nonce", "fresh2"]);
  });
  it.each(["public-rotated", "public-contradiction"])("rejects a mismatched alternative %s", async mode => {
    const { read, sent } = endpoint(mode);
    await expect(read()).rejects.toThrow("No prompt was sent");
    expect(sent).toHaveLength(0);
  });
  it("coalesces a concurrent check, not the encryption contexts or leases", async () => {
    const { read, routes, sent, evidence } = endpoint("public-warm");
    await Promise.all([read(), read()]);
    expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(1);
    expect(sent.sort()).toEqual(["fresh2", "nonce"]);
    expect(evidence).toHaveBeenCalledTimes(2);
  });
  it.each(["both", "owner", "waiter"])("isolates an interleaved host while sharing A: %s", async scenario => {
    const owner = new AbortController();
    const waiter = new AbortController();
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const beforeReport = vi.fn(async (ordinal: number) => { if (ordinal === 1) await pause; });
    const { read, setup, sent, routes, evidence } = endpoint("valid", {
      hosts: ["A", "B", "A", "A"], beforeReport,
    });
    const first = read(owner.signal);
    await vi.waitFor(() => expect(beforeReport).toHaveBeenCalledOnce());
    await read();
    const third = read(waiter.signal);
    await vi.waitFor(() => expect(setup).toHaveBeenCalledWith("Waiting for endpoint verification"));
    const outcomes = Promise.all([
      scenario === "owner" ? expect(first).rejects.toMatchObject({ code: "cancelled" }) : first,
      scenario === "waiter" ? expect(third).rejects.toMatchObject({ code: "cancelled" }) : third,
    ]);
    if (scenario === "owner") owner.abort();
    if (scenario === "waiter") waiter.abort();
    release();
    await outcomes;
    await read();
    expect(routes.filter(path => path === "/instances/A/evidence")).toHaveLength(scenario === "owner" ? 2 : 1);
    const expected = ["fresh2", "fresh4"];
    if (scenario !== "owner") expected.push("nonce");
    if (scenario !== "waiter") expected.push("fresh3");
    expect(sent.sort()).toEqual(expected.sort());
    expect(evidence.mock.calls.at(-1)![0]).toMatchObject({ verification: "cached", instanceId: "A" });
    if (scenario === "both") expect(evidence.mock.calls.map(([value]) => value.verification)).toContain("shared");
  });
  it.each(["key", "config", "instance", "version"])("never trusts a changed %s without a new report", async field => {
    const { read, routes, sent } = endpoint("rotate-" + field);
    await read();
    if (field === "version") await read();
    else await expect(read()).rejects.toMatchObject({ code: "encryption-failed" });
    expect(routes.filter(path => path.endsWith("/evidence"))).toHaveLength(2);
    expect(sent).toHaveLength(field === "version" ? 2 : 1);
  });
  it.each(["discovery", "invoke"])("identifies a %s 429 without spraying retries", async stage => {
    const { read, routes } = endpoint("limit-" + stage);
    await expect(read()).rejects.toMatchObject({
      code: stage === "invoke" ? "chutes-inference-limit" : "chutes-discovery-limit", status: 429,
    });
    expect(routes.filter(path => path === "/e2e/instances/demo")).toHaveLength(1);
    expect(routes.filter(path => path === "/e2e/invoke")).toHaveLength(stage === "invoke" ? 1 : 0);
  });
  it("respects the 43-second verification cooldown and sends only once after recovery", async () => {
    vi.useFakeTimers();
    try {
      const { read, routes, sent, setup } = endpoint("public-wait");
      const reply = read();
      await vi.advanceTimersByTimeAsync(42_999);
      expect(setup.mock.calls.flat().join(" ")).toContain("Retrying verification");
      expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(1);
      expect(sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      await reply;
      expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(2);
      expect(sent).toEqual(["nonce"]);
    } finally { vi.useRealTimers(); }
  });
  it("can stop a cooldown even if the browser hid Retry-After", async () => {
    const { read, setup, sent } = endpoint("public-hidden");
    const controller = new AbortController();
    setup.mockImplementation((stage: string) => {
      if (stage.startsWith("Retrying verification")) controller.abort();
    });
    await expect(read(controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(sent).toHaveLength(0);
  });
  it("reacquires an expired lease before spending the next report request", async () => {
    vi.useFakeTimers();
    try {
      const { read, routes, sent } = endpoint("public-hidden");
      const reply = read();
      await vi.advanceTimersByTimeAsync(60_300);
      await reply;
      expect(routes.filter(path => ["/chutes/demo/evidence", "/e2e/instances/demo"].includes(path)))
        .toEqual(["/e2e/instances/demo", "/chutes/demo/evidence", "/e2e/instances/demo", "/chutes/demo/evidence"]);
      expect(sent).toEqual(["fresh2"]);
    } finally { vi.useRealTimers(); }
  });
  it("stops at a second evidence refusal, without the ordinary transport retry loop", async () => {
    vi.useFakeTimers();
    try {
      const { read, routes, sent } = endpoint("public-limit");
      const reply = expect(read()).rejects.toMatchObject({ code: "chutes-verification-limit", status: 429 });
      await vi.advanceTimersByTimeAsync(43_500);
      await reply;
      expect(routes.filter(path => path === "/chutes/demo/evidence")).toHaveLength(2);
      expect(sent).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });
  it.each(["public", "public-forbidden", "private", "legacy"])("checks the exact %s instance with least authority", async (mode) => {
    const { routes, read } = endpoint(mode);
    expect((await read()).at(-1)).toMatchObject({ type: "completed", finishReason: "stop" });
    expect(routes.includes("/chutes/demo/evidence")).toBe(mode.startsWith("public"));
    expect(routes.filter((path) => path === "/e2e/invoke")).toHaveLength(1);
  });
  it.each(["public-missing", "public-duplicate", "public-stale", "public-malformed", "private-refusal"])(
    "refuses %s without invoking", async (mode) => {
      const { routes, read } = endpoint(mode);
      await expect(read()).rejects.toMatchObject({ code: mode === "private-refusal" ? "http" : "encryption-failed" });
      expect(routes.includes("/chutes/demo/evidence")).toBe(mode !== "private-refusal");
      expect(routes).not.toContain("/e2e/invoke");
    },
  );
  it("renews a short lease once, retaining the attested instance and using only the new nonce", async () => {
    const { routes, read, sent } = endpoint("slow");
    expect((await read()).at(-1)).toMatchObject({ type: "completed", finishReason: "stop" });
    expect(sent).toEqual(["fresh2"]);
    expect(routes.filter((path) => path === "/e2e/instances/demo")).toHaveLength(2);
    expect(routes.filter((path) => path === "/instances/instance/evidence")).toHaveLength(1);
    expect(routes.filter((path) => path === "/e2e/invoke")).toHaveLength(1);
  });
  it.each(["expired", "no-expiry", "slow-instance", "slow-key", "slow-repeat", "slow-again",
    "selector", "missing", "route", "workload", "no-tee", "unsigned", "undersized", "runtime",
    "config", "slow-config", "slow-version", "wrong-switches", "wrong-cert", "downgrade", "ambiguous", "malformed-version",
    "bad-challenge", "altered-raw", "altered-gpu", "no-signature", "invalid-signature"])(
    "rejects %s before an invocation", async (mode) => {
      const { routes, read, evidence } = endpoint(mode);
      await expect(read()).rejects.toMatchObject({ code: "encryption-failed" });
      expect(routes).not.toContain("/e2e/invoke");
      expect(evidence).not.toHaveBeenCalled();
    },
  );
  it.each(["retry-setup", "inner-only", "outer-only"])("requires encrypted finish plus a %s stream marker", async (mode) => {
    const { routes, read, evidence } = endpoint(mode);
    expect((await read()).at(-1)).toMatchObject({ type: "completed", finishReason: "stop" });
    expect(evidence).toHaveBeenCalledOnce();
    expect(routes.filter((path) => path === "/e2e/instances/demo")).toHaveLength(mode === "retry-setup" ? 2 : 1);
    expect(routes.filter((path) => path === "/e2e/invoke")).toHaveLength(1);
  });
  it.each(["lost-post", "missing-done", "cut-event"])("never resends %s or records success", async (mode) => {
    const { routes, read, events, evidence } = endpoint(mode);
    await expect(read()).rejects.toMatchObject({ code: mode === "lost-post" ? "network-or-cors" : "stream-truncated" });
    expect(events.some((event) => event.type === "completed")).toBe(false);
    expect(evidence).not.toHaveBeenCalled();
    expect(routes.filter((path) => path === "/e2e/invoke")).toHaveLength(1);
  });
  it("decrypts split and joined records, delivering the matching endpoint observation", async () => {
    const events = await endpoint("valid").read();
    expect(events[0]).toMatchObject({ type: "text-delta", text: "Hello" });
    const final = events.at(-1);
    if (final?.type !== "completed") throw new Error("Missing completion");
    expect(createLocalReceipt({ ...request, provider: "chutes", endpoint: final.endpoint }).endpointCheck)
      .toMatchObject({ protocol: "chutes-e2ee-v1", decryptedChunks: 2, gpuSignatures: 1 });
  });
  it.each(["stale", "debug", "unknown", "repeated", "partial"])("rejects %s without plaintext delivery", async (mode) => {
    const { routes, read } = endpoint(mode);
    await expect(read()).rejects.toMatchObject({ code: mode === "partial" ? "stream-truncated" : "encryption-failed" });
    expect(routes).not.toContain("/v1/chat/completions");
    expect(routes.includes("/e2e/invoke")).toBe(["partial", "repeated"].includes(mode));
  });
});
