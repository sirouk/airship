import { readFile } from "node:fs/promises";
import { initSync } from "@phala/dcap-qvl-web";
import { expect, it } from "vitest";
import { prepareVeniceRequest } from "./venice-e2ee";

// Public GETs only. No provider account, key or billable inference call.
it.runIf(process.env.AIRSHIP_LIVE_VENICE_REPORT === "1")(
  "verifies a fresh Venice report against Intel DCAP and seals a local sample",
  async () => {
    initSync({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
    const signal = AbortSignal.timeout(30000);
    const model = process.env.AIRSHIP_VENICE_REPORT_MODEL ?? "e2ee-qwen3-8-27b";
    const sample = "local test only";
    const prepared = await prepareVeniceRequest({
      requestId: "r", turnId: "t", sessionId: "s", idempotencyKey: "test",
      model, systemPrompt: sample, messages: [{ role: "user", content: sample }], tools: [],
    }, async (url) => {
      expect(new URL(url).origin).toBe("https://api.venice.ai");
      expect(url).not.toContain(sample);
      const report = await fetch(url, { signal, redirect: "error", credentials: "omit" });
      expect(report.status).toBe(200);
      return report.json();
    }, signal);
    try {
      expect(prepared.headers["X-Venice-TEE-Model-Pub-Key"]).toHaveLength(130);
      expect(prepared.body).not.toContain(sample);
      expect(JSON.parse(prepared.body).messages).toHaveLength(2);
      expect(() => prepared.evidence()).toThrow("No encrypted response");
    } finally {
      prepared.dispose();
    }
  },
  40_000,
);
