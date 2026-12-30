import { stableStringify } from "../../core/hash";
import type { JsonValue } from "../../core/contracts";
import { isRecord } from "../../core/records";
import { certificateSpki } from "./nvidia-gpu";

function decode(value: unknown) {
  if (typeof value !== "string" || !value.length) throw new Error("Missing signed evidence.");
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

async function digest(value: string | Uint8Array<ArrayBuffer>) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function equal(bytes: Uint8Array, expected: Uint8Array) {
  return bytes.length === expected.length && bytes.every((b, i) => b === expected[i]);
}

/** Only the measured host row selects a layout. A failed binding never falls back. */
export async function verifySignedWorkload(
  report: Record<string, unknown>, data: Uint8Array, nonce: string, chuteId: string, policy: Record<string, unknown>,
) {
  const version = typeof policy.version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(policy.version);
  if (!version) throw new Error("Missing measured guest version.");
  const bound = Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 6);
  const { workload, gpu_evidence_raw: gpus, nvswitch_evidence_raw: switches } = report;
  const spki = certificateSpki(decode(report.certificate));
  if (!equal(await digest(spki), data.subarray(32))) throw new Error("Mismatched responder key.");
  const key = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const bytes = decode(report.attested_body);
  if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(report.signature), bytes)) {
    throw new Error("Invalid responder signature.");
  }
  const signed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!isRecord(signed) || signed.nonce !== nonce || !isRecord(signed.evidence)) throw new Error("Stale TDX response.");
  const inner = signed.evidence;
  const gpuText = inner.gpu_evidence ?? inner.nvtrust_evidence;
  if (("quote" in inner) === ("tdx_quote" in inner) || (inner.quote ?? inner.tdx_quote) !== report.quote
    || ("gpu_evidence" in inner) === ("nvtrust_evidence" in inner) || typeof gpuText !== "string"
    || (gpus != null && gpuText !== gpus) || (inner.nvswitch_evidence ?? null) !== (switches ?? null)
    || stableStringify(JSON.parse(gpuText)) !== stableStringify(report.gpu_evidence as JsonValue)
    || stableStringify((inner.workload ?? null) as JsonValue) !== stableStringify((workload ?? null) as JsonValue)) {
    throw new Error("Mismatched signed TDX evidence.");
  }
  if (!bound) {
    if (workload != null) throw new Error("Unexpected workload for legacy guest.");
    return async (invocationKey: string) => {
      if (!equal(await digest(nonce + invocationKey), data.subarray(0, 32))) throw new Error("Invalid legacy binding.");
    };
  }
  if (!isRecord(workload) || workload.chute_id !== chuteId
    || typeof workload.config_id !== "string" || !/^[\w-]{1,128}$/u.test(workload.config_id)
    || typeof workload.image_digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(workload.image_digest)
    || typeof gpus !== "string" || typeof switches !== "string") throw new Error("Missing TDX workload.");
  const parsed: unknown = JSON.parse(switches);
  if (!Array.isArray(parsed) || parsed.length !== policy.nvswitch_count) throw new Error("Invalid switch evidence.");

  const image = Uint8Array.from(workload.image_digest.slice(7).match(/../gu)!, (pair) => Number.parseInt(pair, 16));
  const fields = await Promise.all([chuteId, workload.config_id, gpus, switches].map(digest));
  const configId = workload.config_id;
  return async (invocationKey: string, listedConfig: string) => {
    if (configId !== listedConfig) throw new Error("Wrong deployment configuration.");
    const input = new Uint8Array(192);
    input.set(await digest(nonce + invocationKey));
    input.set(image, 32);
    fields.forEach((value, i) => input.set(value, 64 + 32 * i));
    if (!equal(await digest(input), data.subarray(0, 32))) throw new Error("Invalid TDX endpoint binding.");
  };
}
