import init, { build_e2ee_request, type E2eeStreamContext } from "../chutes/wasm/chutes_e2ee_wasm.js";
import { isRecord } from "../../core/records";
import { abortableDelay, parseRetryAfterMs } from "../../core/inference-retry";
import { abortable } from "../abortable";
import { verifyDcap } from "./intel-tdx";
import { verifyNvidiaGpuEvidence } from "../chutes/nvidia-gpu";
import { verifySignedWorkload } from "../chutes/workload";

export type ChutesEvidence = Readonly<{
  model: string;
  instanceId: string;
  mrTd: string;
  quoteDigest: string;
  gpuSignatures: number;
  verification: "fresh" | "shared" | "cached";
  checkedAt: string;
  decryptedChunks: number;
}>;

type Message = Readonly<{ event?: string; data: string }>;
type Parser = { push(text: string, final?: boolean): Message[] };
let ready: Promise<unknown> | undefined;

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ReadEvidence = (url: string, authorized: boolean, signal: AbortSignal) => Promise<unknown>;

// Never forward provider text, certificates or configuration in a failure.
export class ChutesCheckError extends Error {
  constructor(readonly stage: "lease" | "report" | "missing report" | "runtime" | "Intel TDX" | "NVIDIA" | "workload" | "key binding") {
    super((stage === "missing report" ? "Chutes returned no report for a leased instance."
      : "Chutes " + stage + " check failed.") + " No prompt was sent on this attempt.");
  }
}

function endpointOf({ instance, key, config, version }: Lease): Endpoint {
  return { instance, key, config, version };
}

// Chutes' public verification contract: report_data[0..32] binds the
// lowercase hex nonce and the exact base64 key from the invocation lease.
async function checkChutesEndpoint(
  endpoint: Endpoint, endpoints: Endpoint[], read: ReadEvidence, signal: AbortSignal, chuteId: string,
) {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const route = "https://api.chutes.ai/chutes/" + encodeURIComponent(chuteId);
  const query = "/evidence?include_amd=false&nonce=" + nonce;
  const [direct, deployment, measurements] = await Promise.all([
    read("https://api.chutes.ai/instances/" + encodeURIComponent(endpoint.instance) + query, true, signal)
      .then((report) => ({ report }), (error: unknown) => {
        if (!isRecord(error) || error.code !== "http"
          || (error.status !== 401 && error.status !== 403 && error.status !== 409)) throw error;
        return { refusal: error };
      }),
    read(route, false, signal).catch((error: unknown) => {
      if (!isRecord(error) || error.code !== "http"
        || (error.status !== 401 && error.status !== 403 && error.status !== 404)) throw error;
      signal.throwIfAborted();
      return read(route, true, signal);
    }),
    read("https://api.chutes.ai/servers/tdx/measurements", false, signal),
  ]);
  signal.throwIfAborted();
  let report: unknown;
  if ("refusal" in direct) {
    // A scoped credential may authorize invocation but not individual
    // evidence. Only the provider's public deployment can use the public API.
    const unavailable = direct.refusal.status === 409;
    if (!isRecord(deployment) || deployment.tee !== true || deployment.chute_id !== chuteId) {
      throw new ChutesCheckError("report");
    }
    if (unavailable && (deployment.public !== true || endpoints.length < 2)) throw new ChutesCheckError("missing report");
    if (deployment.public !== true) throw direct.refusal;
    const batch = await read(route + query, false, signal);
    signal.throwIfAborted();
    if (!isRecord(batch) || !Array.isArray(batch.evidence) || batch.evidence.length > 64) {
      throw new ChutesCheckError("report");
    }
    // Public batches sometimes omit an instance without naming it as failed.
    // Select once, before verification. A present but invalid proof is final.
    const reports = new Map<string, unknown>();
    const failed = new Set<string>();
    for (const list of [batch.failed_instance_ids, batch.excluded_instance_ids]) {
      if (list == null) continue;
      if (!Array.isArray(list)) throw new ChutesCheckError("report");
      for (const id of list) {
        if (typeof id !== "string" || failed.has(id)) throw new ChutesCheckError("report");
        failed.add(id);
      }
    }
    // A 409 only permits substitution if the batch omits that instance.
    if (unavailable) failed.add(endpoint.instance);
    for (const entry of batch.evidence) {
      if (!isRecord(entry) || typeof entry.instance_id !== "string" || reports.has(entry.instance_id)
        || failed.has(entry.instance_id)) throw new ChutesCheckError("report");
      reports.set(entry.instance_id, entry);
    }
    if (!reports.has(endpoint.instance)) {
      const replacement = endpoints.find((candidate) => reports.has(candidate.instance));
      if (!replacement) throw new ChutesCheckError("missing report");
      endpoint = replacement;
    }
    report = reports.get(endpoint.instance);
  } else report = direct.report;
  if (!isRecord(report) || (report.instance_id != null && report.instance_id !== endpoint.instance)) {
    throw new ChutesCheckError("report");
  }
  const { checkInvocation, ...proof } = await checkChutesHardware(chuteId, report, deployment, measurements, signal, nonce)
    .catch((error: unknown) => {
      signal.throwIfAborted();
      throw error instanceof ChutesCheckError ? error : new ChutesCheckError("report");
    });
  try { await checkInvocation(endpoint.key, endpoint.config); }
  catch { throw new ChutesCheckError("key binding"); }
  signal.throwIfAborted();
  return { ...proof, endpoint };
}

/** Public hardware checks alone cannot establish an invocation key or freshness. */
export async function checkChutesHardware(
  chuteId: string, report: unknown, deployment: unknown, measurements: unknown, signal: AbortSignal, nonce: string,
) {
  signal.throwIfAborted();
  if (!isRecord(report) || typeof report.quote !== "string" || report.quote.length > 90_000
    || (report.tee_type != null && report.tee_type !== "tdx")
    || !isRecord(deployment) || deployment.chute_id !== chuteId || deployment.tee !== true
    || !isRecord(deployment.node_selector) || !Array.isArray(measurements)
    || (report.chute_id != null && report.chute_id !== chuteId)
    || (report.workload != null && (!isRecord(report.workload) || report.workload.chute_id !== chuteId))) {
    throw new ChutesCheckError("report");
  }
  const quote = Uint8Array.from(atob(report.quote), (c) => c.charCodeAt(0));
  const view = new DataView(quote.buffer);
  const version = view.getUint16(0, true);
  const offset = version === 4 ? 48 : 54;
  const size = version === 5 && view.getUint16(48, true) === 3 ? 648 : 584;
  if (quote.length < offset + size + 4 || view.getUint32(4, true) !== 0x81
    || (version !== 4 && version !== 5)
    || (version === 5 && (![2, 3].includes(view.getUint16(48, true)) || view.getUint32(50, true) !== size))
    || (quote[offset + 120]! & 1) !== 0) {
    throw new ChutesCheckError("Intel TDX");
  }
  const mrTd = hex(quote.slice(offset + 136, offset + 184));
  const registers = [0, 1, 2, 3].map((i) => hex(quote.slice(offset + 328 + 48 * i, offset + 376 + 48 * i)));
  const gpu = report.gpu_evidence;
  // The selector counts assigned devices. The policy row measures the entire
  // host, which can also contain GPUs not assigned to this deployment.
  if (!Array.isArray(gpu) || !gpu.length || gpu.length > 32 || !gpu.every(isRecord)
    || deployment.node_selector.gpu_count !== gpu.length) throw new ChutesCheckError("NVIDIA");
  const matches: unknown[] = measurements.filter((row: unknown) =>
    isRecord(row) && typeof row.mrtd === "string" && row.mrtd.toLowerCase() === mrTd
    && registers.every((value, index) => {
      const expected = row["rtmr" + index];
      return typeof expected === "string" && expected.toLowerCase() === value;
    }));
  const policy = matches[0];
  if (!isRecord(policy) || typeof policy.gpu_count !== "number" || !Number.isSafeInteger(policy.gpu_count)
    || policy.gpu_count < gpu.length || matches.some((row) => !isRecord(row) || row.version !== policy.version
      || row.nvswitch_count !== policy.nvswitch_count || row.gpu_count !== policy.gpu_count)) {
    throw new ChutesCheckError("runtime");
  }
  const [, signatures, digest, checkInvocation] = await Promise.all([
    verifyDcap(quote).catch(() => { throw new ChutesCheckError("Intel TDX"); }),
    verifyNvidiaGpuEvidence(gpu), crypto.subtle.digest("SHA-256", quote),
    verifySignedWorkload(report, quote.slice(offset + 520, offset + 584), nonce, chuteId, policy)
      .catch(() => { throw new ChutesCheckError("workload"); }),
  ]);
  signal.throwIfAborted();
  if (signatures.state !== "matched" || signatures.verifiedCount !== gpu.length) {
    throw new ChutesCheckError("NVIDIA");
  }
  return { mrTd, quoteDigest: hex(new Uint8Array(digest)), gpuSignatures: signatures.verifiedCount, checkInvocation };
}

type Endpoint = { instance: string; key: string; config: string; version: string; retired?: boolean };
type Lease = Endpoint & { nonce: string; expiresAt: number };
type Proof = Awaited<ReturnType<typeof checkChutesEndpoint>> & {
  checkedAt: string; started: number; tick: number;
};
type Check = {
  id: string;
  order: number;
  endpoint: Endpoint;
  proof?: Proof;
  pending?: { controller: AbortController; signal: AbortSignal; result: Promise<Proof>; required: boolean };
  refreshAttempted?: boolean;
};
type Discovery = { order: number; directory: unknown };
export class SupersededCheck extends Error {}
const WINDOW_MS = 120_000;
const REFRESH_MS = 30_000;
const MAX_CHECKS = 16;

function fresh(proof: Proof, windowMs = WINDOW_MS) {
  const wall = Date.now() - proof.started;
  const elapsed = performance.now() - proof.tick;
  return !proof.endpoint.retired && wall >= 0 && wall < windowMs && elapsed >= 0 && elapsed < windowMs;
}

function matches(a: Endpoint, b: Endpoint) {
  return a.instance === b.instance && a.key === b.key && a.config === b.config && a.version === b.version;
}

function readLeases(directory: unknown, id: string) {
  if (!isRecord(directory) || !Array.isArray(directory.instances)
    || (directory.chute_id != null && directory.chute_id !== id)
    || typeof directory.nonce_expires_at !== "number" || !Number.isSafeInteger(directory.nonce_expires_at)
    || directory.nonce_expires_at * 1000 <= Date.now()) throw new ChutesCheckError("lease");
  const leases: Lease[] = [];
  const seen = new Set<string>();
  for (const item of directory.instances) {
    if (!isRecord(item)) continue;
    const { instance_id: instance, e2e_pubkey: key, config_id: config, version } = item;
    if (typeof instance !== "string") continue;
    if (seen.has(instance)) throw new ChutesCheckError("lease");
    seen.add(instance);
    if (!Array.isArray(item.nonces)) continue;
    const nonce = item.nonces[0];
    if (/^[\w-]{1,128}$/u.test(instance)
      && typeof config === "string" && /^[\w-]{1,128}$/u.test(config)
      && typeof version === "string" && /^[\w-]{1,128}$/u.test(version)
      && typeof key === "string" && key.length > 0 && key.length <= 2048
      && typeof nonce === "string" && /^[!-~]{1,512}$/u.test(nonce)) {
      leases.push({ instance, key, nonce, config, version, expiresAt: directory.nonce_expires_at * 1000 });
    }
  }
  if (!leases.length) throw new ChutesCheckError("lease");
  return leases;
}

/** Owned by one promoted transport. Only verified public endpoint facts are
 * reusable; each caller must present a newly discovered, matching lease. */
export class ChutesChecks {
  private checks: Check[] = [];
  private retryAt = 0;
  private readonly closed = new AbortController();

  get signal() { return this.closed.signal; }

  dispose() {
    this.closed.abort();
    this.checks = [];
  }

  // Advisory only: every actual turn still obtains a new directory and nonce.
  shouldPrepare(id: string) {
    return !this.signal.aborted && Date.now() >= this.retryAt && !this.checks.some((check) =>
      check.id === id && ((check.pending && !check.pending.signal.aborted)
        || (check.proof && fresh(check.proof, check.refreshAttempted ? WINDOW_MS : WINDOW_MS - REFRESH_MS))));
  }

  // An absent host can return, but a changed tuple for the same instance
  // retires its old proof and any challenge still running against that tuple.
  private lookup(id: string, leases: Lease[], order: number) {
    // A slow directory must never retire a newer observation. Reject the
    // entire snapshot before changing anything; setup can rediscover.
    if (this.checks.some(check => check.id === id && check.order > order && leases.some(lease =>
      lease.instance === check.endpoint.instance && !matches(lease, check.endpoint)))) throw new SupersededCheck();
    let previous: Check | undefined;
    let expired: Lease | undefined;
    let changed = false;
    this.checks = this.checks.filter((check) => {
      const lease = check.id === id ? leases.find((item) => item.instance === check.endpoint.instance) : undefined;
      if (check.id === id) changed = true;
      if (lease && !matches(check.endpoint, lease)) {
        check.endpoint.retired = true;
        check.pending?.controller.abort(new SupersededCheck());
        return false;
      }
      if (lease) check.order = Math.max(order, check.order);
      if (check.proof && !fresh(check.proof)) {
        expired ??= lease;
        check.proof = undefined;
      }
      if (!check.proof && (!check.pending || check.pending.signal.aborted)) return false;
      if (lease && (!previous || (check.proof && !previous.proof))) previous = check;
      return true;
    });
    return { previous, expired, changed };
  }

  async select(id: string, { order, directory }: Discovery, read: ReadEvidence, signal: AbortSignal, status?: (s: string) => void, preparing = false) {
    signal = AbortSignal.any([signal, this.signal]);
    signal.throwIfAborted();
    let leases = readLeases(directory, id);
    let retried = false;
    for (;;) {
      signal.throwIfAborted();
      const { previous, expired, changed } = this.lookup(id, leases, order);
      if (previous?.proof) {
        const { proof } = previous;
        const lease = leases.find((candidate) => matches(proof.endpoint, candidate))!;
        if (!fresh(proof, WINDOW_MS - REFRESH_MS)) this.refresh(proof, read, signal);
        return { lease, proof, reuse: "cached" as const };
      }
      if (previous?.pending) {
        const { pending } = previous;
        if (!preparing) pending.required = true;
        status?.("Waiting for endpoint verification");
        try {
          const proof = await abortable(signal, () => pending.result);
          const ownLease = leases.find((lease) => matches(proof.endpoint, lease));
          if (ownLease && fresh(proof)) return { lease: ownLease, proof, reuse: "shared" as const };
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof EvidenceLimit) {
            if (retried) throw error;
            retried = true;
          } else if (!pending.signal.aborted) throw error;
        }
        continue;
      }
      const delay = this.retryAt - Date.now();
      if (delay > 0) {
        for (let remaining = delay; remaining > 0; remaining = this.retryAt - Date.now()) {
          if (remaining > 65_000) throw new EvidenceLimit();
          status?.("Retrying verification in " + Math.ceil(remaining / 1000) + "s");
          await abortableDelay(Math.min(remaining, 1000), signal);
        }
        if (leases[0]!.expiresAt <= Date.now() + 5_000) leases = await discoverAgain(id, read, signal);
        continue;
      }
      // Expiry invalidates trust, not the endpoint preference.
      const lease = expired ?? leases[0]!;
      if (this.checks.length === MAX_CHECKS) {
        const slots = this.checks.map(entry => entry.pending);
        let oldest = slots.lastIndexOf(undefined);
        if (oldest < 0) {
          if (preparing) throw new SupersededCheck();
          // Evict only speculative work. A real sender joining a warm-up
          // or expired refresh promotes it before waiting for the report.
          oldest = slots.map(slot => slot!.required).lastIndexOf(false);
          if (oldest < 0) {
            status?.("Waiting for endpoint verification");
            await abortable(signal, () => Promise.race(slots.map(slot => slot!.result)).catch(() => {}));
            continue;
          }
          slots[oldest]!.controller.abort(new SupersededCheck());
        }
        this.checks.splice(oldest, 1);
      }
      status?.((expired ? "Verification expired · " : changed ? "Endpoint changed · " : "") + "Checking Intel TDX and NVIDIA signatures");
      const check: Check = { id, order, endpoint: endpointOf(lease) };
      this.checks.unshift(check);
      try {
        const proof = await this.challenge(check, leases.map(endpointOf), read, signal, !preparing);
        signal.throwIfAborted();
        const selected = leases.find((candidate) => matches(proof.endpoint, candidate));
        if (!selected) throw new ChutesCheckError("lease");
        return { lease: selected, proof, reuse: "fresh" as const };
      } catch (error) {
        if (!(error instanceof EvidenceLimit) || retried) throw error;
        retried = true;
      }
    }
  }

  // Concurrent streams can cross the refresh threshold together. Only refresh
  // the exact cached proof once, never a replacement or an expired proof.
  refresh(proof: Proof, read: ReadEvidence, signal: AbortSignal) {
    const check = this.checks.find(entry => entry.proof === proof);
    if (!check || check.pending || check.refreshAttempted || signal.aborted
      || Date.now() < this.retryAt || !fresh(proof)) return;
    check.refreshAttempted = true;
    void this.challenge(check, [check.endpoint], read, signal, false).catch(() => {});
  }

  private challenge(check: Check, endpoints: Endpoint[], read: ReadEvidence, owner: AbortSignal, required: boolean) {
    const controller = new AbortController();
    const signal = AbortSignal.any([owner, controller.signal]);
    const timer = check.proof ? setTimeout(() => controller.abort(new ChutesCheckError("missing report")), 45_000) : undefined;
    const result = abortable(signal, () => this.verify(check.id, check.endpoint, endpoints, read, signal))
      .then((proof) => {
        signal.throwIfAborted();
        if (!fresh(proof)) throw new ChutesCheckError("lease");
        // Public fallback can converge with a direct check for the same
        // endpoint. Keep each receipt but only one cache and refresh owner.
        for (const other of this.checks) {
          if (other === check || other.id !== check.id || other.endpoint.instance !== proof.endpoint.instance) continue;
          if (!matches(other.endpoint, proof.endpoint)) throw new SupersededCheck();
          if (other.proof && fresh(other.proof)) {
            other.order = Math.max(other.order, check.order);
            // A rotation must also retire this sender during nonce renewal.
            proof.endpoint = other.endpoint;
            return proof;
          }
        }
        check.endpoint = proof.endpoint;
        check.proof = proof;
        check.refreshAttempted = false;
        return proof;
      }, (error: unknown) => {
        // An unavailable report does not contradict a still-fresh proof. An
        // invalid report must prevent subsequent reuse of this tuple.
        if (check.proof && error instanceof ChutesCheckError && error.stage !== "missing report") {
          // A sender may still be acquiring a replacement nonce for this proof.
          check.endpoint.retired = true;
          check.proof = undefined;
        }
        throw error;
      }).finally(() => {
        clearTimeout(timer);
        controller.abort();
        check.pending = undefined;
        if (!check.proof) this.checks = this.checks.filter((entry) => entry !== check);
      });
    check.pending = { controller, signal: owner, result, required };
    return result;
  }

  private async verify(id: string, endpoint: Endpoint, endpoints: Endpoint[], read: ReadEvidence, signal: AbortSignal) {
    const started = Date.now();
    const tick = performance.now();
    try {
      const proof = await checkChutesEndpoint(endpoint, endpoints, read, signal, id);
      return { ...proof, started, tick, checkedAt: new Date().toISOString() };
    } catch (error) {
      signal.throwIfAborted();
      if (!isRecord(error) || error.code !== "http" || error.status !== 429) throw error;
      // Browser CORS can hide Retry-After. Allow a full minute in that case.
      const now = Date.now();
      const wait = parseRetryAfterMs(typeof error.retryAfter === "string" ? error.retryAfter : undefined, now);
      this.retryAt = Math.max(this.retryAt, now + Math.max(wait ?? 60_000, 1_000) + 250);
      throw new EvidenceLimit();
    }
  }
}

async function discoverAgain(id: string, read: ReadEvidence, signal: AbortSignal) {
  return readLeases(await read("https://api.chutes.ai/e2e/instances/" + encodeURIComponent(id), true, signal), id);
}

export class EvidenceLimit extends Error {}

/** One lease, one encryption context. Never persist or reuse a nonce. */
export async function sealChutesRequest(
  directory: Discovery,
  model: string,
  id: string,
  payload: string,
  signal: AbortSignal,
  read: ReadEvidence,
  checks: ChutesChecks,
  status?: (s: string) => void,
) {
  signal = AbortSignal.any([signal, checks.signal]);
  signal.throwIfAborted();
  ready ??= init().catch((error) => { ready = undefined; throw error; });
  const [selected] = await Promise.all([checks.select(id, directory, read, signal, status), ready]);
  let { lease } = selected;
  const { checkedAt, mrTd, quoteDigest, gpuSignatures } = selected.proof;
  signal.throwIfAborted();
  // Collateral verification can consume a 60s lease. Refresh once before
  // sealing, and only for the same attested instance and exact public key.
  const tooLate = () => lease.expiresAt <= Date.now() + 5_000;
  if (tooLate()) {
    const renewed = (await discoverAgain(id, read, signal))
      .find((next) => matches(next, lease) && next.nonce !== lease.nonce);
    if (!renewed) throw new ChutesCheckError("lease");
    lease = renewed;
    signal.throwIfAborted();
    if (tooLate()) throw new ChutesCheckError("lease");
  }
  if (!fresh(selected.proof)) throw new ChutesCheckError("lease");
  const instanceId = lease.instance;
  const request = build_e2ee_request(lease.key, payload);
  let stream: E2eeStreamContext | undefined;
  let chunks = 0;
  const body = request.take_blob();
  // A slow answer can cross the threshold mid-stream. Never poll an idle tab
  // or change which evidence is credited to the request already in progress.
  const refreshIn = WINDOW_MS - REFRESH_MS - Math.max(
    Date.now() - selected.proof.started, performance.now() - selected.proof.tick,
  );
  const refresh = setTimeout(() => checks.refresh(selected.proof, read, signal), Math.max(0, Math.ceil(refreshIn)));
  return {
    body: body as BodyInit,
    headers: {
      "content-type": "application/octet-stream",
      "X-Chute-Id": id,
      "X-Instance-Id": instanceId,
      "X-E2E-Nonce": lease.nonce,
      "X-E2E-Path": "/v1/chat/completions",
      "X-E2E-Stream": "true",
    },
    async *open(events: AsyncIterable<Message>, parser: Parser, limit: number) {
      let pending = "";
      let sawDone = false;
      let framing: "json" | "sse" | undefined;
      for await (const { event, data } of events) {
        signal.throwIfAborted();
        if (event === "error") throw new Error("Stream error.");
        // Outer DONE is not authenticated. The caller also requires an
        // authenticated finish_reason before releasing any tool calls.
        if (data.trim() === "[DONE]") { sawDone = true; break; }
        const frame: unknown = JSON.parse(data);
        if (!isRecord(frame) || "e2e_error" in frame) throw new Error("Invalid envelope.");
        if (typeof frame.e2e_init === "string" && !stream && !("e2e" in frame)) {
          stream = request.open_stream(frame.e2e_init);
          continue;
        }
        if (!stream || typeof frame.e2e !== "string" || "e2e_init" in frame) throw new Error("Invalid record.");
        const text = stream.decrypt_chunk(frame.e2e);
        chunks++;
        // Chutes wraps arbitrary upstream iterator chunks, not SSE events.
        // Some engines stream direct JSON instead. Never switch framing.
        if (!framing && !text.trim()) continue;
        framing ??= /^[{[]/u.test(text.trimStart()) ? "json" : "sse";
        if (framing === "sse") {
          for (const message of parser.push(text)) {
            if (sawDone) throw new Error("Unexpected data after completion.");
            if (message.data.trim() === "[DONE]" && message.event !== "error") sawDone = true;
            else yield message;
          }
          if (sawDone) break;
        } else {
          pending += text;
          if (pending.length > limit) throw new Error("Record too large.");
          if (pending.trim() !== "[DONE]") {
            try { JSON.parse(pending); } catch { continue; }
          }
          if (pending.trim() === "[DONE]") { pending = ""; sawDone = true; break; }
          yield { data: pending };
          pending = "";
        }
      }
      if (!stream || !chunks || pending.trim()) throw new Error("Incomplete encrypted stream.");
      if (framing === "sse") yield* parser.push("", true);
      stream.finish();
      if (sawDone) yield { data: "[DONE]" };
    },
    evidence(): ChutesEvidence {
      return Object.freeze({ model, instanceId, decryptedChunks: chunks, checkedAt, mrTd, quoteDigest, gpuSignatures, verification: selected.reuse });
    },
    dispose() {
      clearTimeout(refresh);
      body.fill(0);
      stream?.free();
      request.free();
    },
  };
}
