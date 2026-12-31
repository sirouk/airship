import { readAciJson } from "../../../third_party/phala-aci/attestation-http";
import { verifyReceipt } from "../../../third_party/phala-aci/receipt";
import { receiptTranscriptFromDigests } from "../../../third_party/phala-aci/transcript";
import type { ReceiptEnvelope, WorkloadKeyset } from "../../../third_party/phala-aci/types";
import { isRecord } from "../../core/records";

/** Only the signed session's reported claims, not an independent GPU appraisal. */
export type PhalaAudit = Readonly<{
  gpuArch?: string;
  gpuMode?: string;
  gpuCount?: number;
  switchCount?: number;
  acceleratorStatus: "asserted" | "refuted" | "unknown";
  acceleratorSource?: "hardware_proven" | "verifier_derived" | "provider_asserted" | "operator_asserted";
  upstreamRequestDiffers?: boolean;
}>;

export type PhalaExchange = Readonly<{
  id: string;
  model: string;
  keyset: WorkloadKeyset;
  digest: string;
  request: string;
  response: string;
}>;

const hex = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const label = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9._/-]{1,128}$/u.test(value);
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function recognizedBinding(binding: unknown): boolean {
  if (!isRecord(binding)) return false;
  if (binding.type === "tls_spki_sha256" && typeof binding.origin === "string") {
    const origin = new URL(binding.origin);
    return origin.protocol === "https:" && origin.origin === binding.origin && hex(binding.spki_sha256);
  }
  // A proxy image alone does not bind a particular serving workload.
  return binding.type === "e2ee_public_key_sha256" && label(binding.provider)
    && label(binding.algorithm) && hex(binding.public_key_sha256);
}

function reportedClaims(session: unknown, upstreamRequestDiffers: boolean): PhalaAudit {
  if (!isRecord(session) || !label(session.upstream_name) || !label(session.verifier_id)
    || count(session.established_at) === undefined || count(session.expires_at) === undefined
    || !Array.isArray(session.channel_binding) || !session.channel_binding.length
    || !session.channel_binding.every(recognizedBinding) || !isRecord(session.claims)
    || !isRecord(session.claims.tee_attested) || session.claims.tee_attested.status !== "asserted") {
    throw new Error("Invalid Phala serving session.");
  }
  const { no_unattested_accelerators: coverage, extra } = session.claims;
  const fields = isRecord(extra) ? extra : {};
  // ACI Appendix B: missing or unknown sources never become a positive claim.
  const { status, source } = isRecord(coverage) ? coverage : {};
  const known = (status === "asserted" || status === "refuted")
    && (source === "hardware_proven" || source === "verifier_derived"
      || source === "provider_asserted" || source === "operator_asserted");
  return Object.freeze({
    acceleratorStatus: known ? status : "unknown",
    acceleratorSource: known ? source : undefined,
    gpuArch: typeof fields.gpu_arch === "string" && /^[A-Z][A-Z0-9_]{0,31}$/u.test(fields.gpu_arch) ? fields.gpu_arch : undefined,
    gpuMode: typeof fields.gpu_multi_gpu_mode === "string" && /^[a-z][a-z0-9_]{0,23}$/u.test(fields.gpu_multi_gpu_mode)
      ? fields.gpu_multi_gpu_mode : undefined,
    gpuCount: count(fields.num_gpus),
    switchCount: count(fields.num_nvswitches),
    ...(upstreamRequestDiffers ? { upstreamRequestDiffers } : {}),
  });
}

/** Only the receipt is authenticated with the account. Both GETs are inside the OHTTP seal. */
export async function auditPhala(
  sealedFetch: typeof globalThis.fetch, exchange: PhalaExchange, authorization: string, signal: AbortSignal,
): Promise<PhalaAudit> {
  const { id, keyset, digest, model } = exchange;
  // Both pinned releases generate "rcpt-" followed by twelve random bytes in hex.
  if (!/^rcpt-[0-9a-f]{24}$/u.test(id) || !/^Bearer [!-~]+$/u.test(authorization)) {
    throw new Error("Invalid Phala receipt request.");
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  async function read(path: string, headers?: HeadersInit) {
    deadline.throwIfAborted();
    const response = await sealedFetch("https://inference.phala.com/v1/aci/" + path, {
      method: "GET", headers, signal: deadline, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("Phala receipt or session unavailable.");
    }
    return readAciJson(response, deadline); // SDK enforces the streaming artifact size bound.
  }
  const receipt = await read("receipts/" + id, { authorization }) as ReceiptEnvelope;
  const { ok, payload } = await verifyReceipt(receipt, keyset, digest);
  if (!ok || !payload || payload.receipt_id !== id || payload.method !== "POST"
    || payload.endpoint !== "/v1/chat/completions" || payload.model !== model
    || !Array.isArray(payload.event_log) || payload.event_log[0]?.type !== "request.received") {
    throw new Error("Phala receipt does not match the reply.");
  }
  const events = payload.event_log;
  const upstream = events.filter((event) => event.type === "upstream.verified");
  const serving = upstream.at(-1);
  const sessionId = serving?.session_id;
  const forwarded = events.filter((event) => event.type === "request.forwarded");
  const forwardedHash = forwarded[0]?.body_hash;
  if (serving?.result !== "verified" || serving.required !== true
    || !upstream.slice(0, -1).every((event) => event.result === "failed" && event.session_id === undefined)
    || typeof sessionId !== "string" || !hex(sessionId)
    || forwarded.length !== 1 || typeof forwardedHash !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(forwardedHash)
    || ["request.received", "response.returned"].some((type) =>
      events.filter((event) => event.type === type).length !== 1)) {
    throw new Error("Unverified Phala serving event.");
  }
  const session = await read("sessions/" + sessionId);
  const { lines, verdict } = await receiptTranscriptFromDigests(
    receipt, keyset, digest, { request: exchange.request, response: exchange.response },
    { session, requiresVerified: true, serving: "aggregator" },
  );
  deadline.throwIfAborted();
  const required = ["receipt-1", "receipt-2", "receipt-3", "receipt-4", "upstream-1", "upstream-2"];
  if (!verdict.verified || !required.every((name) => lines.some((line) => line.id === name && line.status === "pass"))) {
    throw new Error("Phala serving receipt verification failed.");
  }
  return reportedClaims(session, forwardedHash !== exchange.request);
}
