import { verifyDcap } from "./intel-tdx";
import {
  decryptChunk, deriveAESKey, deriveEthAddress, encryptMessage, generateKeypair,
  toHex, verifyAttestation, type AttestationResponse,
} from "venice-e2ee";
import type { InferenceRequest } from "../../core/contracts";
import { isRecord } from "../../core/records";

/** Public, page-lifetime evidence. No key material, user data, or provider body. */
export type VeniceEvidence = Readonly<{
  model: string;
  checkedAt: string;
  signingAddress: string;
  mrTd: string;
  encryptedMessages: number;
  decryptedChunks: number;
}>;

/** One challenge and one ephemeral reply key per request, including retries. */
export async function prepareVeniceRequest(
  request: InferenceRequest,
  readReport: (url: string) => Promise<unknown>,
  signal: AbortSignal,
) {
  const model = request.model;
  if (!/^e2ee-[a-zA-Z0-9._-]+$/u.test(model)) throw new Error("Not an E2EE model.");
  const messages = [
    { role: "system", content: request.systemPrompt },
    ...request.messages.map(({ role, content, images, toolCallId, toolCalls }) => {
      if ((role !== "user" && role !== "assistant") || images?.length || toolCallId || toolCalls?.length) {
        throw new TypeError("Venice E2EE accepts text conversations without images or tool calls.");
      }
      return { role, content };
    }),
  ];
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const url = new URL("https://api.venice.ai/api/v1/tee/attestation");
  url.searchParams.set("model", model);
  url.searchParams.set("nonce", toHex(nonce));
  const report = await readReport(url.href) as AttestationResponse;
  signal.throwIfAborted();
  const key = report.signing_key || report.signing_public_key;
  if (!key || (report.signing_key && report.signing_public_key && report.signing_key !== report.signing_public_key)) {
    throw new Error("Missing or inconsistent encryption key.");
  }
  const result = await verifyAttestation(report, nonce, {
    expectedModelId: model,
    dcapVerifier: verifyDcap,
    requireDcap: true,
  });
  signal.throwIfAborted();
  if (result.errors.length || !result.dcapVerified || !result.signingKeyBound || !result.nonceVerified
    || result.debugMode || !result.measurements) throw new Error("Invalid TDX report.");
  const checkedAt = new Date().toISOString();
  const signingAddress = "0x" + toHex(deriveEthAddress(key));
  const mrTd = result.measurements.mrTd;
  const ephemeral = generateKeypair();
  let decryptedChunks = 0;
  try {
    const aes = await deriveAESKey(ephemeral.privateKey, key);
    const encrypted = await Promise.all(messages.map(async ({ role, content }) => ({
      role, content: await encryptMessage(aes, ephemeral.publicKey, content),
    })));
    signal.throwIfAborted();
    return {
      headers: {
        "X-Venice-TEE-Client-Pub-Key": ephemeral.pubKeyHex,
        "X-Venice-TEE-Model-Pub-Key": key,
        "X-Venice-TEE-Signing-Algo": "ecdsa",
      },
      body: JSON.stringify({
        model, messages: encrypted, stream: true, venice_parameters: { enable_e2ee: true },
      }),
      async decryptFrame(data: string): Promise<string> {
        const frame: unknown = JSON.parse(data);
        if (!isRecord(frame) || !Array.isArray(frame.choices)) throw new Error("Invalid encrypted frame.");
        for (const choice of frame.choices) {
          if (!isRecord(choice) || choice.message != null || choice.finish_reason === "tool_calls") {
            throw new Error("Unexpected encrypted choice.");
          }
          const delta = choice.delta;
          if (delta == null) continue;
          if (!isRecord(delta) || delta.tool_calls != null || delta.function_call != null) {
            throw new Error("Unexpected encrypted delta.");
          }
          for (const field of ["content", "reasoning_content"] as const) {
            const chunk = delta[field];
            if (chunk == null || chunk === "") continue;
            if (typeof chunk !== "string") throw new Error("Unencrypted content.");
            // Venice permits formatting-only whitespace. Do not display it
            // or count it as an authenticated response chunk.
            if (!chunk.trim()) {
              delete delta[field];
              continue;
            }
            delta[field] = await decryptChunk(ephemeral.privateKey, chunk, false);
            if (field === "content") decryptedChunks++;
          }
        }
        return JSON.stringify(frame);
      },
      evidence(): VeniceEvidence {
        if (!decryptedChunks) throw new Error("No encrypted response.");
        return Object.freeze({ model, checkedAt, signingAddress, mrTd, encryptedMessages: encrypted.length, decryptedChunks });
      },
      dispose() { ephemeral.privateKey.fill(0); },
    };
  } catch (error) {
    ephemeral.privateKey.fill(0);
    throw error;
  }
}
