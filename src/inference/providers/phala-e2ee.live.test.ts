import { readFile } from "node:fs/promises";
import { initSync } from "@phala/dcap-qvl-web";
import { expect, it } from "vitest";
import { readAciJson } from "../../../third_party/phala-aci/attestation-http";
import { createOhttpFetch } from "../../../third_party/phala-aci/ohttp";
import { checkSessionEvidence, computeSessionId } from "../../../third_party/phala-aci/session";
import type { SessionRecord } from "../../../third_party/phala-aci/types";
import { createPhalaChannel } from "./phala-e2ee";
import december from "./phala-gateway-stable-2026-12-24.json";
import january from "./phala-gateway-stable-2027-01-01.json";

// Public catalog only. The outer OHTTP POSTs seal two GETs: attestation and
// models. No account, API key, chat request or billable inference.
it.runIf(process.env.AIRSHIP_LIVE_PHALA_CATALOG === "1")(
  "authenticates Phala's gateway and opens its encrypted model catalog",
  async () => {
    initSync({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
    const methods: string[] = [];
    const channel = createPhalaChannel(async (input, init) => {
      const outer = new Request(input, init);
      expect(outer.url).toBe("https://inference.phala.com/.well-known/ohttp-gateway");
      expect(outer.credentials).toBe("omit");
      expect(outer.redirect).toBe("error");
      expect(outer.referrerPolicy).toBe("no-referrer");
      expect(outer.headers.has("authorization")).toBe(false);
      methods.push(outer.method);
      if (outer.method === "POST") expect(outer.headers.get("content-type")).toBe("message/ohttp-chunked-req");
      return fetch(outer);
    });
    const response = await channel.fetch("https://inference.phala.com/v1/models", {
      signal: AbortSignal.timeout(30_000),
    });
    expect(response.status).toBe(200);
    const catalog = await response.json();
    expect(catalog.data).toContainEqual(expect.objectContaining({ is_tee: true, id: expect.any(String) }));
    expect(methods).toEqual(["GET", "POST", "POST"]);
    expect(() => channel.evidence(response, "model", 1)).toThrow();
  },
  40_000,
);

// This proves a public session's content address and evidence digest, not that
// any particular inference used it. A signed serving receipt is needed for that.
it.runIf(process.env.AIRSHIP_LIVE_PHALA_CATALOG === "1")(
  "round-trips one live Phala upstream session through sealed public GETs",
  async () => {
    initSync({ module: await readFile("node_modules/@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm") });
    const gateway = "https://inference.phala.com";
    const client = createOhttpFetch({ gateway, acceptedReleases: [december, january] });
    const signal = AbortSignal.timeout(30_000);
    const url = gateway + "/v1/aci/sessions";
    const list = await readAciJson(await client.fetch(url, { signal }), signal) as {
      sessions: Array<{ session_id: string }>;
    };
    const id = list.sessions[0].session_id;
    expect(id).toMatch(/^[0-9a-f]{64}$/u);
    const session = await readAciJson(await client.fetch(url + "/" + id, { signal }), signal) as SessionRecord;
    expect(await computeSessionId(session)).toBe(id);
    expect(await checkSessionEvidence(session.evidence)).toBe(true);
  },
  40_000,
);
