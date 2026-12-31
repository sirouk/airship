import { afterEach, describe, expect, it, vi } from "vitest";
import { js_get_collateral, js_verify } from "@phala/dcap-qvl-web";
import { toHex } from "../../../third_party/phala-aci/crypto";
import { verifyQuote } from "../../../third_party/phala-aci/report";

vi.mock("@phala/dcap-qvl-web", () => ({
  default: vi.fn(async () => undefined),
  js_get_collateral: vi.fn(async () => ({})),
  js_verify: vi.fn(() => ({ status: "UpToDate", advisory_ids: [] })),
}));

function fixture() {
  const bytes = new Uint8Array(48 + 584 + 4);
  const header = new DataView(bytes.buffer);
  header.setUint16(0, 4, true);
  header.setUint32(4, 0x81, true);
  bytes.fill(0xab, 568, 600);
  return { bytes, header };
}

function report(bytes: Uint8Array) {
  return {
    api_version: "aci/1", workload_keyset_digest: "",
    attestation: {
      tee_type: "tdx", evidence: { quote: toHex(bytes) }, report_data: "ab".repeat(32), workload_keyset: {},
    },
  };
}

afterEach(() => vi.clearAllMocks());

describe("Phala browser DCAP adapter", () => {
  it("checks the same quote with the pinned collateral service and preserves a current TCB", async () => {
    const { bytes } = fixture();
    expect(await verifyQuote(report(bytes))).toEqual({ ok: true, status: "UpToDate" });
    expect(js_get_collateral).toHaveBeenCalledWith("https://pccs.phala.network", bytes);
    expect(js_verify).toHaveBeenCalledWith(bytes, {}, expect.any(BigInt));
  });

  it("rejects alternate layouts, debug domains and collateral overrides before any request", async () => {
    const { bytes, header } = fixture();
    expect((await verifyQuote(report(bytes), "https://example.invalid")).ok).toBe(false);
    expect((await verifyQuote(report(bytes.slice(0, 632)))).ok).toBe(false);
    header.setUint16(0, 5, true);
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
    header.setUint16(0, 4, true);
    header.setUint32(4, 0, true);
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
    header.setUint32(4, 0x81, true);
    bytes[168] = 1;
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
    expect(js_get_collateral).not.toHaveBeenCalled();
  });

  it.each([568, 599, 600, 631])("checks the report binding including zero padding at byte %i", async (index) => {
    const { bytes } = fixture();
    bytes[index] = 1;
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
  });

  it("rejects stale TCBs and verifier failures", async () => {
    const { bytes } = fixture();
    vi.mocked(js_verify).mockReturnValueOnce({ status: "OutOfDate" });
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
    vi.mocked(js_verify).mockImplementationOnce(() => { throw new Error("bad quote"); });
    expect((await verifyQuote(report(bytes))).ok).toBe(false);
  });
});
