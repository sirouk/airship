import { readFile } from "node:fs/promises";
import { initSync } from "@phala/dcap-qvl-web";
import { expect, it } from "vitest";
import { verifyNvidiaGpuEvidence } from "../chutes/nvidia-gpu";
import { checkChutesHardware } from "./chutes-e2ee";

// Public GETs only. No credentials, lease, invocation, or freshness claim.
const chuteId = process.env.AIRSHIP_LIVE_CHUTES_REPORT?.trim() ?? "";
it.runIf(chuteId)("checks Chutes hardware and host policy, not invocation binding", async () => {
  if (!/^[\w-]{1,128}$/u.test(chuteId)) throw new Error("Expected a public chute ID.");
  initSync({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
  const signal = AbortSignal.timeout(60_000);
  async function get(path: string) {
    const response = await fetch("https://api.chutes.ai" + path, { signal, redirect: "error", credentials: "omit" });
    expect(response.status).toBe(200);
    return response.json();
  }
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const [batch, deployment, policy] = await Promise.all([
    get("/chutes/" + chuteId + "/evidence?include_amd=false&nonce=" + nonce), get("/chutes/" + chuteId), get("/servers/tdx/measurements"),
  ]);
  if (!Array.isArray(batch?.evidence) || batch.evidence.length === 0) throw new Error("No public TEE report.");
  const report = batch.evidence[0];
  const proof = await checkChutesHardware(chuteId, report, deployment, policy, signal, nonce);
  expect(proof.gpuSignatures).toBeGreaterThan(0);
  expect(proof.gpuSignatures).toBe(deployment.node_selector.gpu_count);
  const device = report.gpu_evidence[0];
  const duplicate = await verifyNvidiaGpuEvidence([device, { ...device, gpu_uuid: "other" }]);
  expect(duplicate).toMatchObject({ state: "failed", verifiedCount: 1 });
}, 70_000);
