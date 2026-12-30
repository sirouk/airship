import { deepFreeze } from "../../core/freeze";
import type { InferenceProviderDescriptor } from "./contracts";

/** A fixed first hop, not a claim that inference stays on this machine. */
export const LOOPBACK_PROXY = deepFreeze({
  version: 1,
  id: "ccs-cliproxy",
  label: "CCS / CLIProxy",
  protocol: "openai-compatible",
  transportBoundary: "loopback-proxy",
  baseUrl: "http://127.0.0.1:8317/v1/",
  modelsUrl: "http://127.0.0.1:8317/v1/models",
  oauth: {
    state: "not-documented",
    detail: "Airship does not handle upstream sign-in for this gateway.",
  },
  authMethods: [{
    id: "cliproxy-gateway-key",
    kind: "api-key",
    label: "Gateway key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "dangerous-user-opt-in",
    warning: "The gateway receives the key and can forward prompts and files to remote providers.",
  }],
  capabilities: ["invoke", "models:list"],
} satisfies InferenceProviderDescriptor);
