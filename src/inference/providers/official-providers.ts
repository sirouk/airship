import { deepFreeze } from "../../core/freeze";
import type {
  InferenceProviderDescriptor,
} from "./contracts";

const BROWSER_DIRECT_API_KEY_WARNING = "This screen uses a browser-direct API key. It remains in this tab and is sent to the configured provider endpoint.";

/**
 * Provider declarations intentionally contain no model list. Models are
 * connection-scoped runtime data acquired from each provider's own directory.
 */
export const OPENAI_PROVIDER = provider({
  version: 1,
  id: "openai",
  label: "OpenAI",
  protocol: "openai-responses",
  transportBoundary: "provider-tls",
  baseUrl: "https://api.openai.com/v1/",
  modelsUrl: "https://api.openai.com/v1/models",
  oauth: {
    state: "configuration-required",
    detail: "OpenAI API keys use separate billing. ChatGPT plan sign-in is a separate local connection.",
  },
  authMethods: [{
    id: "openai-api-key",
    kind: "api-key",
    label: "OpenAI API key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "dangerous-user-opt-in",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://developers.openai.com/api/reference/overview/",
});

export const ANTHROPIC_PROVIDER = provider({
  version: 1,
  id: "anthropic",
  label: "Anthropic",
  protocol: "anthropic-messages",
  transportBoundary: "provider-tls",
  baseUrl: "https://api.anthropic.com/v1/",
  modelsUrl: "https://api.anthropic.com/v1/models",
  oauth: {
    // The optional extension bridge is separate from this API-key route. This
    // descriptor does not configure a public-PKCE registration for the page.
    state: "first-party-only",
    detail: "Claude subscriptions are for Anthropic’s own apps. Airship requires an Anthropic API key.",
  },
  authMethods: [{
    id: "anthropic-api-key",
    kind: "api-key",
    label: "Anthropic API key",
    header: { name: "x-api-key", scheme: "raw" },
    browserUse: "dangerous-user-opt-in",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://platform.claude.com/docs/en/api/",
});

export const XAI_PROVIDER = provider({
  version: 1,
  id: "xai",
  label: "xAI",
  protocol: "openai-responses",
  transportBoundary: "provider-tls",
  baseUrl: "https://api.x.ai/v1/",
  modelsUrl: "https://api.x.ai/v1/language-models",
  oauth: {
    // The optional device flow does not match this public-PKCE field, so this
    // descriptor does not configure OAuth for the page.
    state: "not-documented",
    detail: "Airship has no approved third-party Grok subscription login. Use an xAI API key.",
  },
  authMethods: [{
    id: "xai-api-key",
    kind: "api-key",
    label: "xAI API key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "direct-contract-unpublished",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://docs.x.ai/developers/rest-api-reference/inference",
});

export const CHUTES_PROVIDER = provider({
  version: 1,
  id: "chutes",
  label: "Chutes",
  contentEncryption: "chutes-e2ee-v1",
  protocol: "openai-compatible",
  transportBoundary: "provider-tls",
  baseUrl: "https://llm.chutes.ai/v1/",
  modelsUrl: "https://llm.chutes.ai/v1/models",
  oauth: {
    state: "configuration-required",
    detail: "Chutes sign-in requires the local OAuth preview. Hosted builds use a key.",
  },
  authMethods: [{
    id: "chutes-api-key",
    kind: "api-key",
    label: "Chutes API key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "direct-contract-unpublished",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }, {
    id: "chutes-local",
    kind: "oauth-loopback-pkce",
    label: "Sign in to Chutes",
    browserUse: "loopback-only",
    scopes: ["profile", "chutes:invoke"],
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://chutes.ai/",
});

export const VENICE_PROVIDER = provider({
  version: 1,
  id: "venice",
  label: "Venice E2EE",
  protocol: "openai-compatible",
  contentEncryption: "venice-e2ee-v1",
  transportBoundary: "provider-tls",
  baseUrl: "https://api.venice.ai/api/v1/",
  modelsUrl: "https://api.venice.ai/api/v1/models?type=text",
  oauth: {
    state: "not-documented",
    detail: "Use a Venice API key. Only models with end-to-end encryption are listed.",
  },
  authMethods: [{
    id: "venice-api-key",
    kind: "api-key",
    label: "Venice API key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "dangerous-user-opt-in",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://docs.venice.ai/",
});

export const PHALA_PROVIDER = provider({
  version: 1,
  id: "phala",
  label: "Phala",
  protocol: "openai-compatible",
  contentEncryption: "phala-ohttp-v3",
  transportBoundary: "provider-tls",
  baseUrl: "https://inference.phala.com/v1/",
  modelsUrl: "https://inference.phala.com/v1/models",
  oauth: {
    state: "not-documented",
    detail: "Use a Phala API key. The model directory is public and does not check the key.",
  },
  authMethods: [{
    id: "phala-api-key",
    kind: "api-key",
    label: "Phala API key",
    header: { name: "Authorization", scheme: "bearer" },
    browserUse: "dangerous-user-opt-in",
    warning: BROWSER_DIRECT_API_KEY_WARNING,
  }],
  capabilities: ["invoke", "models:list"],
  documentationUrl: "https://docs.phala.com/phala-cloud/confidential-ai/confidential-model/api-reference/overview",
});

export const OFFICIAL_CLOUD_PROVIDERS = deepFreeze([
  OPENAI_PROVIDER,
  ANTHROPIC_PROVIDER,
  XAI_PROVIDER,
  CHUTES_PROVIDER,
  VENICE_PROVIDER,
  PHALA_PROVIDER,
]) as readonly InferenceProviderDescriptor[];

function provider(value: InferenceProviderDescriptor): InferenceProviderDescriptor {
  return deepFreeze(value) as InferenceProviderDescriptor;
}

