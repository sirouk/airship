import { readFile } from "node:fs/promises";
import type { ComponentChildren, VNode } from "preact";
import { describe, expect, it } from "vitest";
import type { ConversationReceipt } from "../../core/conversation-receipt";
import {
  RECEIPT_TRACE_CAVEAT,
  ReceiptTraceDetails,
  receiptOriginLabel,
  receiptTraceFields,
  runDetailsLabel,
} from "./run-details";

const RECEIPT: ConversationReceipt = Object.freeze({
  version: 1,
  origin: "local",
  attestation: "none",
  receiptId: "urn:receipt:11111111-2222-4333-8444-555555555555",
  sessionId: "session-1",
  turnId: "turn-1",
  createdAt: "2026-08-20T16:23:05.000Z",
  startedAt: "2026-08-20T16:23:05.100Z",
  completedAt: "2026-08-20T16:23:06.000Z",
  provider: "provider-route",
  model: "models/one",
  requestDigest: `sha256:${"a".repeat(43)}`,
  responseDigest: `sha256:${"b".repeat(43)}`,
  timings: Object.freeze({ totalMs: 900 }),
  toolCalls: Object.freeze([Object.freeze({ id: "call-1", name: "read_file" })]),
});

function renderedText(value: ComponentChildren | VNode | unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(renderedText).join(" ");
  if (!value || typeof value !== "object" || !("props" in value)) return "";
  return renderedText((value as VNode).props.children);
}

function renderedNodes(value: ComponentChildren | VNode | unknown): VNode[] {
  if (Array.isArray(value)) return value.flatMap(renderedNodes);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const node = value as VNode;
  return [node, ...renderedNodes(node.props.children)];
}

describe("RunDetails receipt disclosure", () => {
  it("keeps every recorded identity, timestamp and available digest in one stable model", () => {
    const fields = receiptTraceFields(RECEIPT);
    expect(fields.map(({ label, value }) => [label, value])).toEqual([
      ["Origin", "Local run record"],
      ["Provider", "provider-route"],
      ["Model", "models/one"],
      ["Receipt ID", RECEIPT.receiptId],
      ["Conversation ID", "session-1"],
      ["Turn ID", "turn-1"],
      ["Created", "2026-08-20T16:23:05.000Z"],
      ["Started", "2026-08-20T16:23:05.100Z"],
      ["Completed", "2026-08-20T16:23:06.000Z"],
      ["Request digest", RECEIPT.requestDigest],
      ["Response digest", RECEIPT.responseDigest],
      ["Receipt format", "v1"],
      ["Timing · totalMs", "900"],
      ["Tool call 1", "read_file · call-1"],
    ]);
    expect(fields.filter(({ kind }) => kind === "timestamp").map(({ label }) => label)).toEqual([
      "Created", "Started", "Completed",
    ]);
    expect(fields.filter(({ kind }) => kind === "code").map(({ label }) => label)).toEqual([
      "Model", "Receipt ID", "Conversation ID", "Turn ID",
      "Request digest", "Response digest", "Tool call 1",
    ]);
  });

  it.each([
    ["fresh", "New challenge"],
    ["shared", "Shared concurrent check"],
    ["cached", "Reused · matching endpoint"],
  ] as const)("describes a %s Chutes endpoint check and shows its original time", (verification, label) => {
    const checkedAt = "2026-08-20T16:21:22.000Z";
    const receipt: ConversationReceipt = {
      ...RECEIPT,
      endpointCheck: {
        protocol: "chutes-e2ee-v1", verification, checkedAt, mrTd: "a".repeat(96),
        quoteDigest: "b".repeat(64), gpuSignatures: 2, decryptedChunks: 8,
      },
    };
    const fields = receiptTraceFields(receipt);
    expect(fields).toContainEqual({ key: "verification", label: "Endpoint check", value: label, kind: "text" });
    expect(fields).toContainEqual({ key: "checked", label: "TDX key checked at", value: checkedAt, kind: "timestamp" });
    expect(renderedText(ReceiptTraceDetails({ receipt }))).toContain(label);
  });

  it("does not guess a check type for legacy Chutes receipts or relabel Venice", () => {
    const checkedAt = "2026-08-20T16:21:22.000Z";
    const check = { checkedAt, mrTd: "a".repeat(96), decryptedChunks: 2 };
    const receipt: ConversationReceipt = {
      ...RECEIPT,
      endpointCheck: { ...check, protocol: "chutes-e2ee-v1", quoteDigest: "b".repeat(64), gpuSignatures: 1 },
    };
    expect(receiptTraceFields(receipt).some(({ key }) => key === "verification")).toBe(false);
    expect(receiptTraceFields(receipt)).toContainEqual({
      key: "checked", label: "TDX key checked at", value: checkedAt, kind: "timestamp",
    });
    const nodes = renderedNodes(ReceiptTraceDetails({ receipt }));
    expect(nodes.filter(({ type }) => type === "time").map(({ props }) =>
      (props as { dateTime?: string }).dateTime)).toEqual([checkedAt, RECEIPT.createdAt, RECEIPT.startedAt, RECEIPT.completedAt]);
    const venice = receiptTraceFields({ ...RECEIPT, endpointCheck: { ...check, protocol: "venice-e2ee-v1" } });
    expect(venice.some(({ key }) => key === "verification")).toBe(false);
    expect(venice).toContainEqual({ key: "checked", label: "TDX key binding", value: checkedAt, kind: "timestamp" });
  });

  it("renders timestamps, identifiers and the no-upgrade caveat as component content", () => {
    const disclosure = ReceiptTraceDetails({ receipt: RECEIPT });
    const text = renderedText(disclosure);
    const nodes = renderedNodes(disclosure);
    expect(nodes.filter(({ type }) => type === "time")
      .map(({ props }) => (props as { dateTime?: string }).dateTime)).toEqual([
      RECEIPT.createdAt, RECEIPT.startedAt, RECEIPT.completedAt,
    ]);
    expect(nodes.filter(({ type }) => type === "code")).toHaveLength(7);
    expect(text).toContain("Structural linkage only.");
    expect(text).toContain("Digests not recomputed.");
    expect(text).toContain("Authenticity not proven.");
    expect(text).toContain(RECEIPT.receiptId);
    expect(RECEIPT_TRACE_CAVEAT).toBe(
      "Structural linkage only. Digests not recomputed. Authenticity not proven.",
    );
  });

  it("names origin without treating provider metadata as authenticity", () => {
    expect(receiptOriginLabel(RECEIPT)).toBe("Local run record");
    expect(receiptOriginLabel({ ...RECEIPT, origin: "provider" })).toBe("Provider metadata");
    expect(runDetailsLabel(RECEIPT)).toContain("Opens recorded origin, timestamps, identifiers, available digests, and assessment limits.");
  });

  it("clips opaque provider ids without making the transcript a horizontal scroller", async () => {
    const styles = await readFile(new URL("../chat.css", import.meta.url), "utf8");
    const host = styles.match(/\.run-details__disclosure \{([^}]+)\}/u)?.[1] ?? "";
    const label = styles.match(/\.run-details \.popover__trigger\.receipt-chip > span \{([^}]+)\}/u)?.[1] ?? "";
    expect(host).toContain("min-width: 0");
    expect(label).toContain("overflow: hidden");
    expect(label).toContain("text-overflow: ellipsis");
  });

  it("uses the shared operable disclosure instead of a title-only note", async () => {
    const source = await readFile(new URL("./run-details.tsx", import.meta.url), "utf8");
    expect(source).toContain("<Popover");
    expect(source).toContain('triggerClass="receipt-chip"');
    expect(source).not.toContain('role="note"');
    expect(source).not.toContain("title={");
  });
});
