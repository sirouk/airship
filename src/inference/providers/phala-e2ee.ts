import { sha256 } from "@noble/hashes/sha2.js";
import { toHex } from "../../../third_party/phala-aci/crypto";
import { createOhttpFetch } from "../../../third_party/phala-aci/ohttp";
import { hashBody } from "../../../third_party/phala-aci/receipt";
import { auditPhala, type PhalaAudit, type PhalaExchange } from "./phala-audit";
export type { PhalaAudit } from "./phala-audit";
// Unmodified measurements.json from https://github.com/Dstack-TEE/private-ai-gateway/releases
// Pin whole releases during the announced transition. Never learn pins from the gateway.
import december from "./phala-gateway-stable-2026-12-24.json";
import january from "./phala-gateway-stable-2027-01-01.json";

const gateway = "https://inference.phala.com";
const acceptedReleases = [december, january];

/** Gateway attestation only. The model is the requested ID, not a GPU measurement. */
export type PhalaEvidence = Readonly<{
  model: string;
  checkedAt: string;
  mrTd: string;
  composeHash: string;
  decryptedChunks: number;
}>;

export function createPhalaChannel(fetch: typeof globalThis.fetch) {
  // The SDK shares an in-flight confirmation, refreshes expired keys and drops
  // a refused key without replaying the request. Never share across connections.
  const client = createOhttpFetch({ gateway, acceptedReleases, fetch });
  const confirmations = new WeakMap<object, string>();
  const completed = new WeakMap<Response, {
    proof: Omit<PhalaEvidence, "decryptedChunks">;
    exchange?: PhalaExchange;
  }>();
  let latest: { evidence: PhalaEvidence; exchange?: PhalaExchange } | undefined;

  const sealedFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const catalog = request.method === "GET" && request.url === gateway + "/v1/models";
    let model: string | undefined;
    let requestHash: string | undefined;
    if (catalog) {
      if (request.headers.has("authorization") || request.headers.has("x-api-key")) {
        throw new TypeError("Phala catalog requests must be public.");
      }
    } else {
      if (request.method !== "POST" || request.url !== gateway + "/v1/chat/completions") {
        throw new TypeError("Unexpected Phala endpoint.");
      }
      const raw = typeof init?.body === "string" ? init.body : new Uint8Array(await request.clone().arrayBuffer());
      const body = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
      if (typeof body?.model !== "string" || !body.model.trim() || body.stream !== true) {
        throw new TypeError("Expected a streaming Phala model request.");
      }
      model = body.model;
      requestHash = await hashBody(raw);
    }

    const { transcript, keyset } = await client.confirm();
    const release = acceptedReleases.find((pin) => pin.app.compose_hash === transcript.composeHash);
    const expiresAt = keyset.not_after * 1000;
    if (!release || !transcript.verdict.verified || !(expiresAt > Date.now())) {
      throw new Error("Phala gateway attestation rejected.");
    }
    const checkedAt = confirmations.get(keyset) ?? new Date().toISOString();
    confirmations.set(keyset, checkedAt);
    request.signal.throwIfAborted();
    const response = await client.fetch(request);
    if (!model || !response.ok || !response.body
      || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") return response;
    // A concurrent refusal or expiry can rotate the SDK's key between confirm
    // and send. Never attach the old measurement to a reply on the new key.
    if (Date.now() >= expiresAt || (await client.confirm()).keyset !== keyset) {
      void response.body.cancel().catch(() => undefined);
      throw new Error("Phala gateway key changed.");
    }
    const proof = { model, checkedAt, mrTd: release.os.mrtd, composeHash: release.app.compose_hash };
    const id = response.headers.get("x-receipt-id");
    const digest = transcript.verification.workloadKeysetDigest;
    const exchange = id && digest && requestHash ? { id, model, keyset, digest, request: requestHash } : undefined;
    const hash = exchange ? sha256.create() : undefined;
    // A decrypted [DONE] event is not enough: the sealed stream must authenticate
    // its final chunk. A cancellation or read failure never reaches flush.
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash?.update(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        completed.set(reply, {
          proof, exchange: exchange && hash ? { ...exchange, response: "sha256:" + toHex(hash.digest()) } : undefined,
        });
      },
    }));
    const reply = new Response(stream, response);
    return reply;
  };

  return {
    fetch: sealedFetch,
    evidence(response: Response, model: string, decryptedChunks: number): PhalaEvidence {
      const result = completed.get(response);
      if (!result || result.proof.model !== model || !Number.isSafeInteger(decryptedChunks) || decryptedChunks < 1) {
        throw new Error("No matching authenticated Phala response.");
      }
      completed.delete(response);
      const evidence = Object.freeze({ ...result.proof, decryptedChunks });
      latest = { evidence, exchange: result.exchange };
      return evidence;
    },
    async audit(evidence: PhalaEvidence, authorization: string, signal: AbortSignal): Promise<PhalaAudit> {
      if (!latest?.exchange || latest.evidence !== evidence) throw new Error("No matching Phala receipt.");
      const report = await auditPhala(client.fetch, latest.exchange, authorization, signal);
      if (latest.evidence !== evidence) throw new Error("Phala reply changed.");
      return report;
    },
  };
}
