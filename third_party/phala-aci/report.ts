/**
 * Report binding checks a verifier can run with pure Web Crypto — §9.1 check 2
 * (binding and freshness: keyset bytes → digest → statement → `report_data`)
 * and check 3 (expiry), plus the aci/1 protocol gate. Check 1 (the hardware
 * quote verifies to the vendor root and binds `report_data`) is done by
 * {@link verifyQuote} via Airship's browser DCAP verifier; checks 5–6 (custody, channel) stay
 * policy / caller territory.
 */

// Modified by Airship: use the same Intel-root DCAP and PCCS policy as our other browser transports.
import { verifyDcap } from '../../src/inference/providers/intel-tdx';
import { computeKeysetDigest, computeReportData } from './digest.js';
import { fromHex, sha256Hex, toHex } from './crypto.js';
import { findDstackEvent, parseDstackEventLog, replayDstackRtmr3 } from './dstack-event-log.js';
import { AciFormatError } from './errors.js';
import type { AttestationReport, Check, ReportVerification, WorkloadKeyset } from './types.js';

/** rt_mr3 lives at this byte offset of a v4 TDX quote: 48-byte header + the
 *  TDReport10 fields up to rt_mr3 (472 bytes). */
const TDX_RTMR3_OFFSET = 520;

/** Options for {@link verifyReportBinding}. */
export interface ReportBindingOptions {
  /**
   * Current time in Unix seconds for the expiry check (§9.1 check 3).
   * Defaults to the local clock; pass an explicit value for deterministic tests.
   */
  now?: number;
}

/**
 * Verify the report's cryptographic bindings for `nonce` — the value this
 * client sent to `GET /v1/aci/attestation`, or `null`/`undefined` when it sent
 * none (§3.2). One recomputation establishes that the keyset is exactly what
 * the quote bound and that the quote postdates the challenge (§9.1 check 2).
 *
 * Returns per-check results plus the established keyset (digest, exact bytes,
 * parsed form); a failed check on the served report is `ok: false`, never
 * thrown. The one exception is the caller's own input: a nonce that is not
 * 64 lowercase hex throws {@link AciFormatError} (§3.2).
 */
export async function verifyReportBinding(
  report: AttestationReport,
  nonce: string | null | undefined,
  options: ReportBindingOptions = {},
): Promise<ReportVerification> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const checks: Check[] = [];

  // Protocol gate (Appendix B): artifacts with another version are rejected.
  const versionOk = report.api_version === 'aci/1';
  checks.push({
    name: 'api_version',
    ok: versionOk,
    ...(versionOk ? {} : { detail: `api_version "${report.api_version}" is not "aci/1"` }),
  });

  const keysetValue = report.attestation.workload_keyset;
  if (keysetValue === null || typeof keysetValue !== 'object' || Array.isArray(keysetValue)) {
    const detail = 'workload_keyset is not a JSON object';
    for (const name of ['workload_keyset_digest', 'report_data', 'not_after']) {
      checks.push({ name, ok: false, detail });
    }
    return { ok: false, checks };
  }

  // §9.1 check 2: recompute the whole chain from the served keyset object —
  // canonicalize exactly what was parsed, unknown members included. The
  // recomputed digest is authoritative (Appendix A) — the report's restated copy is
  // checked for consistency but never feeds the statement.
  const digest = await computeKeysetDigest(keysetValue);
  pushEqual(checks, 'workload_keyset_digest', report.workload_keyset_digest, digest);
  const expectedReportData = await computeReportData(digest, nonce);
  pushEqual(checks, 'report_data', report.attestation.report_data, expectedReportData);

  const keyset = keysetValue as WorkloadKeyset;

  // §9.1 check 3: now < not_after in the decoded keyset.
  if (typeof keyset.not_after !== 'number') {
    checks.push({
      name: 'not_after',
      ok: false,
      detail: 'keyset has no numeric not_after',
    });
  } else {
    const ok = now < keyset.not_after;
    checks.push({
      name: 'not_after',
      ok,
      ...(ok ? {} : { detail: `now ${now} >= not_after ${keyset.not_after}` }),
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    workloadKeysetDigest: digest,
    keyset,
  };
}

function pushEqual(checks: Check[], name: string, actual: string, expected: string): void {
  const ok = actual === expected;
  checks.push({ name, ok, ...(ok ? {} : { detail: `report ${actual} != recomputed ${expected}` }) });
}

/**
 * §9.1 check 4 (dstack policy): the booted docker-compose is the one measured
 * into the report's stated RTMR3. Replays `evidence.event_log` to RTMR3 (SHA-384
 * chain over recomputed runtime digests from a 48-byte-zero start), checks it equals
 * the RTMR3 the raw TDX quote states, then checks `sha256(app_compose)` equals
 * the measured `compose-hash`. Proves the compose against the quote's *stated*
 * RTMR3 only — a genuine, TCB-current quote needs a quote verifier (dcap-qvl.js /
 * the `aci` CLI), and whether the compose is acceptable is caller policy. Throws
 * {@link AciFormatError} only for malformed evidence, never for a failed check.
 */
export async function verifyComposeMeasurement(
  report: AttestationReport,
): Promise<{ ok: boolean; checks: Check[]; composeHash?: string }> {
  const ev = (report.attestation.evidence ?? {}) as Record<string, unknown>;
  const { event_log: eventLog, app_compose: appCompose, quote } = ev;
  if (typeof eventLog !== 'string' || typeof appCompose !== 'string' || typeof quote !== 'string') {
    throw new AciFormatError('evidence needs string event_log, app_compose, and quote');
  }
  const events = parseDstackEventLog(eventLog);
  let replayed: Uint8Array;
  try {
    replayed = await replayDstackRtmr3(events);
  } catch (error) {
    if (!(error instanceof AciFormatError)) throw error;
    return {
      ok: false,
      checks: ['rtmr3', 'compose_hash'].map((name) => ({ ok: false, name, detail: error.message })),
    };
  }

  // The event log must replay to the RTMR3 the raw quote states (v4 TDX offset).
  const stated = fromHex(quote).slice(TDX_RTMR3_OFFSET, TDX_RTMR3_OFFSET + 48);
  const rtmrOk = stated.length === 48 && replayed.every((b, i) => b === stated[i]);

  // Follow upstream find_event: the first boot-time runtime compose-hash.
  const compose = findDstackEvent(events, 'compose-hash');
  const measured = compose ? toHex(compose.event_payload) : undefined;
  const recomputed = (await sha256Hex(new TextEncoder().encode(appCompose))).toLowerCase();
  const composeOk = measured === recomputed;

  const ok = rtmrOk && composeOk;
  return {
    ok,
    checks: [
      {
        name: 'rtmr3',
        ok: rtmrOk,
        ...(rtmrOk ? {} : { detail: 'event log RTMR3 != quote RTMR3' }),
      },
      {
        name: 'compose_hash',
        ok: composeOk,
        ...(composeOk
          ? {}
          : {
              detail: `sha256(app_compose)=${recomputed} != measured ${measured ?? '(none)'}`,
            }),
      },
    ],
    ...(ok ? { composeHash: recomputed } : {}),
  };
}

/**
 * §9.1 check 1 (id-1): verify the TDX quote to the Intel vendor root with
 * Airship's UpToDate-only DCAP policy, then confirm the verified quote's report_data
 * equals the report's `report_data` zero-padded to 64 bytes (§3.2).
 * A pass here makes the RTMR3 that {@link verifyComposeMeasurement}
 * replays against authentic, so the two together prove genuine TEE + which code.
 * Returns a result, never throws for a failed quote (only the fetch/parse can).
 */
export async function verifyQuote(
  report: AttestationReport,
  pccsUrl?: string,
): Promise<{ ok: boolean; status?: string; detail?: string }> {
  // §4.2: tee_type selects the evidence format; this verifier implements tdx.
  if (report.attestation.tee_type !== 'tdx') {
    return {
      ok: false,
      detail: `tee_type ${JSON.stringify(report.attestation.tee_type)} needs a verifier this library does not implement (§4.2)`,
    };
  }
  const quote = (report.attestation.evidence as Record<string, unknown> | undefined)?.quote;
  if (typeof quote !== 'string') {
    return { ok: false, detail: 'report evidence carries no quote' };
  }
  const reportDataHex = report.attestation.report_data;
  if (!/^[0-9a-f]{64}$/.test(reportDataHex)) {
    return { ok: false, detail: 'report_data is not 32 bytes of lowercase hex' };
  }
  if (pccsUrl !== undefined) return { ok: false, detail: 'PCCS overrides are disabled' };
  try {
    const bytes = fromHex(quote);
    // Intel quote v4: 48-byte header, 584-byte TD10 body, signature length.
    // Only this layout matches the fixed offsets in the release measurement checks.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 48 + 584 + 4 || view.getUint16(0, true) !== 4
      || view.getUint32(4, true) !== 0x81 || (bytes[48 + 120]! & 1) !== 0) {
      return { ok: false, detail: 'expected a non-debug TDX v4 quote' };
    }
    const { status } = await verifyDcap(bytes);
    const slot = new Uint8Array(64);
    slot.set(fromHex(reportDataHex));
    const rd = bytes.subarray(48 + 520, 48 + 584);
    if (!slot.every((b, i) => b === rd[i])) {
      return { ok: false, status, detail: 'quote report_data does not bind the report' };
    }
    return { ok: true, status };
  } catch (e) {
    return { ok: false, detail: `quote did not verify: ${e instanceof Error ? e.message : String(e)}` };
  }
}
