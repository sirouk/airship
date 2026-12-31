import { afterEach, expect, it, vi } from "vitest";
import { jcsBytes, toHex } from "../../../third_party/phala-aci/crypto";
import { computeKeysetDigest } from "../../../third_party/phala-aci/digest";
import { hashBody } from "../../../third_party/phala-aci/receipt";
import { computeSessionId } from "../../../third_party/phala-aci/session";
import { createPhalaChannel } from "./phala-e2ee";
import december from "./phala-gateway-stable-2026-12-24.json";
import january from "./phala-gateway-stable-2027-01-01.json";

const factory = vi.hoisted(() => vi.fn());
vi.mock("../../../third_party/phala-aci/ohttp", () => ({ createOhttpFetch: factory }));

const origin = "https://inference.phala.com";
const chat = origin + "/v1/chat/completions";
const catalog = origin + "/v1/models";
const request = (model = "model") => ({
  method: "POST", headers: { authorization: "Bearer synthetic" },
  body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "local only" }] }),
});
const confirmation = (composeHash = december.app.compose_hash, verified = true) => ({
  keyset: { not_after: Math.floor(Date.now() / 1000) + 300 },
  transcript: { composeHash, verdict: { verified }, verification: { workloadKeysetDigest: "sha256:" + "a".repeat(64) } },
});
const reply = (body: BodyInit = "data: [DONE]\n\n") =>
  new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });

function setup() {
  const confirm = vi.fn().mockResolvedValue(confirmation());
  const send = vi.fn().mockImplementation(async () => reply());
  const outer = vi.fn();
  factory.mockReturnValue({ confirm, fetch: send });
  return { channel: createPhalaChannel(outer), confirm, send, outer };
}

afterEach(() => {
  factory.mockReset();
  vi.useRealTimers();
});

it("pins full releases and attributes concurrent streams to the confirmed keyset at send time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { channel, confirm, outer } = setup();
  expect(factory).toHaveBeenCalledWith({ gateway: origin, acceptedReleases: [december, january], fetch: outer });
  const checkedAt = new Date().toISOString();
  const first = await channel.fetch(chat, request("first"));
  vi.setSystemTime(Date.now() + 1000);
  const second = await channel.fetch(chat, request("second"));
  confirm.mockResolvedValue(confirmation(january.app.compose_hash));
  const next = await channel.fetch(chat, request("next"));
  expect(() => channel.evidence(first, "first", 1)).toThrow();
  await Promise.all([next.text(), first.text(), second.text()]);
  expect(channel.evidence(first, "first", 2)).toEqual({
    model: "first", checkedAt, decryptedChunks: 2, mrTd: december.os.mrtd, composeHash: december.app.compose_hash,
  });
  expect(channel.evidence(second, "second", 1).checkedAt).toBe(checkedAt);
  expect(channel.evidence(next, "next", 1)).toMatchObject({
    checkedAt: new Date().toISOString(), composeHash: january.app.compose_hash, mrTd: january.os.mrtd,
  });
  expect(() => channel.evidence(first, "second", 1)).toThrow();
  expect(() => channel.evidence(first, "first", 0)).toThrow();
  expect(() => channel.evidence(reply(), "first", 1)).toThrow();
  expect(factory).toHaveBeenCalledTimes(1);
  expect(outer).not.toHaveBeenCalled();
});

it("refuses expired, unapproved or failed confirmations before releasing credentials and prompts", async () => {
  const { channel, confirm, send, outer } = setup();
  const expired = confirmation();
  expired.keyset.not_after = 0;
  for (const result of [expired, confirmation("0".repeat(64)), confirmation(december.app.compose_hash, false)]) {
    confirm.mockResolvedValue(result);
    await expect(channel.fetch(chat, request())).rejects.toThrow("attestation rejected");
  }
  expect(send).not.toHaveBeenCalled();
  expect(outer).not.toHaveBeenCalled();
});

it("does not release an aborted turn or retry when a key changes during send", async () => {
  const { channel, confirm, send } = setup();
  const controller = new AbortController();
  confirm.mockImplementationOnce(async () => { controller.abort(); return confirmation(); });
  await expect(channel.fetch(chat, { ...request(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(send).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(confirmation()).mockResolvedValue(confirmation(january.app.compose_hash));
  await expect(channel.fetch(chat, request())).rejects.toThrow("key changed");
  expect(send).toHaveBeenCalledTimes(1);
});

it("withholds evidence if the final encrypted chunk fails after the SSE end marker", async () => {
  const { channel, send } = setup();
  send.mockResolvedValueOnce(reply(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); },
    pull(controller) { controller.error(new Error("Incomplete final chunk")); },
  })));
  const response = await channel.fetch(chat, request());
  await expect(response.text()).rejects.toThrow("Incomplete final chunk");
  expect(() => channel.evidence(response, "model", 1)).toThrow();
});

it("blocks other destinations and authenticated catalog reads before connecting", async () => {
  const { channel, confirm } = setup();
  for (const url of ["https://example.invalid/v1/chat/completions", chat + "?extra=1", catalog]) {
    await expect(channel.fetch(url, request())).rejects.toThrow("endpoint");
  }
  await expect(channel.fetch(catalog, { headers: request().headers })).rejects.toThrow("public");
  expect(confirm).not.toHaveBeenCalled();
});

it("never sends an unsealed prompt or bearer token when the actual SDK receives an invalid key", async () => {
  const sdk = await vi.importActual<typeof import("../../../third_party/phala-aci/ohttp")>(
    "../../../third_party/phala-aci/ohttp",
  );
  factory.mockImplementation(sdk.createOhttpFetch);
  const requests: Request[] = [];
  const channel = createPhalaChannel(async (input, init) => {
    requests.push(new Request(input, init));
    return new Response("not a valid key");
  });
  await expect(channel.fetch(chat, request())).rejects.toThrow();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: origin + "/.well-known/ohttp-gateway", method: "GET", credentials: "omit", body: null,
  });
  expect(requests[0].headers.has("authorization")).toBe(false);
});

// The OHTTP boundary above is stubbed. Use the real ACI Ed25519, canonical
// JSON, stream hash and content-addressed session checks inside that boundary.
async function signedTurn(mode = "valid") {
  const { channel, confirm, send, outer } = setup();
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const key = toHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const confirmed = confirmation();
  const keyset = {
    ...confirmed.keyset, receipt_signing_keys: [{ key_id: "local", algo: "ed25519", public_key: key }],
    e2ee_public_keys: [],
  };
  const digest = await computeKeysetDigest(keyset);
  confirmed.transcript.verification.workloadKeysetDigest = digest;
  confirm.mockResolvedValue({ ...confirmed, keyset });
  const now = Math.floor(Date.now() / 1000);
  const session = {
    api_version: "aci/1", established_at: now - 30, expires_at: mode === "expired" ? now : now + 60,
    upstream_name: "test", verifier_id: "test/v1",
    channel_binding: [{
      type: mode === "unsupported" ? "other" : "tls_spki_sha256",
      origin: "https://example.invalid", spki_sha256: key,
    }],
    evidence: { digest: await hashBody("abc"), data: mode === "evidence" ? "data:;base64,YQ==" : "data:;base64,YWJj" },
    claims: {
      tee_attested: { status: "asserted", source: "hardware_proven" },
      no_unattested_accelerators: mode === "unknown" ? { status: "unknown" }
        : { status: mode === "refuted" ? "refuted" : "asserted", source: "verifier_derived" },
      extra: { gpu_arch: "BLACKWELL", gpu_multi_gpu_mode: "spt", num_gpus: 8, num_nvswitches: 0 },
    },
  };
  const id = mode === "path" ? "../test" : "rcpt-0123456789abcdef01234567";
  const sessionId = await computeSessionId(session);
  const upstream = {
    type: "upstream.verified", result: "verified", required: mode !== "optional",
    session_id: mode === "session-path" ? "../test" : sessionId,
  };
  const body = request().body;
  const bytes = new TextEncoder().encode("data: héllo\r\n\r\ndata: [DONE]\n\n");
  const unsigned = {
    api_version: "aci/1", key_id: "local", receipt_id: mode === "id" ? "other" : id,
    method: mode === "method" ? "GET" : "POST", endpoint: mode === "endpoint" ? "/v1/other" : "/v1/chat/completions",
    model: mode === "model" ? "other" : "model", served_at: now,
    workload_keyset_digest: mode === "digest" ? await hashBody("wrong") : digest,
    event_log: [
      { type: "request.received", body_hash: await hashBody(mode === "request" ? body + " " : body) },
      { type: "request.forwarded", body_hash: await hashBody(mode === "rewrite" ? body + " " : body) },
      ...(mode === "prior" ? [{ type: "upstream.verified", result: "failed", required: true }] : []),
      upstream, ...(mode === "duplicate" ? [upstream] : []),
      ...(mode === "later" ? [{ type: "upstream.verified", result: "failed", required: true }] : []),
      { type: "response.returned", body_hash: await hashBody(mode === "response" ? bytes.slice(0, -1) : bytes) },
    ],
  };
  const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new Uint8Array(jcsBytes(unsigned)));
  const receipt = { ...unsigned, signature: mode === "signature" ? "00".repeat(64) : toHex(new Uint8Array(signature)) };
  if (mode === "session") session.claims.extra.num_gpus = 16;
  const response = reply(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 8));
      controller.enqueue(bytes.slice(8));
      controller.close();
    },
  }));
  response.headers.set("x-receipt-id", id);
  send.mockResolvedValueOnce(response).mockResolvedValueOnce(Response.json(receipt)).mockResolvedValueOnce(Response.json(session));
  const opened = await channel.fetch(chat, request());
  await opened.text();
  const evidence = channel.evidence(opened, "model", 1);
  const audit = () => channel.audit(evidence, request().headers.authorization, new AbortController().signal);
  return { audit, channel, evidence, send, outer, sessionId };
}

it("audits exact wire bytes on demand; only the sealed receipt GET receives authorization", async () => {
  const { audit, channel, evidence, send, outer, sessionId } = await signedTurn();
  expect(send).toHaveBeenCalledOnce();
  expect(Object.keys(evidence).sort()).toEqual(["checkedAt", "composeHash", "decryptedChunks", "model", "mrTd"]);
  await expect(channel.audit({ ...evidence }, "Bearer synthetic", new AbortController().signal)).rejects.toThrow();
  await expect(audit()).resolves.toEqual({
    gpuArch: "BLACKWELL", gpuCount: 8, switchCount: 0, gpuMode: "spt",
    acceleratorStatus: "asserted", acceleratorSource: "verifier_derived",
  });
  expect(send).toHaveBeenCalledTimes(3);
  for (const [index, path] of ["receipts/rcpt-0123456789abcdef01234567", "sessions/" + sessionId].entries()) {
    const [url, init] = send.mock.calls[index + 1];
    expect(url).toBe(origin + "/v1/aci/" + path);
    expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    expect(new Headers(init.headers).get("authorization")).toBe(index === 0 ? "Bearer synthetic" : null);
  }
  expect(outer).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(reply());
  const next = await channel.fetch(chat, request());
  await next.text();
  channel.evidence(next, "model", 1);
  await expect(audit()).rejects.toThrow("No matching");
});

it.each(["unknown", "refuted"])("keeps a valid receipt separate from %s accelerator coverage", async (status) => {
  const { audit } = await signedTurn(status);
  expect((await audit()).acceleratorStatus).toBe(status);
});

it("accepts a verified final attempt after a failed one and flags signed gateway rewrites separately", async () => {
  expect((await (await signedTurn("prior")).audit()).acceleratorStatus).toBe("asserted");
  expect((await (await signedTurn("rewrite")).audit()).upstreamRequestDiffers).toBe(true);
});

it.each(["path", "session-path", "signature", "digest", "id", "method", "endpoint", "model", "duplicate",
  "optional", "request", "response", "session", "evidence", "expired", "unsupported", "later"])(
  "withholds the audit for a mismatched or unsafe %s", async (mode) => {
    const { audit, send } = await signedTurn(mode);
    await expect(audit()).rejects.toThrow();
    if (mode === "path") expect(send).toHaveBeenCalledOnce();
    if (mode === "session-path" || mode === "signature") expect(send).toHaveBeenCalledTimes(2);
  },
);
