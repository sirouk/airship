import type { ConversationReceipt } from "../../core/conversation-receipt";
import { densityAllows, usePresentationDensity } from "../density";
import { Popover } from "../popover";

export type RunDetailsProps = Readonly<{
  receipt: Readonly<ConversationReceipt>;
}>;

export type ReceiptTraceField = Readonly<{
  key: string;
  label: string;
  value: string;
  kind: "text" | "code" | "timestamp";
}>;

/** The compact limit carried with every receipt surface. */
const RECEIPT_TRACE_SCOPE = "Structural linkage only.";
const RECEIPT_TRACE_LIMIT = "Digests not recomputed. Authenticity not proven.";
export const RECEIPT_TRACE_CAVEAT = `${RECEIPT_TRACE_SCOPE} ${RECEIPT_TRACE_LIMIT}`;

export function receiptOriginLabel(receipt: Readonly<ConversationReceipt>): string {
  return receipt.origin === "provider" ? "Provider metadata" : "Local run record";
}

type ReceiptTraceRow = readonly [
  key: string,
  label: string,
  value: string,
  /** 1 renders code; 2 renders a machine-readable timestamp. */
  kind?: 1 | 2,
];

/** Compact rows keep the disclosure and its public presentation model aligned. */
function receiptTraceRows(receipt: Readonly<ConversationReceipt>): readonly ReceiptTraceRow[] {
  const check = receipt.endpointCheck;
  const phala = check?.protocol === "phala-ohttp-v3";
  const chutes = check?.protocol === "chutes-e2ee-v1" ? check : undefined;
  return [
    ["origin", "Origin", receiptOriginLabel(receipt)],
    check && ["protocol", "Last exchange", check.protocol],
    chutes?.verification && ["verification", "Endpoint check",
      chutes.verification === "fresh" ? "New challenge"
        : chutes.verification === "shared" ? "Shared concurrent check" : "Reused · matching endpoint"],
    check && ["checked", phala ? "TDX gateway checked at" : chutes ? "TDX key checked at" : "TDX key binding", check.checkedAt, 2],
    check && ["measurement", "MR TD", check.mrTd, 1],
    phala && check.composeHash && ["compose", "Gateway compose SHA-256", check.composeHash, 1],
    chutes?.quoteDigest && ["quote", "Quote SHA-256", chutes.quoteDigest, 1],
    chutes?.gpuSignatures && ["gpu", "NVIDIA device signatures", String(chutes.gpuSignatures)],
    check && ["chunks", phala ? "Decrypted events" : "Decrypted chunks", String(check.decryptedChunks)],
    ["provider", "Provider", receipt.provider],
    receipt.model && ["model", "Model", receipt.model, 1],
    ["receipt-id", "Receipt ID", receipt.receiptId, 1],
    ["session-id", "Conversation ID", receipt.sessionId, 1],
    ["turn-id", "Turn ID", receipt.turnId, 1],
    ["created", "Created", receipt.createdAt, 2],
    receipt.startedAt && ["started", "Started", receipt.startedAt, 2],
    receipt.completedAt && ["completed", "Completed", receipt.completedAt, 2],
    receipt.requestDigest && ["request-digest", "Request digest", receipt.requestDigest, 1],
    receipt.responseDigest && ["response-digest", "Response digest", receipt.responseDigest, 1],
    ["format", "Receipt format", `v${receipt.version}`],
    ...Object.entries(receipt.timings || {}).map(([key, value]) =>
      [`timing:${key}`, `Timing · ${key}`, `${value}`] as const),
    ...(receipt.toolCalls || []).map((toolCall, index) => [
      `tool:${index}:${toolCall.id}`,
      `Tool call ${index + 1}`,
      `${toolCall.name} · ${toolCall.id}`,
      1,
    ] as const),
  ].filter(Boolean) as ReceiptTraceRow[];
}

/** A stable presentation model shared by the turn disclosure and Sessions. */
export function receiptTraceFields(
  receipt: Readonly<ConversationReceipt>,
): readonly ReceiptTraceField[] {
  return Object.freeze(receiptTraceRows(receipt).map(([key, label, value, kind]) =>
    Object.freeze({
      key,
      label,
      value,
      kind: kind === 1 ? "code" : kind === 2 ? "timestamp" : "text",
    })));
}

const DEMO_RUN_LABEL = "Demo run details";
const PHALA_GATEWAY = "Intel TDX gateway";

/** Public label helper over the same copy used by the operable disclosure. */
export function runDetailsLabel(receipt: Readonly<ConversationReceipt>): string {
  const name = receipt.endpointCheck?.protocol === "phala-ohttp-v3" ? PHALA_GATEWAY
    : receipt.provider === "airship-demo" ? DEMO_RUN_LABEL : "Run details";
  return `${name}. Provider ${receipt.provider}. Run ${receipt.receiptId}. Opens recorded origin, timestamps, identifiers, available digests, and assessment limits.`;
}

export function ReceiptTraceDetails({
  receipt,
  includeAssessmentScope = true,
}: Readonly<{
  receipt: Readonly<ConversationReceipt>;
  includeAssessmentScope?: boolean;
}>) {
  return (
    <div class="receipt-trace">
      <dl class="receipt-trace__fields">
        {receiptTraceRows(receipt).map(([key, label, value, kind]) => (
          <div class="receipt-trace__field" data-field={key} key={key}>
            <dt>{label}</dt>
            <dd>
              {kind === 2 ? (
                <time dateTime={value}>{value}</time>
              ) : kind === 1 ? (
                <code>{value}</code>
              ) : value}
            </dd>
          </div>
        ))}
      </dl>
      {includeAssessmentScope && (
        <p class="receipt-trace__scope">
          <strong>{receipt.endpointCheck ? "Transcript: " : ""}{RECEIPT_TRACE_SCOPE}</strong> {RECEIPT_TRACE_LIMIT}
        </p>
      )}
    </div>
  );
}

/** Neutral, local trace metadata shared by turn cards and session markers. */
export function RunDetails({ receipt }: RunDetailsProps) {
  const density = usePresentationDensity();
  const check = receipt.endpointCheck;
  if (!densityAllows("telemetry", density) && !check) return null;
  const phala = check?.protocol === "phala-ohttp-v3";
  return (
    <div class="run-details">
      {receipt.model && receipt.provider !== "airship-demo" && <span class="message-model">{receipt.model}</span>}
      <Popover
        class="run-details__disclosure"
        triggerClass="receipt-chip"
        label={runDetailsLabel(receipt)}
        heading="Run details"
        trigger={check
          ? <span class="receipt-hardware">{phala ? PHALA_GATEWAY : `Intel TDX · key bound${check.gpuSignatures ? ` · NVIDIA ×${check.gpuSignatures}` : ""}`}</span>
          : <span>{receipt.provider === "airship-demo" ? DEMO_RUN_LABEL : `Run · ${receipt.provider} · ${receipt.receiptId.slice(-8)}`}</span>}
      >
        {phala ? <p>Airship checked the Phala gateway release, not the upstream model, GPU or NVLink. Not a signed conversation.</p>
        : check ? <p>{check.protocol === "chutes-e2ee-v1"
          ? "The final request used an Intel TDX–bound key and checked NVIDIA device signatures. Matching checks last up to 2 minutes from the challenge."
          : "Local record of the final request’s endpoint check."} Not a signed conversation or proof of GPU freshness, firmware or model weights.</p> : null}
        <ReceiptTraceDetails receipt={receipt} />
      </Popover>
    </div>
  );
}
