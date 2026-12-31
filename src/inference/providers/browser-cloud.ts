import { isRecord } from "../../core/records";
import type {
  CanonicalMessage,
  InferenceEvent,
  InferenceRequest,
  InferenceTransport,
  JsonValue,
  ToolCall,
  ToolDefinition,
} from "../../core/contracts";
import {
  MAX_MODEL_CONTEXT_WINDOW_TOKENS,
  MAX_MODEL_OUTPUT_TOKENS,
  type ApiKeyAuthMethod,
  type InferenceAuthMethod,
  type InferenceModelDescriptor,
  type InferenceProviderDescriptor,
  type ModelCapability,
  type ModelCapabilityEvidence,
} from "./contracts";
import { buildOpenAiPayload, OpenAiStreamAssembler } from "../openai-wire/chat";
import { OpenAiWireError } from "../openai-wire/errors";
import { BoundedSseParser, type SseMessage } from "../openai-wire/sse";
import { abortable } from "../abortable";
import { ChatGPTRenewalError, type InferenceConnectionRegistry } from "./connection-registry";
import { LOOPBACK_PROXY } from "./loopback-proxy";
import type { prepareVeniceRequest, VeniceEvidence } from "./venice-e2ee";
import type { createPhalaChannel, PhalaAudit, PhalaEvidence } from "./phala-e2ee";
import type { ChutesChecks, ChutesEvidence, ReadEvidence, sealChutesRequest } from "./chutes-e2ee";
import { ExtensionBridgeClient, pageExtensionBridge } from "../bridge/client";
import {
  ANTHROPIC_OAUTH_INFERENCE_HEADERS,
  BRIDGE_PROVIDER_IDS,
  ExtensionBridgeError,
  type BridgeProviderId,
} from "../bridge/protocol";

export type ProviderApiKeyGetter = () => string | Promise<string>;
export type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type EncryptionEvidence = VeniceEvidence | ChutesEvidence | PhalaEvidence;
export type PhalaAuditCheck = (signal: AbortSignal) => Promise<PhalaAudit>;

/**
 * What a transport actually borrowed for one request. The kind decides the
 * route: API keys keep the direct browser path they have always used, while an
 * OAuth token for a provider that refuses browser-shaped requests can only
 * leave through the extension bridge.
 */
type LeasedCredential = Readonly<{
  kind: "api-key" | "oauth-access-token";
  value: string;
}>;

type SelectedConnectionAuth = Readonly<{
  providerId: string;
  authMethodId: string;
  authKind: InferenceAuthMethod["kind"];
}>;

export type BrowserCloudTransportOptions = Readonly<{
  connectionId: string;
  gatewayTextOnly?: boolean;
  /** Shared only between discovery and promotion of this connection. */
  phala?: { channel?: ReturnType<typeof createPhalaChannel> };
  /** Connection-local route IDs only. Fabric publishes them with the validated model roster. */
  chuteCatalog?: {
    routes: ReadonlyMap<string, string>;
    stage?(models: readonly InferenceModelDescriptor[], publish: () => void): void;
  };
  /** Credential generation this transport and its model directory are bound to. */
  connectionGeneration: number;
  /** Compatibility hook. Prefer `connections` so custody stays centralized. */
  getApiKey?: ProviderApiKeyGetter;
  /** Page-memory authority; the transport borrows the key only per request. */
  connections?: InferenceConnectionRegistry;
  fetch?: ProviderFetch;
  totalTimeoutMs?: number;
  maxJsonBytes?: number;
  maxErrorBytes?: number;
  maxSseEventChars?: number;
  maxToolCalls?: number;
  maxToolArgumentChars?: number;
  maxOutputTokens?: number;
  /**
   * Per-model output ceiling for providers that require an explicit one.
   *
   * A transport is constructed once per connection, before any model has been
   * selected, so a single `maxOutputTokens` cannot express a per-model limit.
   * Return `undefined` when nothing has been declared for that model; the
   * connection-wide default then applies.
   */
  maxOutputTokensForModel?: (modelId: string) => number | undefined;
  onEncryptionEvidence?: (evidence: EncryptionEvidence, audit?: PhalaAuditCheck) => void;
  /**
   * Page-side extension bridge for OAuth-token routes.
   *
   * Left unset, the page's own client is used when this runtime has a window to
   * relay through — holding a client is not a claim that an extension exists,
   * which only the live handshake can answer. Pass `null` to state that no
   * bridge may be used at all, which is what proves the honest `unavailable`
   * path.
   */
  bridge?: ExtensionBridgeClient | null;
  now?: () => number;
}>;

export type ProviderTransportErrorCode =
  | "cancelled"
  | "timeout"
  | "network-or-cors"
  | "http"
  | "invalid-content-type"
  | "response-too-large"
  | "invalid-response"
  | "stream-truncated"
  | "stream-interrupted"
  | "setup-interrupted"
  | "chutes-verification-limit"
  | "chutes-discovery-limit"
  | "chutes-inference-limit"
  | "phala-refused"
  | "tool-call-invalid"
  | "encryption-failed"
  /** No extension answered, or it will not carry this provider. Never a network verdict. */
  | "bridge-unavailable"
  /** The bridge exists and declined this exchange. */
  | "bridge-refused"
  /** The bridge answered with something the wire contract rejects. */
  | "bridge-protocol";

export class ProviderTransportError extends Error {
  /**
   * The provider's own `Retry-After`, verbatim, when it sent one *and* let this
   * origin read it. `Retry-After` is not CORS-safelisted, so a provider that
   * omits `access-control-expose-headers: retry-after` leaves this undefined
   * even though it sent the header. Nothing is inferred in that case — the
   * turn's retry policy falls back to its own backoff (`core/inference-retry`).
   */
  readonly retryAfter?: string;

  constructor(
    readonly code: ProviderTransportErrorCode,
    message: string,
    readonly status?: number,
    options: { cause?: unknown; retryAfter?: string } = {},
  ) {
    super(message, options);
    this.name = "ProviderTransportError";
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
  }
}

const PROVIDER_TRANSPORT_MESSAGES: Readonly<
  Record<ProviderTransportErrorCode, string>
> = Object.freeze({
  cancelled: "Inference provider request was cancelled.",
  timeout: "The provider timed out. Check the connection and review any work already done before retrying.",
  "network-or-cors": "Inference provider request failed before a response was accepted.",
  http: "Inference provider rejected the request.",
  "chutes-verification-limit": "Chutes limited hardware verification (HTTP 429). This request was not sent to the model. Try again later.",
  "chutes-discovery-limit": "Chutes limited endpoint discovery (HTTP 429). This request was not sent to the model. Try again later.",
  "chutes-inference-limit": "Chutes declined encrypted inference (HTTP 429). Check usage or retry later.",
  "phala-refused": "Phala rejected the encrypted request. Check the key and usage before retrying.",
  "invalid-content-type": "Inference provider returned an unsupported response type.",
  "response-too-large": "Inference provider response exceeded a client limit.",
  "invalid-response": "Inference provider returned an invalid streaming response.",
  "stream-truncated": "The reply ended early and is incomplete. Review any work already done before retrying.",
  "stream-interrupted": "The connection dropped before the reply finished. Reconnect and review any work already done before retrying.",
  "setup-interrupted": "Provider setup was interrupted. No prompt was sent on this attempt. Check the connection and try again.",
  "tool-call-invalid": "The provider returned an incomplete or invalid tool call. This call was not run.",
  "encryption-failed": "Provider encryption or verification failed. No plaintext fallback was used.",
  "bridge-unavailable": "Inference provider relay is unavailable.",
  "bridge-refused": "Inference provider relay refused the request.",
  "bridge-protocol": "Inference provider relay returned an invalid response.",
});

function providerTransportMessage(
  code: ProviderTransportErrorCode,
  status?: number,
): string {
  if (code === "http" && status !== undefined && status >= 500 && status !== 503) {
    return `The provider returned HTTP ${status}. The outcome is unknown. Check usage and prior work before retrying.`;
  }
  return code === "http" && status !== undefined
    ? `Inference provider rejected the request with HTTP ${status}.`
    : PROVIDER_TRANSPORT_MESSAGES[code];
}

/**
 * Construct the only provider failure shape allowed to escape a stream or a
 * credential lease. Messages are fixed, status is numeric, Retry-After is
 * syntax-checked, and the untrusted cause is deliberately not retained.
 */
function publicProviderTransportError(
  error: ProviderTransportError,
  credential?: string,
): ProviderTransportError {
  const status = Number.isInteger(error.status)
    && error.status! >= 100
    && error.status! <= 599
    ? error.status
    : undefined;
  const retryAfter = safeRetryAfter(error.retryAfter);
  const exposeRetryAfter = retryAfter !== undefined
    && (credential === undefined || !retryAfter.includes(credential));
  return new ProviderTransportError(
    error.code,
    providerTransportMessage(error.code, status),
    status,
    exposeRetryAfter ? { retryAfter } : {},
  );
}

function providerStreamingFailure(error: unknown): Error {
  if (error instanceof ChatGPTRenewalError) return new ChatGPTRenewalError(error.expired);
  if (error instanceof ProviderTransportError) {
    if (error.code === "network-or-cors") {
      return new ProviderTransportError(error.code,
        "No reply arrived. The provider may have received the request. Check the connection and provider usage before retrying.");
    }
    return publicProviderTransportError(error);
  }
  if (error instanceof OpenAiWireError) {
    const mapped = chatWireFailure(error);
    if (mapped instanceof ProviderTransportError) return mapped;
  }
  // Request construction and operator declarations fail before provider bytes
  // are consumed. Keep those local TypeErrors useful, but clone them without a
  // cause or custom fields so they cannot act as an error-data side channel.
  if (error instanceof TypeError) {
    return new TypeError(boundedLocalFailureMessage(error.message));
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new ProviderTransportError(
      "cancelled",
      providerTransportMessage("cancelled"),
    );
  }
  return new ProviderTransportError(
    "invalid-response",
    providerTransportMessage("invalid-response"),
  );
}

function credentialLeaseFailure(error: unknown, credential: string): Error {
  if (error instanceof ProviderTransportError) {
    return publicProviderTransportError(error, credential);
  }
  if (!(error instanceof Error)) {
    return new ProviderTransportError(
      "invalid-response",
      providerTransportMessage("invalid-response"),
    );
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new ProviderTransportError(
      "cancelled",
      providerTransportMessage("cancelled"),
    );
  }
  // Local configuration TypeErrors remain useful, but clone them without
  // custom fields/cause/stack and replace any exact leased secret with a fixed
  // sentence before the registry callback returns.
  const safeMessage = error.message.includes(credential)
    ? "Inference provider request failed inside the credential boundary."
    : boundedLocalFailureMessage(error.message);
  return error instanceof TypeError
    ? new TypeError(safeMessage)
    : new Error(safeMessage);
}

function boundedLocalFailureMessage(value: string): string {
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean) return "Inference provider request failed.";
  return clean.length <= 256 ? clean : `${clean.slice(0, 255)}…`;
}

function safeRetryAfter(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw || raw.length > 64 || /[\u0000-\u001f\u007f]/u.test(raw)) return undefined;
  if (/^\d{1,9}$/u.test(raw)) return raw;
  return Number.isFinite(Date.parse(raw)) ? raw : undefined;
}

type ResolvedBrowserOptions = Readonly<{
  connectionId: string;
  connectionGeneration: number;
  withCredential: <T>(
    signal: AbortSignal,
    use: (credential: LeasedCredential) => Promise<T>,
  ) => Promise<T>;
  getConnectionAuth?: () => SelectedConnectionAuth;
  bridge?: ExtensionBridgeClient;
  fetch: ProviderFetch;
  totalTimeoutMs: number;
  maxJsonBytes: number;
  maxErrorBytes: number;
  maxSseEventChars: number;
  maxToolCalls: number;
  maxToolArgumentChars: number;
  maxOutputTokens: number;
  maxOutputTokensForModel?: (modelId: string) => number | undefined;
  onEncryptionEvidence?: BrowserCloudTransportOptions["onEncryptionEvidence"];
  now: () => number;
}>;

type CloudProviderDefinition = Readonly<{
  providerId: string;
  displayName: string;
  transportId: string;
  origin: string;
  catalogPath: string;
  /** Where a turn is sent. Derived from `baseUrl`, which is not always the catalog host. */
  invokeUrl: string;
  authMethods: InferenceProviderDescriptor["authMethods"];
  /**
   * Set only where a page genuinely cannot reach the provider with an OAuth
   * token. `https://api.x.ai` sends no `access-control-allow-origin`, so the
   * browser discards the reply even though the request is sent; OpenAI's token
   * host answers `*`, so its OAuth path stays direct and needs no extension.
   */
  oauthBridgeProvider?: BridgeProviderId;
}>;

/**
 * One admission check for all three browser-cloud wires: a remote boundary and
 * the exact wire this transport speaks.
 */
function assertRemoteWire(provider: InferenceProviderDescriptor, wire: InferenceProviderDescriptor["protocol"][]): void {
  if (provider.transportBoundary !== "provider-tls") {
    throw new TypeError(`${provider.label} is not a remote browser-cloud provider.`);
  }
  if (!wire.includes(provider.protocol)) {
    throw new TypeError(`${provider.label} does not use the ${wire[0]} wire.`);
  }
}

/**
 * The Responses wire, described by whichever provider declares it.
 *
 * `OPENAI` and `XAI` used to be hand-written constants selected by a
 * `switch (provider.id)`, which meant three provider IDs were the only ones the
 * canonical seam could serve: a user descriptor declaring `openai-responses`
 * was accepted by `normalizeProvider` and then refused here. Every field below
 * already exists in the descriptor, so the transport reads it instead of
 * knowing it, and the seam dispatches on protocol.
 *
 * The OAuth bridge stays a reviewed fact of the extension protocol rather than
 * a claim a descriptor can make about itself: `BRIDGE_PROVIDER_IDS` is the
 * Companion's own compiled-in destination allowlist.
 */
export function responsesDefinitionFromDescriptor(
  provider: InferenceProviderDescriptor,
): CloudProviderDefinition {
  assertRemoteWire(provider, ["openai-responses"]);
  const baseUrl = directoryUrl(provider.baseUrl);
  const catalog = new URL(provider.modelsUrl ?? new URL("models", baseUrl).toString());
  const bridged = BRIDGE_PROVIDER_IDS.find((candidate: BridgeProviderId) => candidate === provider.id);
  return Object.freeze({
    providerId: provider.id,
    displayName: provider.label,
    transportId: `${transportToken(provider.id)}-responses-v1`,
    origin: catalog.origin,
    catalogPath: `${catalog.pathname}${catalog.search}`,
    // A directory host and an inference host are two facts. Deriving the turn
    // URL from the catalog origin sent a descriptor whose `baseUrl` differs
    // from its `modelsUrl` to the wrong host entirely.
    invokeUrl: new URL("responses", baseUrl).toString(),
    authMethods: provider.authMethods,
    ...(bridged ? { oauthBridgeProvider: bridged } : {}),
  });
}

const DEFAULTS = Object.freeze({
  totalTimeoutMs: 300_000,
  maxJsonBytes: 4 * 1024 * 1024,
  maxErrorBytes: 16 * 1024,
  maxSseEventChars: 4 * 1024 * 1024,
  maxToolCalls: 128,
  maxToolArgumentChars: 4 * 1024 * 1024,
  /*
   * Anthropic requires `max_tokens` on every Messages request, and this
   * transport is bound to a connection rather than to a model, so one number
   * has to stand in before any model is chosen.
   *
   * This is deliberately NOT a claimed ceiling — Anthropic's directory
   * publishes no per-model limit and Airship refuses to infer one from a model
   * name. It is the output budget a turn asks for when nothing better is
   * known, and it is generous on purpose: a budget below a model's real limit
   * quietly shortens every reply, whereas a budget above it is refused, per
   * Anthropic's published Messages contract, with a 400 that states the real
   * limit. `AnthropicBrowserTransport` adopts that stated limit and retries
   * once, so an over-ask self-corrects while an under-ask would not.
   */
  maxOutputTokens: 64_000,
});

/** Distinct models one Anthropic connection may remember a stated ceiling for. */
const MAX_OBSERVED_OUTPUT_CEILINGS = 256;

/** Any provider whose descriptor declares the OpenAI Responses wire. */
export class ResponsesBrowserTransport implements InferenceTransport {
  readonly id: string;
  readonly posture = "plaintext-remote" as const;
  private readonly delegate: OpenAiResponsesBrowserTransport;

  constructor(provider: InferenceProviderDescriptor, options: BrowserCloudTransportOptions) {
    const definition = responsesDefinitionFromDescriptor(provider);
    this.delegate = new OpenAiResponsesBrowserTransport(definition, options);
    this.id = definition.transportId;
  }

  listModels(signal?: AbortSignal): Promise<readonly InferenceModelDescriptor[]> {
    return this.delegate.listModels(signal);
  }

  stream(request: InferenceRequest, signal: AbortSignal): AsyncIterable<InferenceEvent> {
    return this.delegate.stream(request, signal);
  }
}

/**
 * An OpenAI-compatible chat-completions cloud service the page reaches
 * directly with a bearer API key.
 *
 * This is the generic cloud lane: nothing in the class is specific to one
 * vendor beyond the exact URLs the descriptor names, so any future
 * OpenAI-compatible host is one descriptor away rather than one transport
 * away. It shares the wire helpers (`openai-wire/`) with the browser-local
 * loopback transport, so both lanes parse the same protocol with the same
 * bounds.
 */
export type ChatCompletionsProviderDefinition = Readonly<{
  providerId: string;
  displayName: string;
  transportId: string;
  modelsUrl: string;
  chatUrl: string;
  contentEncryption?: InferenceProviderDescriptor["contentEncryption"];
  oauth: InferenceProviderDescriptor["oauth"];
  authMethods: InferenceProviderDescriptor["authMethods"];
}>;

function chatCompletionsDefinitionFromDescriptor(
  provider: InferenceProviderDescriptor,
): ChatCompletionsProviderDefinition {
  if (provider !== LOOPBACK_PROXY) assertRemoteWire(provider, ["openai-compatible", "openai-chat-completions"]);
  const baseUrl = directoryUrl(provider.baseUrl);
  return Object.freeze({
    providerId: provider.id,
    displayName: provider.label,
    transportId: provider.contentEncryption ?? `${transportToken(provider.id)}-openai-compatible-v1`,
    contentEncryption: provider.contentEncryption,
    modelsUrl: provider.modelsUrl ?? new URL("models", baseUrl).toString(),
    chatUrl: new URL("chat/completions", baseUrl).toString(),
    oauth: provider.oauth,
    authMethods: provider.authMethods,
  });
}

function isApiKeyAuthMethod(method: InferenceAuthMethod): method is ApiKeyAuthMethod {
  return method.kind === "api-key";
}

/** Anything that declares how its provider takes an API key. */
type ApiKeyDeclaringDefinition = Readonly<{
  displayName: string;
  authMethods: InferenceProviderDescriptor["authMethods"];
}>;

function onlyApiKeyAuthMethod(provider: ApiKeyDeclaringDefinition): ApiKeyAuthMethod {
  const methods = provider.authMethods.filter(isApiKeyAuthMethod);
  if (methods.length !== 1) {
    throw new TypeError(
      `${provider.displayName} use with getApiKey() requires exactly one registered API-key auth method.`,
    );
  }
  return methods[0]!;
}

function apiKeyHeaders(method: ApiKeyAuthMethod, credential: string): Readonly<Record<string, string>> {
  return Object.freeze({
    [method.header.name]: method.header.scheme === "bearer" ? `Bearer ${credential}` : credential,
  });
}

function openAiCompatibleAuthHeaders(
  provider: ChatCompletionsProviderDefinition,
  options: ResolvedBrowserOptions,
  credential: LeasedCredential,
): Readonly<Record<string, string>> {
  const selected = options.getConnectionAuth?.();
  if (provider.providerId === LOOPBACK_PROXY.id && (
    selected?.providerId !== LOOPBACK_PROXY.id || credential.kind !== "api-key"
    || provider.modelsUrl !== LOOPBACK_PROXY.modelsUrl
    || provider.chatUrl !== LOOPBACK_PROXY.baseUrl + "chat/completions"
  )) {
    throw new TypeError("CCS / CLIProxy requires its own gateway key and fixed endpoints.");
  }
  if (!selected) {
    if (credential.kind !== "api-key") {
      throw new TypeError(`${provider.displayName} getApiKey() cannot supply an OAuth access token.`);
    }
    return apiKeyHeaders(onlyApiKeyAuthMethod(provider), credential.value);
  }
  const method = provider.authMethods.find((candidate) => candidate.id === selected.authMethodId);
  if (!method || method.kind !== selected.authKind) {
    throw new TypeError(
      `${provider.displayName} connection metadata names an unavailable authentication method.`,
    );
  }
  if (credential.kind === "oauth-access-token") {
    if (selected.authKind === "oauth-loopback-pkce" && provider.providerId === "chutes"
      && selected.providerId === "chutes" && provider.contentEncryption === "chutes-e2ee-v1"
      && provider.modelsUrl === "https://llm.chutes.ai/v1/models") {
      return Object.freeze({ authorization: `Bearer ${credential.value}` });
    }
    if (selected.authKind !== "oauth-public-pkce") {
      throw new TypeError(
        `${provider.displayName} connection metadata is incompatible with an OAuth access token.`,
      );
    }
    if (
      provider.oauth.state !== "configured-public-pkce"
      || provider.oauth.authMethodId !== selected.authMethodId
    ) {
      throw new TypeError(
        `${provider.displayName} connection metadata requires configured reviewed OAuth metadata.`,
      );
    }
    return Object.freeze({ authorization: `Bearer ${credential.value}` });
  }
  if (selected.authKind !== "api-key" || method.kind !== "api-key") {
    throw new TypeError(
      `${provider.displayName} connection metadata is incompatible with an API-key credential.`,
    );
  }
  return apiKeyHeaders(method, credential.value);
}

export class OpenAiCompatibleBrowserTransport implements InferenceTransport {
  readonly id: string;
  get posture() { return this.delegate.posture; }
  private readonly delegate: OpenAiChatCompletionsBrowserTransport;

  constructor(
    provider: InferenceProviderDescriptor,
    options: BrowserCloudTransportOptions,
  ) {
    this.delegate = new OpenAiChatCompletionsBrowserTransport(
      chatCompletionsDefinitionFromDescriptor(provider),
      options,
    );
    this.id = this.delegate.id;
  }

  listModels(signal?: AbortSignal): Promise<readonly InferenceModelDescriptor[]> {
    return this.delegate.listModels(signal);
  }

  prepareEndpoint(model: string, signal: AbortSignal) {
    return this.delegate.prepareEndpoint(model, signal);
  }

  disposeChecks() {
    this.delegate.disposeChecks();
  }

  stream(request: InferenceRequest, signal: AbortSignal, onSetup?: (status: string) => void): AsyncIterable<InferenceEvent> {
    return this.delegate.stream(request, signal, onSetup);
  }
}

export class OpenAiChatCompletionsBrowserTransport implements InferenceTransport {
  private readonly chuteCatalog: NonNullable<BrowserCloudTransportOptions["chuteCatalog"]>;
  private get chuteIds() { return this.chuteCatalog.routes; }
  private checks?: ChutesChecks;
  private readonly phala?: BrowserCloudTransportOptions["phala"];
  private discoveryOrder = 0;
  private readonly preparing = new Set<string>();
  private readonly textOnly: boolean;
  readonly id: string;
  get posture() {
    return this.provider.contentEncryption ? "encrypted-unattested" as const : "plaintext-remote" as const;
  }
  private readonly options: ResolvedBrowserOptions;

  constructor(
    private readonly provider: ChatCompletionsProviderDefinition,
    options: BrowserCloudTransportOptions,
  ) {
    this.textOnly = provider.providerId === LOOPBACK_PROXY.id && options.gatewayTextOnly === true;
    this.chuteCatalog = options.chuteCatalog ?? { routes: new Map() };
    this.id = this.textOnly ? `${provider.transportId}-text` : provider.transportId;
    const resolved = resolveOptions(options);
    if (provider.contentEncryption === "phala-ohttp-v3") {
      const phala = this.phala = options.phala ?? {};
      // Both the public catalog and the authenticated POST must use OHTTP.
      // Only the verifier gets the underlying fetch, never as a fallback.
      this.options = {
        ...resolved,
        fetch: async (input, init) => {
          try {
            const { createPhalaChannel } = await import("./phala-e2ee");
            init?.signal?.throwIfAborted();
            const channel = phala.channel ??= createPhalaChannel(resolved.fetch);
            return await channel.fetch(input, init);
          } catch {
            throw new ProviderTransportError("encryption-failed", init?.method === "GET"
              ? "Phala gateway check failed. Check your connection and Airship updates. No API key was sent."
              : providerTransportMessage("encryption-failed"));
          }
        },
      };
    } else this.options = resolved;
  }

  private readonly readProviderJson: ReadEvidence = async (url, authorized, signal) => {
    const response = authorized ? await this.request(url, { method: "GET" }, signal, false)
      : await sendProviderRequest({
        url, init: { method: "GET" }, headers: {}, streaming: false,
        options: this.options, displayName: this.provider.displayName, signal,
      });
    if (!response.ok) {
      discardBody(response);
      const message = this.provider.contentEncryption === "venice-e2ee-v1" ? "Attestation rejected."
        : this.phala ? "Phala catalog unavailable." : "TEE policy unavailable.";
      throw new ProviderTransportError("http", message, response.status, retryAfterOption(response));
    }
    return readJson(response, this.options.maxJsonBytes, this.provider.displayName, signal);
  };

  private async discover(id: string, signal: AbortSignal) {
    const order = ++this.discoveryOrder;
    const directory = await this.readProviderJson("https://api.chutes.ai/e2e/instances/" + encodeURIComponent(id), true, signal);
    return { order, directory };
  }

  // This is a GET-only hint. No prompt, stored nonce, or "last reply" evidence.
  // A foreground send always reads its own directory before joining a check.
  async prepareEndpoint(model: string, signal: AbortSignal) {
    const id = this.chuteIds.get(model);
    if (!id || this.provider.contentEncryption !== "chutes-e2ee-v1" || this.preparing.has(id)
      || (this.checks && !this.checks.shouldPrepare(id))) return;
    this.preparing.add(id);
    const lifetime = new RequestLifetime(signal, Math.min(this.options.totalTimeoutMs, 60_000));
    try {
      const [directory, { ChutesChecks, SupersededCheck }] = await Promise.all([
        this.discover(id, lifetime.signal), import("./chutes-e2ee"),
      ]);
      lifetime.signal.throwIfAborted();
      if (this.chuteIds.get(model) !== id) return;
      const checks = this.checks ??= new ChutesChecks();
      if (checks.shouldPrepare(id)) {
        try { await checks.select(id, directory, this.readProviderJson, lifetime.signal, undefined, true); }
        catch (error) { if (!(error instanceof SupersededCheck)) throw error; }
      }
    } finally {
      lifetime.dispose();
      this.preparing.delete(id);
    }
  }

  disposeChecks() {
    this.checks?.dispose();
  }

  async listModels(
    parentSignal: AbortSignal = new AbortController().signal,
  ): Promise<readonly InferenceModelDescriptor[]> {
    const timeout = this.options.totalTimeoutMs;
    const lifetime = new RequestLifetime(parentSignal, this.phala ? Math.min(timeout, 30_000) : timeout);
    try {
      const payload = await this.readProviderJson(this.provider.modelsUrl, !this.phala, lifetime.signal);
      const observedAt = new Date(this.options.now()).toISOString();
      const sourceUrl = this.provider.providerId === LOOPBACK_PROXY.id ? undefined : this.provider.modelsUrl;
      const chuteIds = new Map<string, string>();
      const models = Object.freeze(
        catalogRecords(payload).slice(0, 2_048).flatMap((record) => {
          const id = boundedString(record.id, 512);
          if (!id) return [];
          if (this.phala && (record.is_tee !== true
            || !stringArray(record.supported_endpoints)?.includes("/v1/chat/completions"))) return [];
          if (this.provider.contentEncryption === "chutes-e2ee-v1") {
            const route = record.chute_id;
            if (typeof route !== "string" || !/^[a-z0-9_-]{1,128}$/iu.test(route) || record.confidential_compute === false) return [];
            chuteIds.set(id, route);
          }
          const encrypted = this.provider.contentEncryption === "venice-e2ee-v1";
          const spec = isRecord(record.model_spec) ? record.model_spec : {};
          const features = isRecord(spec.capabilities) ? spec.capabilities : {};
          if (encrypted && (!/^e2ee-[a-zA-Z0-9._-]+$/u.test(id) || record.type !== "text"
            || spec.offline === true || features.supportsE2EE !== true || features.supportsTeeAttestation !== true
            || !stringArray(features.e2eeProtocols)?.includes("v1"))) return [];
          return [
            directoryModel(this.options, this.provider.providerId, observedAt, sourceUrl, {
              id,
              label: id,
              capabilities: this.textOnly ? Object.freeze({
                "tool-calling": { state: "unsupported", source: "manual", observedAt } as const,
                "image-input": { state: "unsupported", source: "manual", observedAt } as const,
              }) : encrypted ? Object.freeze({
                "text-input": capabilityEvidence(true, observedAt),
                "text-output": capabilityEvidence(true, observedAt),
                "tool-calling": capabilityEvidence(false, observedAt),
                "image-input": capabilityEvidence(false, observedAt),
                ...(typeof features.supportsReasoning === "boolean"
                  ? { reasoning: capabilityEvidence(features.supportsReasoning, observedAt) } : {}),
              }) : chatDirectoryCapabilities(record, observedAt),
              ...directoryTokenLimits(encrypted ? {
                context_length: spec.availableContextTokens ?? record.context_length,
                max_output_length: spec.maxCompletionTokens,
              } : record),
            }),
          ];
        }),
      );
      lifetime.signal.throwIfAborted();
      if (this.provider.contentEncryption === "chutes-e2ee-v1") {
        const catalog = this.chuteCatalog;
        if (catalog.stage) catalog.stage(models, () => { catalog.routes = chuteIds; });
        else catalog.routes = chuteIds;
      }
      return models;
    } finally {
      lifetime.dispose();
    }
  }

  async *stream(
    request: InferenceRequest,
    parentSignal: AbortSignal,
    onSetup?: (status: string) => void,
  ): AsyncIterable<InferenceEvent> {
    const lifetime = new RequestLifetime(parentSignal, this.options.totalTimeoutMs);
    let encrypted: Awaited<ReturnType<typeof prepareVeniceRequest>> | undefined;
    let chutes: Awaited<ReturnType<typeof sealChutesRequest>> | undefined;
    let preparing = Boolean(this.provider.contentEncryption);
    let setupStage = "Provider setup";
    let chutesCheckFailure: ProviderTransportError | undefined;
    try {
      if (this.textOnly) {
        if (request.messages.some((message) => message.images?.length || message.toolCalls?.length || message.role === "tool")) {
          throw new TypeError("This gateway connection accepts text only. Start a new text conversation.");
        }
        request = { ...request, tools: [] };
      }
      if (this.provider.contentEncryption === "chutes-e2ee-v1") {
        // Standalone transports discover on demand. Fabric connections have a committed roster.
        if (!this.chuteCatalog.stage && !this.chuteIds.has(request.model)) await this.listModels(lifetime.signal);
        const id = this.chuteIds.get(request.model);
        if (!id) throw new ProviderTransportError("encryption-failed", "No encrypted route for model.");
        setupStage = "Chutes endpoint discovery";
        onSetup?.("Connecting to encrypted endpoint");
        const [directory, { sealChutesRequest, ChutesChecks, ChutesCheckError, EvidenceLimit, SupersededCheck }] = await Promise.all([
          this.discover(id, lifetime.signal),
          abortable(lifetime.signal, () => import("./chutes-e2ee")),
        ]);
        const checks = this.checks ??= new ChutesChecks();
        setupStage = "Chutes endpoint verification";
        try {
          chutes = await abortable(lifetime.signal, () => sealChutesRequest(directory, request.model, id, JSON.stringify(buildOpenAiPayload(request)), lifetime.signal,
            this.readProviderJson, checks, onSetup));
          onSetup?.("Encrypted exchange");
        } catch (error) {
          if (lifetime.signal.aborted) throw normalizedAbort(lifetime.signal);
          if (error instanceof EvidenceLimit) {
            throw new ProviderTransportError("chutes-verification-limit", "Verification limited.", 429);
          }
          if (error instanceof SupersededCheck) {
            throw new ProviderTransportError("setup-interrupted", "Chutes endpoint changed. No prompt was sent on this attempt.");
          }
          // Only the checker's fixed stage labels can become public setup text.
          if (error instanceof ChutesCheckError) {
            chutesCheckFailure = new ProviderTransportError(
              error.stage === "missing report" ? "setup-interrupted" : "encryption-failed", error.message,
            );
          }
          throw error;
        }
      } else if (this.phala) {
        onSetup?.("Verifying Phala gateway");
      } else if (this.provider.contentEncryption === "venice-e2ee-v1") {
        try {
          const { prepareVeniceRequest } = await abortable(lifetime.signal, () => import("./venice-e2ee"));
          lifetime.signal.throwIfAborted();
          encrypted = await abortable(lifetime.signal, () => prepareVeniceRequest(request,
            (url) => this.readProviderJson(url, false, lifetime.signal), lifetime.signal));
        } catch (error) {
          if (lifetime.signal.aborted) throw normalizedAbort(lifetime.signal);
          if (error instanceof ProviderTransportError) throw error;
          throw new ProviderTransportError("encryption-failed", "Encryption failed.");
        }
      } else if (request.model.startsWith("e2ee-") && new URL(this.provider.chatUrl).hostname === "api.venice.ai") {
        throw new TypeError("Select the Venice E2EE preset to use encrypted models.");
      }
      preparing = false;
      const response = await this.request(
        chutes ? "https://api.chutes.ai/e2e/invoke" : this.provider.chatUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream", ...encrypted?.headers, ...chutes?.headers },
          body: chutes?.body ?? encrypted?.body ?? JSON.stringify(buildOpenAiPayload(request)),
        },
        lifetime.signal,
        true,
      );
      requireEventStream(response, this.provider.displayName);
      const assembler = new OpenAiStreamAssembler({
        maxToolCalls: this.options.maxToolCalls,
        maxToolArgumentsChars: this.options.maxToolArgumentChars,
      });
      let sawDone = false;
      let decryptedEvents = 0;
      const outer = parseSse(
        response,
        lifetime.signal,
        this.options.maxSseEventChars,
        this.provider.displayName,
      );
      const limit = this.options.maxSseEventChars;
      const messages = chutes ? chutes.open(outer, new BoundedSseParser(limit), limit) : outer;
      for await (const message of messages) {
        if (sawDone || chatStreamReportedFailure(message)) {
          throw new ProviderTransportError(
            "invalid-response",
            "Inference provider returned an invalid streaming response.",
          );
        }
        if (message.data.trim() === "[DONE]") {
          sawDone = true;
          // The last OHTTP frame authenticates EOF after the SSE marker.
          if (this.phala) continue;
          break;
        }
        if (this.phala) decryptedEvents++;
        let data = message.data;
        if (encrypted) {
          try {
            data = await encrypted.decryptFrame(data);
          } catch {
            throw new ProviderTransportError("encryption-failed", "Decryption failed.");
          }
          lifetime.signal.throwIfAborted();
        }
        yield* this.consume(assembler, data);
      }
      lifetime.signal.throwIfAborted();
      if (!assembler.hasFinishReason || (this.provider.contentEncryption && !sawDone)) {
        throw new ProviderTransportError(
          "stream-truncated",
          `${this.provider.displayName} ended its response before a completion marker.`,
        );
      }
      const final = this.finalize(assembler);
      if (this.textOnly && final.toolCalls.length) {
        throw new ProviderTransportError("tool-call-invalid", "A text-only gateway cannot invoke tools.");
      }
      const evidence = chutes?.evidence() ?? encrypted?.evidence()
        ?? this.phala?.channel!.evidence(response, request.model, decryptedEvents);
      if (evidence) {
        try {
          if ("composeHash" in evidence) {
            this.options.onEncryptionEvidence?.(evidence, (signal) => this.auditPhala(evidence, signal));
          } else this.options.onEncryptionEvidence?.(evidence);
        }
        catch { /* A display observer cannot reject an authenticated answer. */ }
      }
      for (const call of final.toolCalls) yield { type: "tool-call", call };
      yield {
        type: "completed", finishReason: final.finishReason,
        ...(evidence && this.provider.contentEncryption
          ? { endpoint: { ...evidence, protocol: this.provider.contentEncryption } } : {}),
      };
    } catch (error) {
      if (lifetime.signal.aborted) throw providerStreamingFailure(normalizedAbort(lifetime.signal));
      if (chutesCheckFailure) throw chutesCheckFailure;
      if (this.phala) {
        // A failed sealed request may have run, even with an HTTP refusal.
        if (!(error instanceof ProviderTransportError)) {
          throw new ProviderTransportError("encryption-failed", providerTransportMessage("encryption-failed"));
        }
        if (error.code === "http") {
          throw new ProviderTransportError("phala-refused", providerTransportMessage("phala-refused"), error.status);
        }
      }
      if (preparing && this.provider.contentEncryption === "chutes-e2ee-v1"
        && (!(error instanceof ProviderTransportError) || error.code === "encryption-failed")) {
        throw new ProviderTransportError("encryption-failed",
          "Chutes could not prepare the encrypted request. No prompt was sent on this attempt.");
      }
      if (this.provider.contentEncryption === "chutes-e2ee-v1"
        && error instanceof ProviderTransportError && error.code === "http" && error.status === 429) {
        const code = preparing ? "chutes-discovery-limit" : "chutes-inference-limit";
        throw new ProviderTransportError(code, providerTransportMessage(code), 429, { retryAfter: error.retryAfter });
      }
      if (preparing && error instanceof ProviderTransportError && (error.code === "network-or-cors"
        || error.code === "stream-interrupted" || (error.code === "http" && (error.status ?? 0) >= 500))) {
        const cause = error.status ? "HTTP " + error.status
          : error.code === "stream-interrupted" ? "incomplete response" : "network or browser access";
        throw new ProviderTransportError("setup-interrupted",
          setupStage + " interrupted (" + cause + "). No prompt was sent on this attempt.",
          error.status, { retryAfter: error.retryAfter });
      }
      if (chutes && !(error instanceof ProviderTransportError) && !(error instanceof OpenAiWireError)) {
        throw new ProviderTransportError("encryption-failed", "Chutes stream decryption failed.");
      }
      throw providerStreamingFailure(error);
    } finally {
      chutes?.dispose();
      encrypted?.dispose();
      lifetime.dispose();
    }
  }

  // The callback keeps a public observation, never the credential or a response body.
  private auditPhala(evidence: PhalaEvidence, signal: AbortSignal) {
    return this.options.withCredential(signal, ({ value }) =>
      abortable(signal, () => this.phala!.channel!.audit(evidence, "Bearer " + value, signal))
        .catch(() => {
          signal.throwIfAborted();
          throw new Error("Phala serving receipt could not be verified.");
        }));
  }

  /** One frame through the shared assembler, re-spoken in this family's codes. */
  private consume(assembler: OpenAiStreamAssembler, data: string): InferenceEvent[] {
    try {
      return assembler.consume(data);
    } catch (error) {
      throw chatWireFailure(error);
    }
  }

  private finalize(assembler: OpenAiStreamAssembler): ReturnType<OpenAiStreamAssembler["finalize"]> {
    try {
      return assembler.finalize();
    } catch (error) {
      throw chatWireFailure(error);
    }
  }

  private async request(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    streaming: boolean,
  ): Promise<Response> {
    return this.options.withCredential(signal, async (credential) => {
      /*
       * This lane stays direct-browser for both API keys and OAuth, but the
       * header contract comes from the selected provider metadata rather than
       * from a hard-coded bearer assumption.
       */
      const headers = {
        ...objectHeaders(init.headers),
        ...openAiCompatibleAuthHeaders(this.provider, this.options, credential),
      };
      const response = await sendProviderRequest({
        options: this.options,
        displayName: this.provider.displayName,
        url,
        init,
        headers,
        signal,
        streaming,
      });
      if (!response.ok) {
        discardBody(response);
        throw new ProviderTransportError(
          "http",
          `${this.provider.displayName} rejected the request with HTTP ${response.status}.`,
          response.status,
          retryAfterOption(response),
        );
      }
      return response;
    });
  }
}

class OpenAiResponsesBrowserTransport implements InferenceTransport {
  readonly id: string;
  readonly posture = "plaintext-remote" as const;
  private readonly options: ResolvedBrowserOptions;

  constructor(
    private readonly provider: CloudProviderDefinition,
    options: BrowserCloudTransportOptions,
  ) {
    this.id = provider.transportId;
    this.options = resolveOptions(options);
  }

  async listModels(
    parentSignal: AbortSignal = new AbortController().signal,
  ): Promise<readonly InferenceModelDescriptor[]> {
    const lifetime = new RequestLifetime(parentSignal, this.options.totalTimeoutMs);
    try {
      const sourceUrl = `${this.provider.origin}${this.provider.catalogPath}`;
      const response = await this.request(sourceUrl, { method: "GET" }, lifetime.signal, false);
      const payload = await readJson(response, this.options.maxJsonBytes, this.provider.displayName, lifetime.signal);
      const observedAt = new Date(this.options.now()).toISOString();
      /*
       * A model directory publishes its array under `data` (OpenAI) or `models`
       * (xAI). Reading whichever key this payload carries is a fact about the
       * response, and it replaced a `providerId === "xai"` test that no other
       * provider could ever satisfy.
       */
      const plan = this.provider.providerId === "chatgpt-plan";
      const records = catalogRecords(payload);
      return Object.freeze(
        records.slice(0, 2_048).flatMap((record) => {
          if (plan && record.visibility !== "list") return [];
          const id = boundedString(plan ? record.slug : record.id, 512);
          if (!id) return [];
          // Modality arrays are evidence when the record carries them and
          // absent when it does not, which is what the OpenAI lane always
          // produced from records that never publish them.
          const capabilities = modalityCapabilities(record, observedAt);
          return [
            directoryModel(this.options, this.provider.providerId, observedAt, sourceUrl, {
              id,
              label: plan ? boundedString(record.display_name, 512) || id : id,
              capabilities,
            }),
          ];
        }),
      );
    } finally {
      lifetime.dispose();
    }
  }

  async *stream(
    request: InferenceRequest,
    parentSignal: AbortSignal,
  ): AsyncIterable<InferenceEvent> {
    const lifetime = new RequestLifetime(parentSignal, this.options.totalTimeoutMs);
    let completed = false;
    try {
      const response = await this.request(
        this.provider.invokeUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(buildResponsesPayload(request)),
        },
        lifetime.signal,
        true,
      );
      requireEventStream(response, this.provider.displayName);
      const assembler = new ResponsesStreamAssembler(this.options);
      for await (const message of parseSse(
        response,
        lifetime.signal,
        this.options.maxSseEventChars,
        this.provider.displayName,
      )) {
        for (const event of assembler.consume(message)) {
          if (event.type === "completed") completed = true;
          yield event;
        }
        if (completed) break;
      }
      if (!completed) {
        throw new ProviderTransportError(
          "stream-truncated",
          `${this.provider.displayName} ended its response before a terminal event.`,
        );
      }
    } catch (error) {
      throw providerStreamingFailure(error);
    } finally {
      lifetime.dispose();
    }
  }

  private async request(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    streaming: boolean,
  ): Promise<Response> {
    return this.options.withCredential(signal, async (credential) => {
      /*
       * An OAuth token is a bearer token by definition, and it cannot travel
       * the direct path at all — the browser discards a reply that carries no
       * CORS grant — so it goes through the bridge or the request honestly
       * fails as unavailable. An API key is presented the way the descriptor
       * says its provider takes one; this lane used to assume every provider
       * on this wire wanted `authorization: Bearer`, which is true of the two
       * that shipped and of nobody else by contract.
       */
      const headers = {
        ...objectHeaders(init.headers),
        ...(credential.kind === "oauth-access-token"
          ? { authorization: `Bearer ${credential.value}` }
          : apiKeyHeaders(onlyApiKeyAuthMethod(this.provider), credential.value)),
      };
      const response = await sendProviderRequest({
        options: this.options,
        displayName: this.provider.displayName,
        bridgeProvider: credential.kind === "oauth-access-token"
          ? this.provider.oauthBridgeProvider
          : undefined,
        url,
        init,
        headers,
        signal,
        streaming,
      });
      if (!response.ok) {
        discardBody(response);
        throw new ProviderTransportError(
          "http",
          `${this.provider.displayName} rejected the request with HTTP ${response.status}.`,
          response.status,
          retryAfterOption(response),
        );
      }
      return response;
    });
  }
}

/**
 * The Messages wire, described by whichever provider declares it. The origin,
 * catalog and message endpoints come from the descriptor rather than from three
 * literals that only Anthropic's own ID could reach.
 */
export type MessagesProviderDefinition = Readonly<{
  providerId: string;
  displayName: string;
  transportId: string;
  modelsUrl: string;
  messagesUrl: string;
  authMethods: InferenceProviderDescriptor["authMethods"];
  oauthBridgeProvider?: BridgeProviderId;
}>;

export function messagesDefinitionFromDescriptor(
  provider: InferenceProviderDescriptor,
): MessagesProviderDefinition {
  assertRemoteWire(provider, ["anthropic-messages"]);
  const baseUrl = directoryUrl(provider.baseUrl);
  const bridged = BRIDGE_PROVIDER_IDS.find((candidate: BridgeProviderId) => candidate === provider.id);
  return Object.freeze({
    providerId: provider.id,
    displayName: provider.label,
    transportId: `${transportToken(provider.id)}-messages-v1`,
    modelsUrl: provider.modelsUrl ?? new URL("models", baseUrl).toString(),
    messagesUrl: new URL("messages", baseUrl).toString(),
    authMethods: provider.authMethods,
    ...(bridged ? { oauthBridgeProvider: bridged } : {}),
  });
}

export class AnthropicBrowserTransport implements InferenceTransport {
  readonly id: string;
  readonly posture = "plaintext-remote" as const;
  private readonly options: ResolvedBrowserOptions;
  /**
   * Per-model output ceilings Anthropic itself stated while refusing a
   * request, keyed by model ID.
   *
   * This is the only per-model ceiling Airship can obtain without a person
   * asserting one, so it is remembered for the life of the connection rather
   * than re-earned on every turn. It is deliberately not written back into the
   * model catalog: that row's `source` describes the directory listing that
   * produced its ID and label, and a request refusal is not that listing.
   */
  private readonly observedOutputCeilings = new Map<string, number>();

  private readonly provider: MessagesProviderDefinition;

  constructor(provider: InferenceProviderDescriptor, options: BrowserCloudTransportOptions) {
    this.provider = messagesDefinitionFromDescriptor(provider);
    this.id = this.provider.transportId;
    this.options = resolveOptions(options);
  }

  async listModels(
    parentSignal: AbortSignal = new AbortController().signal,
  ): Promise<readonly InferenceModelDescriptor[]> {
    const lifetime = new RequestLifetime(parentSignal, this.options.totalTimeoutMs);
    try {
      const records: Record<string, unknown>[] = [];
      let afterId: string | undefined;
      for (let page = 0; page < 16 && records.length < 2_048; page += 1) {
        const url = new URL(this.provider.modelsUrl);
        url.searchParams.set("limit", "100");
        if (afterId) url.searchParams.set("after_id", afterId);
        const response = await this.request(url.toString(), { method: "GET" }, lifetime.signal, {});
        const payload = await readJson(response, this.options.maxJsonBytes, "Anthropic", lifetime.signal);
        const pageRecords = catalogRecords(payload);
        records.push(...pageRecords);
        if (!isRecord(payload) || payload.has_more !== true) break;
        afterId = boundedString(payload.last_id, 512);
        if (!afterId || pageRecords.length === 0) {
          throw new ProviderTransportError(
            "invalid-response",
            "Anthropic returned a non-progressing model catalog page.",
          );
        }
      }
      if (records.length > 2_048) {
        throw new ProviderTransportError(
          "response-too-large",
          "Anthropic returned more model records than the client accepts.",
        );
      }
      const observedAt = new Date(this.options.now()).toISOString();
      return Object.freeze(
        records.flatMap((record) => {
          const id = boundedString(record.id, 512);
          if (!id) return [];
          return [
            directoryModel(this.options, this.provider.providerId, observedAt, this.provider.modelsUrl, {
              id,
              label: boundedString(record.display_name, 160) ?? id,
              capabilities: Object.freeze({}),
            }),
          ];
        }),
      );
    } finally {
      lifetime.dispose();
    }
  }

  async *stream(
    request: InferenceRequest,
    parentSignal: AbortSignal,
  ): AsyncIterable<InferenceEvent> {
    const lifetime = new RequestLifetime(parentSignal, this.options.totalTimeoutMs);
    let completed = false;
    try {
      const response = await this.openMessages(request, lifetime.signal);
      requireEventStream(response, "Anthropic");
      const assembler = new AnthropicStreamAssembler(this.options);
      for await (const message of parseSse(
        response,
        lifetime.signal,
        this.options.maxSseEventChars,
        "Anthropic",
      )) {
        for (const event of assembler.consume(message)) {
          if (event.type === "completed") completed = true;
          yield event;
        }
        if (completed) break;
      }
      if (!completed) {
        throw new ProviderTransportError(
          "stream-truncated",
          "Anthropic ended its response before message_stop.",
        );
      }
    } catch (error) {
      throw providerStreamingFailure(error);
    } finally {
      lifetime.dispose();
    }
  }

  /**
   * Open the Messages stream, allowing at most one corrected re-send.
   *
   * The first send carries whatever ceiling Airship currently holds for this
   * model. Only when Anthropic refuses it by naming the model's own limit is a
   * second sent, and that second carries a number the vendor itself supplied —
   * so a second refusal is a real failure and is raised untouched. There is no
   * third attempt and no fallback to a number nobody chose.
   *
   * An operator declaration outranks an observed ceiling, so a declared model
   * would re-send the identical number and be refused identically. That send
   * is skipped: the operator's number is authoritative and its refusal is
   * theirs to see, not something to quietly correct.
   */
  private async openMessages(
    request: InferenceRequest,
    signal: AbortSignal,
  ): Promise<Response> {
    const first = await this.sendMessages(request, signal);
    if (first.kind === "response") return first.response;
    if (this.options.maxOutputTokensForModel?.(request.model) !== undefined) throw first.error;
    /*
     * One connection is not expected to exercise anywhere near this many
     * models, but the map is fed by request traffic, so it gets a ceiling like
     * every other input. Past it the oldest entry is dropped; the only cost of
     * dropping one is a single re-learning round trip.
     */
    if (this.observedOutputCeilings.size >= MAX_OBSERVED_OUTPUT_CEILINGS) {
      const oldest = this.observedOutputCeilings.keys().next();
      if (!oldest.done) this.observedOutputCeilings.delete(oldest.value);
    }
    this.observedOutputCeilings.set(request.model, first.statedCeiling);
    const second = await this.sendMessages(request, signal);
    if (second.kind === "response") return second.response;
    throw second.error;
  }

  private async sendMessages(
    request: InferenceRequest,
    signal: AbortSignal,
  ): Promise<AnthropicMessagesAttempt> {
    const maxOutputTokens = resolveRequestOutputTokens(
      this.options,
      request.model,
      this.observedOutputCeilings,
    );
    const refusal: { body: string | undefined } = { body: undefined };
    try {
      const response = await this.request(
        this.provider.messagesUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(buildAnthropicPayload(request, maxOutputTokens)),
        },
        signal,
        {
          streaming: true,
          captureErrorBody: (body) => {
            refusal.body = body;
          },
        },
      );
      return { kind: "response", response };
    } catch (error) {
      if (!(error instanceof ProviderTransportError) || error.status !== 400 || !refusal.body) {
        throw error;
      }
      const statedCeiling = anthropicStatedOutputCeiling(refusal.body, maxOutputTokens);
      if (statedCeiling === undefined) throw error;
      return { kind: "ceiling-refused", statedCeiling, error };
    }
  }

  private async request(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    options: Readonly<{ streaming?: boolean; captureErrorBody?: (body: string) => void }>,
  ): Promise<Response> {
    return this.options.withCredential(signal, async (credential) => {
      const oauth = credential.kind === "oauth-access-token";
      const headers = oauth
        ? {
            ...objectHeaders(init.headers),
            authorization: `Bearer ${credential.value}`,
            "anthropic-version": "2023-06-01",
            /*
             * The CLI fingerprint. Anthropic serves the OAuth inference path to
             * Claude Code, and `user-agent` is a forbidden header name in
             * JavaScript, so this set exists only because the bridge sets it —
             * which is exactly why the OAuth route has no direct fallback.
             */
            ...ANTHROPIC_OAUTH_INFERENCE_HEADERS,
          }
        : {
            ...objectHeaders(init.headers),
            // The header the descriptor declares, not the one this lane used to
            // assume every Messages provider wanted.
            ...apiKeyHeaders(onlyApiKeyAuthMethod(this.provider), credential.value),
            "anthropic-version": "2023-06-01",
            // Anthropic requires an explicit acknowledgement for direct browser
            // API use. Airship still treats this as a user-opted compatibility path.
            "anthropic-dangerous-direct-browser-access": "true",
          };
      const response = await sendProviderRequest({
        options: this.options,
        displayName: this.provider.displayName,
        bridgeProvider: oauth ? this.provider.oauthBridgeProvider : undefined,
        url,
        init,
        headers,
        signal,
        streaming: options.streaming === true,
      });
      const captureErrorBody = options.captureErrorBody;
      if (!response.ok) {
        /*
         * The refusal body is read only when a caller asked to inspect it, and
         * even then it never reaches the thrown error: the caller sees the
         * status plus Airship's own sentence, exactly as before.
         */
        if (captureErrorBody) {
          captureErrorBody(await readErrorBody(response, this.options.maxErrorBytes, signal));
        } else {
          discardBody(response);
        }
        throw new ProviderTransportError(
          "http",
          `Anthropic rejected the request with HTTP ${response.status}.`,
          response.status,
          retryAfterOption(response),
        );
      }
      return response;
    });
  }
}

/** One Messages send: either a stream, or a refusal that named the real ceiling. */
type AnthropicMessagesAttempt =
  | Readonly<{ kind: "response"; response: Response }>
  | Readonly<{ kind: "ceiling-refused"; statedCeiling: number; error: ProviderTransportError }>;


class ResponsesStreamAssembler {
  private readonly toolCalls = new Map<string, { id: string; name: string; argumentsJson: string }>();
  private sawTerminal = false;

  constructor(private readonly options: ResolvedBrowserOptions) {}

  consume(message: SseMessage): InferenceEvent[] {
    if (message.data.trim() === "[DONE]") return [];
    if (this.sawTerminal) {
      throw new ProviderTransportError("invalid-response", "Provider sent data after a terminal event.");
    }
    const payload = parseRecord(message.data, "Responses stream event");
    const type = boundedString(payload.type, 128) ?? message.event;
    if (type === "error" || type === "response.failed" || type === "response.cancelled") {
      throw new ProviderTransportError("invalid-response", "Provider returned a streaming error.");
    }
    if (type === "response.output_text.delta") {
      return typeof payload.delta === "string" && payload.delta
        ? [{ type: "text-delta", text: payload.delta }]
        : [];
    }
    if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
      // Same phase signal as before, now with the text the provider let the
      // person read: the reasoning-delta is the transcript's record, the
      // progress frame is only the live indicator.
      return typeof payload.delta === "string" && payload.delta
        ? [{ type: "progress", phase: "reasoning" }, { type: "reasoning-delta", text: payload.delta }]
        : [{ type: "progress", phase: "reasoning" }];
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = isRecord(payload.item) ? payload.item : undefined;
      if (item?.type === "function_call") this.captureToolItem(item, type.endsWith(".done"));
      return [];
    }
    if (type === "response.function_call_arguments.delta") {
      const id = toolIdentity(payload);
      const tool = this.requireTool(id);
      if (typeof payload.delta === "string") {
        tool.argumentsJson += payload.delta;
        this.checkArguments(tool);
      }
      return [];
    }
    if (type === "response.completed" || type === "response.incomplete") {
      this.sawTerminal = true;
      const response = isRecord(payload.response) ? payload.response : payload;
      if ((response.status != null && response.status !== type.slice("response.".length)) || response.error != null) {
        throw new ProviderTransportError("invalid-response", "Conflicting provider response status.");
      }
      if (type === "response.incomplete" && this.toolCalls.size > 0) {
        throw new ProviderTransportError("tool-call-invalid", "Incomplete response with pending tools.");
      }
      if (type === "response.incomplete" && (!isRecord(response.incomplete_details)
        || response.incomplete_details.reason !== "max_output_tokens")) {
        throw new ProviderTransportError("stream-truncated", "No output limit was reported.");
      }
      const events: InferenceEvent[] = [];
      const usage = isRecord(response.usage) ? response.usage : undefined;
      const inputTokens = tokenCount(usage?.input_tokens);
      const outputTokens = tokenCount(usage?.output_tokens);
      if (inputTokens !== undefined || outputTokens !== undefined) {
        events.push({ type: "usage", inputTokens, outputTokens });
      }
      const calls = [...this.toolCalls.values()].map((tool) => {
        if (!tool.argumentsJson.trim()) throw new ProviderTransportError("tool-call-invalid", "No function arguments arrived.");
        return parseToolCall(tool);
      });
      events.push(...calls.map((call): InferenceEvent => ({ type: "tool-call", call })));
      events.push({
        type: "completed",
        finishReason:
          type === "response.incomplete" ? "length" : calls.length > 0 ? "tool-calls" : "stop",
      });
      return events;
    }
    return [];
  }

  private captureToolItem(item: Record<string, unknown>, completed: boolean) {
    const id = toolIdentity(item);
    let tool = this.toolCalls.get(id);
    if (!tool) {
      if (this.toolCalls.size >= this.options.maxToolCalls) {
        throw new ProviderTransportError("tool-call-invalid", "Provider returned too many tool calls.");
      }
      tool = {
        id: boundedString(item.call_id, 512) ?? id,
        name: boundedString(item.name, 512) ?? "",
        argumentsJson: "",
      };
      this.toolCalls.set(id, tool);
    }
    if (boundedString(item.name, 512)) tool.name = boundedString(item.name, 512)!;
    if (completed && typeof item.arguments === "string") tool.argumentsJson = item.arguments;
    this.checkArguments(tool);
  }

  private requireTool(id: string) {
    let tool = this.toolCalls.get(id);
    if (!tool) {
      if (this.toolCalls.size >= this.options.maxToolCalls) {
        throw new ProviderTransportError("tool-call-invalid", "Provider returned too many tool calls.");
      }
      tool = { id, name: "", argumentsJson: "" };
      this.toolCalls.set(id, tool);
    }
    return tool;
  }

  private checkArguments(tool: { argumentsJson: string }) {
    if (tool.argumentsJson.length > this.options.maxToolArgumentChars) {
      throw new ProviderTransportError("tool-call-invalid", "Provider tool arguments exceed the client limit.");
    }
  }
}

class AnthropicStreamAssembler {
  private readonly tools = new Map<number, { id: string; name: string; argumentsJson: string }>();
  private stopReason: string | undefined;
  private inputTokens: number | undefined;
  private outputTokens: number | undefined;
  private reportedReasoning = false;
  private sawTerminal = false;

  constructor(private readonly options: ResolvedBrowserOptions) {}

  consume(message: SseMessage): InferenceEvent[] {
    if (this.sawTerminal) {
      throw new ProviderTransportError("invalid-response", "Anthropic sent data after message_stop.");
    }
    const payload = parseRecord(message.data, "Anthropic stream event");
    const type = boundedString(payload.type, 128) ?? message.event;
    if (type === "error") {
      throw new ProviderTransportError("invalid-response", "Anthropic returned a streaming error.");
    }
    if (type === "message_start") {
      const root = isRecord(payload.message) ? payload.message : undefined;
      const usage = isRecord(root?.usage) ? root.usage : undefined;
      this.inputTokens = tokenCount(usage?.input_tokens);
      return [];
    }
    if (type === "content_block_start") {
      const index = streamIndex(payload.index);
      const block = isRecord(payload.content_block) ? payload.content_block : undefined;
      if (block?.type === "tool_use") {
        if (this.tools.size >= this.options.maxToolCalls) {
          throw new ProviderTransportError("tool-call-invalid", "Anthropic returned too many tool calls.");
        }
        const id = boundedString(block.id, 512);
        const name = boundedString(block.name, 512);
        if (!id || !name) {
          throw new ProviderTransportError("tool-call-invalid", "Anthropic tool call has no ID or name.");
        }
        const initial = isJsonValue(block.input) ? JSON.stringify(block.input) : "";
        this.tools.set(index, { id, name, argumentsJson: initial === "{}" ? "" : initial });
      }
      return [];
    }
    if (type === "content_block_delta") {
      const delta = isRecord(payload.delta) ? payload.delta : undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        return [{ type: "text-delta", text: delta.text }];
      }
      if (delta?.type === "thinking_delta") {
        // Anthropic thinking deltas arrive as text on delta.thinking; every
        // chunk after the first used to be dropped on the floor. Report the
        // phase once, carry the content every time.
        const events: InferenceEvent[] = [];
        if (!this.reportedReasoning) {
          this.reportedReasoning = true;
          events.push({ type: "progress", phase: "reasoning" });
        }
        if (typeof delta.thinking === "string" && delta.thinking) {
          events.push({ type: "reasoning-delta", text: delta.thinking });
        }
        return events;
      }
      if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tool = this.tools.get(streamIndex(payload.index));
        if (!tool) {
          throw new ProviderTransportError("tool-call-invalid", "Anthropic streamed arguments before a tool call.");
        }
        tool.argumentsJson += delta.partial_json;
        if (tool.argumentsJson.length > this.options.maxToolArgumentChars) {
          throw new ProviderTransportError("tool-call-invalid", "Anthropic tool arguments exceed the client limit.");
        }
      }
      return [];
    }
    if (type === "message_delta") {
      const delta = isRecord(payload.delta) ? payload.delta : undefined;
      this.stopReason = boundedString(delta?.stop_reason, 128) ?? this.stopReason;
      const usage = isRecord(payload.usage) ? payload.usage : undefined;
      this.outputTokens = tokenCount(usage?.output_tokens) ?? this.outputTokens;
      return [];
    }
    if (type === "message_stop") {
      this.sawTerminal = true;
      if ((this.tools.size > 0) !== (this.stopReason === "tool_use")) {
        throw new ProviderTransportError("tool-call-invalid", "Incomplete tool-use response.");
      }
      const calls = [...this.tools.values()].map(parseToolCall);
      const events: InferenceEvent[] = [];
      if (this.inputTokens !== undefined || this.outputTokens !== undefined) {
        events.push({
          type: "usage",
          inputTokens: this.inputTokens,
          outputTokens: this.outputTokens,
        });
      }
      events.push(...calls.map((call): InferenceEvent => ({ type: "tool-call", call })));
      events.push({
        type: "completed",
        finishReason:
          this.stopReason === "max_tokens"
            ? "length"
            : calls.length > 0 || this.stopReason === "tool_use"
              ? "tool-calls"
              : "stop",
      });
      return events;
    }
    return [];
  }
}

function buildResponsesPayload(request: InferenceRequest): Record<string, unknown> {
  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) input.push(...toResponsesInput(message));
  const tools = request.tools.map(toResponsesTool);
  return {
    model: request.model,
    instructions: request.systemPrompt,
    input,
    stream: true,
    store: false,
    /*
     * `tool_choice` and `parallel_tool_calls` are only meaningful alongside a
     * non-empty `tools` array, and the Responses contract validates a
     * tool-selection field against the declared list — so a request that sends
     * them with `tools: []` is one OpenAI or xAI would be entitled to refuse.
     * Whether either actually refuses it has never been observed here (no
     * vendor key exists in this repository), which is precisely why the whole
     * tool block is omitted rather than left to chance: a valid user turn can
     * be toolless and must not carry a selection for tools it did not declare.
     * This is the same boundary the chat-completions payload builder already
     * enforces (openai-wire/chat.ts).
     */
    ...(tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
  };
}

function toResponsesInput(message: CanonicalMessage): Record<string, unknown>[] {
  if (message.role === "tool") {
    if (!message.toolCallId) {
      throw new ProviderTransportError("invalid-response", "A tool result has no call ID.");
    }
    return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
  }
  const output: Record<string, unknown>[] = [];
  if (message.role === "assistant" && message.toolCalls?.length) {
    if (message.content) output.push({ role: "assistant", content: message.content });
    output.push(
      ...message.toolCalls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      })),
    );
    return output;
  }
  if (message.images?.length) {
    if (message.role !== "user") {
      throw new ProviderTransportError("invalid-response", "Only user messages may contain images.");
    }
    return [{
      role: "user",
      content: [
        { type: "input_text", text: message.content },
        ...message.images.map((image) => ({
          type: "input_image",
          image_url: image.dataUrl,
          detail: "auto",
        })),
      ],
    }];
  }
  return [{ role: message.role, content: message.content }];
}

function toResponsesTool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  };
}

function buildAnthropicPayload(
  request: InferenceRequest,
  maxOutputTokens: number,
): Record<string, unknown> {
  const tools = request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
  return {
    model: request.model,
    system: request.systemPrompt,
    max_tokens: maxOutputTokens,
    messages: request.messages.map(toAnthropicMessage),
    stream: true,
    /*
     * Messages requests validate `tool_choice` against the declared tool list,
     * so a toolless turn must send neither field.
     */
    ...(tools.length ? { tools, tool_choice: { type: "auto" } } : {}),
  };
}

function toAnthropicMessage(message: CanonicalMessage): Record<string, unknown> {
  if (message.role === "tool") {
    if (!message.toolCallId) {
      throw new ProviderTransportError("invalid-response", "A tool result has no call ID.");
    }
    return {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }],
    };
  }
  const content: Record<string, unknown>[] = [];
  if (message.content) content.push({ type: "text", text: message.content });
  if (message.images?.length) {
    if (message.role !== "user") {
      throw new ProviderTransportError("invalid-response", "Only user messages may contain images.");
    }
    content.push(
      ...message.images.map((image) => ({
        type: "image",
        source: anthropicImageSource(image.dataUrl),
      })),
    );
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    content.push(
      ...message.toolCalls.map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: call.arguments,
      })),
    );
  }
  return { role: message.role, content };
}

function anthropicImageSource(dataUrl: string): Record<string, unknown> {
  const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(dataUrl);
  if (!match) {
    throw new ProviderTransportError("invalid-response", "Anthropic image input has an unsupported data URL.");
  }
  return { type: "base64", media_type: match[1], data: match[2] };
}

function modalityCapabilities(
  record: Record<string, unknown>,
  observedAt: string,
): Readonly<Partial<Record<ModelCapability, ModelCapabilityEvidence>>> {
  const input = stringArray(record.input_modalities);
  const output = stringArray(record.output_modalities);
  const capabilities: Partial<Record<ModelCapability, ModelCapabilityEvidence>> = {};
  if (input) {
    capabilities["text-input"] = capabilityEvidence(input.includes("text"), observedAt);
    capabilities["image-input"] = capabilityEvidence(input.includes("image"), observedAt);
    capabilities["audio-input"] = capabilityEvidence(input.includes("audio"), observedAt);
  }
  if (output) {
    capabilities["text-output"] = capabilityEvidence(output.includes("text"), observedAt);
    capabilities["audio-output"] = capabilityEvidence(output.includes("audio"), observedAt);
  }
  return Object.freeze(capabilities);
}

/**
 * Capability evidence from an OpenAI-compatible model directory that publishes
 * modality and feature arrays alongside the ids (Chutes' llm.chutes.ai does;
 * plain OpenAI does not). Absent fields stay unknown rather than guessed, so a
 * bare `{ id }` record produces the same empty evidence the OpenAI lane emits.
 */
function chatDirectoryCapabilities(
  record: Record<string, unknown>,
  observedAt: string,
): Readonly<Partial<Record<ModelCapability, ModelCapabilityEvidence>>> {
  const capabilities: Partial<Record<ModelCapability, ModelCapabilityEvidence>> = {};
  const input = stringArray(record.input_modalities);
  const output = stringArray(record.output_modalities);
  const features = stringArray(record.supported_features);
  if (input) {
    capabilities["text-input"] = capabilityEvidence(input.includes("text"), observedAt);
    capabilities["image-input"] = capabilityEvidence(input.includes("image"), observedAt);
    capabilities["audio-input"] = capabilityEvidence(input.includes("audio"), observedAt);
  }
  if (output) {
    capabilities["text-output"] = capabilityEvidence(output.includes("text"), observedAt);
    capabilities["audio-output"] = capabilityEvidence(output.includes("audio"), observedAt);
  }
  if (features) {
    capabilities["tool-calling"] = capabilityEvidence(features.includes("tools"), observedAt);
    capabilities["reasoning"] = capabilityEvidence(features.includes("reasoning"), observedAt);
    capabilities["structured-output"] = capabilityEvidence(
      features.includes("structured_outputs"),
      observedAt,
    );
  }
  return Object.freeze(capabilities);
}

/**
 * Directory-published token limits, adopted only as exact safe integers under
 * the same ceilings the model catalog validates against. vLLM-style
 * directories publish `context_length`/`max_model_len` and
 * `max_output_length`; a directory that omits them leaves both fields absent
 * rather than defaulted, exactly like the OpenAI and Anthropic lanes.
 */
function directoryTokenLimits(
  record: Record<string, unknown>,
): Readonly<{ contextWindowTokens?: number; maxOutputTokens?: number }> {
  const context = directoryTokenLimit(record.context_length)
    ?? directoryTokenLimit(record.max_model_len);
  const output = directoryTokenLimit(record.max_output_length);
  return Object.freeze({
    ...(context !== undefined && context <= MAX_MODEL_CONTEXT_WINDOW_TOKENS
      ? { contextWindowTokens: context }
      : {}),
    ...(output !== undefined && output <= MAX_MODEL_OUTPUT_TOKENS
      ? { maxOutputTokens: output }
      : {}),
  });
}

function directoryTokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

/**
 * The provider's own diagnosis inside an HTTP-200 stream, which would
 * otherwise fall through the assembler and surface as a framing complaint.
 * The text is untrusted output placed in front of a person, so control
 * characters go and the length is bounded.
 */
function chatStreamReportedFailure(message: SseMessage): boolean {
  const payload = message.data.trim();
  if (message.event === "error") return true;
  if (payload === "[DONE]" || !payload.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) && parsed.error !== undefined;
  } catch {
    // Not JSON: the assembler owns the fixed framing verdict on it.
    return false;
  }
}

/** Re-speak shared-wire parse verdicts without provider bytes or identifiers. */
function chatWireFailure(error: unknown): unknown {
  if (!(error instanceof OpenAiWireError)) return error;
  const code = error.code === "sse-truncated" ? "stream-truncated" as const
    : error.code === "tool-call-invalid"
    ? "tool-call-invalid" as const
    : error.code === "sse-limit"
      ? "response-too-large" as const
      : "invalid-response" as const;
  return new ProviderTransportError(code, providerTransportMessage(code));
}

function directoryModel(
  options: ResolvedBrowserOptions,
  providerId: string,
  observedAt: string,
  sourceUrl: string | undefined,
  model: Pick<InferenceModelDescriptor, "id" | "label" | "capabilities" | "contextWindowTokens" | "maxOutputTokens">,
): InferenceModelDescriptor {
  return Object.freeze({
    version: 1 as const,
    connectionId: options.connectionId,
    connectionGeneration: options.connectionGeneration,
    providerId,
    ...model,
    availability: Object.freeze({ state: "unknown" as const, source: "provider-directory" as const, observedAt }),
    source: Object.freeze({ kind: "provider-directory" as const, observedAt, ...(sourceUrl ? { sourceUrl } : {}) }),
  });
}

function capabilityEvidence(
  supported: boolean,
  observedAt: string,
): ModelCapabilityEvidence {
  return Object.freeze({
    state: supported ? "supported" : "unsupported",
    source: "provider-directory",
    observedAt,
  });
}

/**
 * Precedence for one request's `max_tokens`: an operator declaration, then a
 * ceiling the vendor stated while refusing an earlier send, then the
 * connection-wide budget.
 *
 * A declaration wins outright even when it exceeds an observed ceiling — the
 * operator's number is authoritative and its refusal is theirs to see. A
 * resolver that answers with something other than a usable token count is a
 * configuration defect, so it fails the request instead of quietly falling
 * back to a number the operator did not choose. Its bound is the same
 * `MAX_MODEL_OUTPUT_TOKENS` the model catalog validates against, so no
 * declaration can be accepted there and rejected here.
 */
function resolveRequestOutputTokens(
  options: ResolvedBrowserOptions,
  modelId: string,
  observedCeilings: ReadonlyMap<string, number>,
): number {
  const declared = options.maxOutputTokensForModel?.(modelId);
  if (declared === undefined) return observedCeilings.get(modelId) ?? options.maxOutputTokens;
  if (!Number.isSafeInteger(declared) || declared < 1 || declared > MAX_MODEL_OUTPUT_TOKENS) {
    throw new TypeError(`The declared maximum output for model ${modelId} is invalid.`);
  }
  return declared;
}

/**
 * Recover the model's own output ceiling from an Anthropic refusal, or nothing.
 *
 * Anthropic's published Messages contract answers an over-large `max_tokens`
 * with a 400 `invalid_request_error` whose message states the model's limit,
 * in the shape `max_tokens: <asked> > <limit>, which is the maximum allowed
 * number of output tokens for <model>`. No such response has been observed in
 * this repository — no Anthropic key exists here — so the match is deliberately
 * narrow, and anything that does not match returns `undefined`, leaving the
 * original refusal to propagate. Checked: the error envelope and its
 * `invalid_request_error` type, the bounded message length, the
 * `max_tokens: <asked> > <limit>` prefix, the literal
 * "maximum allowed number of output tokens" clause that must follow it, and
 * `<asked>` being exactly the value this request sent. Deliberately *not*
 * checked: the trailing model name, because Anthropic may echo a resolved alias
 * rather than the id that was requested and this repository has no observation
 * to settle that on. The stated limit must also be strictly below what was
 * asked, which is what makes the single retry terminate.
 */
function directoryUrl(input: string): URL {
  const url = new URL(input);
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return url;
}

/**
 * A transport ID is an identity, so the token it is built from may not be a
 * lossy rendering of one. Folding every unexpected character to `-` made
 * `openai:` and `openai/` collapse onto `openai`, and a legacy session pin that
 * carries only a transport ID would have accepted a descriptor pointing
 * somewhere else entirely. A provider ID that is not already in this alphabet
 * has no transport here.
 */
function transportToken(value: string): string {
  const token = value.toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(token)) {
    throw new TypeError(`Provider ID ${JSON.stringify(value)} is not a transport identifier.`);
  }
  return token;
}

function anthropicStatedOutputCeiling(body: string, requested: number): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  if (parsed.error.type !== "invalid_request_error") return undefined;
  const message = parsed.error.message;
  if (typeof message !== "string" || message.length > 4_096) return undefined;
  // The bounded gap keeps the lazy quantifier linear against the 4 KiB cap
  // above; the published clause sits 16 characters after the limit.
  const stated = /max_tokens:\s*(\d{1,9})\s*>\s*(\d{1,9})\b[\s\S]{0,120}?maximum allowed number of output tokens/u.exec(message);
  if (!stated || Number(stated[1]) !== requested) return undefined;
  const ceiling = Number(stated[2]);
  return Number.isSafeInteger(ceiling) && ceiling >= 1 && ceiling < requested ? ceiling : undefined;
}

function resolveOptions(options: BrowserCloudTransportOptions): ResolvedBrowserOptions {
  if ((typeof options.getApiKey === "function") === (options.connections !== undefined)) {
    throw new TypeError("Provide exactly one page-memory connection registry or API-key getter.");
  }
  const connectionId = requiredString(options.connectionId, "Connection ID", 512);
  const connectionGeneration = positiveInteger(
    options.connectionGeneration,
    "connectionGeneration",
  );
  const withCredential: ResolvedBrowserOptions["withCredential"] = options.connections
    ? async (signal, use) => options.connections!.useCredential(
        connectionId,
        { expectedGeneration: connectionGeneration, signal },
        async (leased) => {
          if (leased.kind === "local-none") {
            throw new TypeError(
              `Inference connection ${connectionId} does not contain a cloud credential.`,
            );
          }
          const credential = Object.freeze({ kind: leased.kind, value: leased.value });
          try {
            return await use(credential);
          } catch (error) {
            // The exact string exists only inside this registry callback. Any
            // provider/fetch error is rebuilt here before the lease ends.
            throw credentialLeaseFailure(error, credential.value);
          }
        },
      )
    : async (signal, use) => {
        const credential = Object.freeze({
          kind: "api-key" as const,
          value: await resolveApiKey(options.getApiKey!, signal),
        });
        try {
          return await use(credential);
        } catch (error) {
          throw credentialLeaseFailure(error, credential.value);
        }
      };
  const getConnectionAuth: ResolvedBrowserOptions["getConnectionAuth"] = options.connections
    ? () => {
        const metadata = options.connections!.require(connectionId);
        return Object.freeze({
          authMethodId: metadata.authMethodId,
          authKind: metadata.authKind,
          providerId: metadata.providerId,
        });
      }
    : undefined;
  if (!globalThis.fetch && !options.fetch) throw new TypeError("Fetch is unavailable.");
  /*
   * `undefined` means "use whatever relay this page has"; `null` means "no
   * bridge may be used". Neither is a claim about an installed extension —
   * only the live handshake inside the client answers that.
   */
  const bridge = options.bridge === undefined
    ? pageExtensionBridge()
    : options.bridge ?? undefined;
  return Object.freeze({
    connectionId,
    connectionGeneration,
    withCredential,
    ...(getConnectionAuth ? { getConnectionAuth } : {}),
    ...(bridge ? { bridge } : {}),
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    totalTimeoutMs: positiveInteger(options.totalTimeoutMs ?? DEFAULTS.totalTimeoutMs, "totalTimeoutMs"),
    maxJsonBytes: positiveInteger(options.maxJsonBytes ?? DEFAULTS.maxJsonBytes, "maxJsonBytes"),
    maxErrorBytes: positiveInteger(options.maxErrorBytes ?? DEFAULTS.maxErrorBytes, "maxErrorBytes"),
    maxSseEventChars: positiveInteger(
      options.maxSseEventChars ?? DEFAULTS.maxSseEventChars,
      "maxSseEventChars",
    ),
    maxToolCalls: positiveInteger(options.maxToolCalls ?? DEFAULTS.maxToolCalls, "maxToolCalls"),
    maxToolArgumentChars: positiveInteger(
      options.maxToolArgumentChars ?? DEFAULTS.maxToolArgumentChars,
      "maxToolArgumentChars",
    ),
    maxOutputTokens: positiveInteger(
      options.maxOutputTokens ?? DEFAULTS.maxOutputTokens,
      "maxOutputTokens",
    ),
    ...(options.maxOutputTokensForModel
      ? { maxOutputTokensForModel: options.maxOutputTokensForModel }
      : {}),
    ...(options.onEncryptionEvidence ? { onEncryptionEvidence: options.onEncryptionEvidence } : {}),
    now: options.now ?? Date.now,
  });
}

class RequestLifetime {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timeout: ReturnType<typeof setTimeout>;
  private readonly abortFromParent: () => void;
  private readonly parent: AbortSignal;

  constructor(parent: AbortSignal, timeoutMs: number) {
    this.parent = parent;
    this.signal = this.controller.signal;
    this.abortFromParent = () =>
      this.controller.abort(parent.reason ?? new DOMException("Inference cancelled.", "AbortError"));
    if (parent.aborted) this.abortFromParent();
    else parent.addEventListener("abort", this.abortFromParent, { once: true });
    this.timeout = setTimeout(
      () => this.controller.abort(new ProviderTransportError("timeout", "Provider request timed out.")),
      timeoutMs,
    );
  }

  dispose() {
    clearTimeout(this.timeout);
    this.parent.removeEventListener("abort", this.abortFromParent);
  }
}

async function resolveApiKey(getter: ProviderApiKeyGetter, signal: AbortSignal): Promise<string> {
  try {
    const key = await abortable(signal, async () => getter());
    return requiredString(key, "Provider API key", 16 * 1024);
  } catch (error) {
    if (signal.aborted) throw normalizedAbort(signal);
    throw error;
  }
}

type ProviderSend = Readonly<{
  options: ResolvedBrowserOptions;
  displayName: string;
  /** Present only when this exact request must leave through the extension. */
  bridgeProvider?: BridgeProviderId;
  url: string;
  init: RequestInit;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
  streaming: boolean;
}>;

/**
 * The one place a request chooses its route.
 *
 * Without `bridgeProvider` this is byte-for-byte the direct browser fetch
 * Airship has always issued, including every API-key path. With it, the
 * request is one a page cannot make at all, so there is deliberately no
 * fallback to the direct path: an absent bridge is reported as `unavailable`
 * with its cause named, never as a network failure and never silently.
 */
async function sendProviderRequest(request: ProviderSend): Promise<Response> {
  if (!request.bridgeProvider) {
    try {
      return await abortable(request.signal, () => request.options.fetch(request.url, {
        ...request.init,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: request.signal,
        headers: { ...request.headers },
      }));
    } catch (error) {
      throw normalizeFetchFailure(error, request.signal, request.displayName);
    }
  }
  const bridge = request.options.bridge;
  if (!bridge) {
    throw new ProviderTransportError(
      "bridge-unavailable",
      `${request.displayName} OAuth requests cannot be made from a page and require the Airship browser extension. This page has no extension bridge relay, so the OAuth route is unavailable; the API-key route is unaffected.`,
    );
  }
  const method = request.init.method === "POST" ? "POST" : "GET";
  if (request.init.body !== undefined && request.init.body !== null
    && typeof request.init.body !== "string") {
    throw new TypeError("A bridged provider request body must be a string.");
  }
  try {
    return await bridge.fetch({
      provider: request.bridgeProvider,
      url: request.url,
      method,
      headers: request.headers,
      ...(typeof request.init.body === "string" ? { body: request.init.body } : {}),
      stream: request.streaming,
      signal: request.signal,
    });
  } catch (error) {
    throw normalizeBridgeFailure(error, request.displayName, request.signal);
  }
}

/**
 * Map a bridge failure onto this transport's vocabulary without ever letting it
 * read as a network verdict: "no extension answered" is a different fact from
 * "the provider could not be reached", and conflating them would tell an
 * operator to debug their network.
 */
function normalizeBridgeFailure(
  error: unknown,
  provider: string,
  signal?: AbortSignal,
): ProviderTransportError {
  if (error instanceof ProviderTransportError) return error;
  if (!(error instanceof ExtensionBridgeError)) {
    if (signal?.aborted) return normalizedAbort(signal);
    return new ProviderTransportError(
      "bridge-protocol",
      `The extension bridge failed the ${provider} request in a way this client does not recognize.`,
      undefined,
      { cause: error },
    );
  }
  switch (error.code) {
    case "bridge-unavailable":
      return new ProviderTransportError(
        "bridge-unavailable",
        `${provider} OAuth requests require the Airship browser extension. ${error.message}`,
        undefined,
        { cause: error },
      );
    case "bridge-refused":
    case "bridge-busy":
    case "bridge-error":
      return new ProviderTransportError(
        "bridge-refused",
        `The extension bridge declined or could not complete the ${provider} request. ${error.message}`,
        undefined,
        { cause: error },
      );
    case "bridge-too-large":
      return new ProviderTransportError(
        "response-too-large",
        `The bridged ${provider} exchange exceeds a client limit. ${error.message}`,
        undefined,
        { cause: error },
      );
    case "bridge-timeout":
      return new ProviderTransportError(
        "timeout",
        `The bridged ${provider} request timed out.`,
        undefined,
        { cause: error },
      );
    case "bridge-cancelled":
      return signal?.aborted
        ? normalizedAbort(signal)
        : new ProviderTransportError(
            "cancelled",
            `The bridged ${provider} request was cancelled.`,
            undefined,
            { cause: error },
          );
    default:
      return new ProviderTransportError(
        "bridge-protocol",
        `The extension bridge broke the ${provider} exchange. ${error.message}`,
        undefined,
        { cause: error },
      );
  }
}

function normalizeFetchFailure(
  error: unknown,
  signal: AbortSignal,
  provider: string,
): ProviderTransportError {
  if (signal.aborted) return normalizedAbort(signal);
  // A bridged failure that reached here is already a named cause; re-labelling
  // it "network or CORS" would be a guess the client did not make.
  if (error instanceof ProviderTransportError || error instanceof ExtensionBridgeError) {
    return normalizeBridgeFailure(error, provider, signal);
  }
  return new ProviderTransportError(
    "network-or-cors",
    `${provider} could not be reached from this browser. The cause may be network reachability, provider availability, or CORS policy; no inference completion was accepted.`,
    undefined,
    { cause: error },
  );
}

/**
 * Carry the refusal's own `Retry-After` onto the error, bounded so a hostile or
 * broken header cannot become an unbounded string on a thrown object. A header
 * this origin cannot read is simply absent; the parser refuses anything that is
 * not delay-seconds or an HTTP-date.
 */
function retryAfterOption(response: Response): { retryAfter?: string } {
  const value = safeRetryAfter(response.headers.get("retry-after") ?? undefined);
  return value === undefined ? {} : { retryAfter: value };
}

function normalizedAbort(signal: AbortSignal): ProviderTransportError {
  return signal.reason instanceof ProviderTransportError
    ? signal.reason
    : new ProviderTransportError("cancelled", "Provider request was cancelled.", undefined, {
        cause: signal.reason,
      });
}

export async function readJson(response: Response, maxBytes: number, provider: string, signal?: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    discardBody(response);
    throw new ProviderTransportError(
      "invalid-content-type",
      `${provider} returned a non-JSON catalog response.`,
    );
  }
  const text = await readBoundedText(response, maxBytes, provider, signal);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ProviderTransportError(
      "invalid-response",
      `${provider} returned invalid JSON.`,
      undefined,
      { cause: error },
    );
  }
}

function requireEventStream(response: Response, provider: string) {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream")) {
    discardBody(response);
    throw new ProviderTransportError(
      "invalid-content-type",
      `${provider} returned a non-SSE inference response.`,
    );
  }
  if (!response.body) {
    throw new ProviderTransportError("invalid-response", `${provider} returned no response body.`);
  }
}

async function* parseSse(
  response: Response,
  signal: AbortSignal,
  maxEventChars: number,
  provider: string,
): AsyncIterable<SseMessage> {
  if (!response.body) throw new ProviderTransportError("invalid-response", "SSE body is missing.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parser = new BoundedSseParser(maxEventChars);
  let ended = false;
  try {
    for (;;) {
      if (signal.aborted) throw normalizedAbort(signal);
      const { done, value } = await abortable(signal, () => reader.read()).catch((error) => {
        if (error instanceof ExtensionBridgeError || signal.aborted) throw error;
        throw new ProviderTransportError("stream-interrupted", "Stream read failed.");
      });
      if (done) { ended = true; break; }
      for (const message of parser.push(decoder.decode(value, { stream: true }))) yield message;
    }
    for (const message of parser.push(decoder.decode(), true)) yield message;
  } catch (error) {
    if (signal.aborted) throw normalizedAbort(signal);
    if (error instanceof ProviderTransportError) throw error;
    if (error instanceof OpenAiWireError) throw chatWireFailure(error);
    // A bridged stream reports its own failure through the body, so the cause
    // arrives here rather than at the request call; it must keep its name.
    if (error instanceof ExtensionBridgeError) throw normalizeBridgeFailure(error, provider, signal);
    throw new ProviderTransportError("invalid-response", "Provider SSE decoding failed.", undefined, {
      cause: error,
    });
  } finally {
    if (!ended) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  provider = "provider",
  signal?: AbortSignal,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    discardBody(response);
    throw new ProviderTransportError("response-too-large", "Provider response exceeds the client limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let output = "";
  try {
    for (;;) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = signal ? await abortable(signal, () => reader.read()) : await reader.read());
      } catch (error) {
        // A bridged body fails through the stream. Keep the bridge's own cause
        // rather than letting it surface as an unclassified read error, and
        // name the provider the way every other call site does: the sentences
        // in `normalizeBridgeFailure` supply their own article, so a display
        // name is the whole argument and "The provider" reads back as "the The
        // provider request" in the one branch whose job is naming the provider.
        if (signal?.aborted) throw normalizedAbort(signal);
        if (error instanceof ExtensionBridgeError) throw normalizeBridgeFailure(error, provider);
        throw new ProviderTransportError("stream-interrupted", "Response interrupted.");
      }
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new ProviderTransportError("response-too-large", "Provider response exceeds the client limit.");
      }
      output += decoder.decode(value, { stream: true });
    }
    return output + decoder.decode();
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** A refusal we won't inspect must not wait for an unbounded body or socket close. */
function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

/**
 * Read a bounded refusal body for Airship's own inspection.
 *
 * A body that is oversized, truncated, or not decodable degrades to an empty
 * string rather than replacing the refusal with a parse failure: the caller's
 * original error is what the operator must see.
 */
async function readErrorBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  try {
    return await readBoundedText(response, maxBytes, "Anthropic", signal);
  } catch {
    return "";
  }
}

function parseRecord(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new ProviderTransportError("invalid-response", `${label} is invalid JSON.`, undefined, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new ProviderTransportError("invalid-response", `${label} must be an object.`);
  }
  return parsed;
}

/**
 * A model directory publishes its array under `data` or under `models`. Reading
 * whichever key the payload carries is a fact about the response; the previous
 * `providerId === "xai"` test could never be satisfied by any other provider
 * that publishes the same shape.
 */
function catalogRecords(payload: unknown): Record<string, unknown>[] {
  for (const field of ["data", "models"]) {
    if (isRecord(payload) && Array.isArray(payload[field])) return payload[field].filter(isRecord);
  }
  throw new ProviderTransportError("invalid-response", "Model catalog has no data array.");
}

function parseToolCall(tool: { id: string; name: string; argumentsJson: string }): ToolCall {
  if (!tool.id || !tool.name) {
    throw new ProviderTransportError("tool-call-invalid", "Provider tool call has no ID or name.");
  }
  let args: unknown;
  try {
    args = JSON.parse(tool.argumentsJson || "{}");
  } catch (error) {
    throw new ProviderTransportError("tool-call-invalid", "Provider tool arguments are invalid JSON.", undefined, {
      cause: error,
    });
  }
  if (!isJsonValue(args)) {
    throw new ProviderTransportError("tool-call-invalid", "Provider tool arguments are not JSON.");
  }
  return { id: tool.id, name: tool.name, arguments: args };
}

function toolIdentity(value: Record<string, unknown>): string {
  const id =
    boundedString(value.item_id, 512) ??
    boundedString(value.id, 512) ??
    boundedString(value.call_id, 512);
  if (!id) throw new ProviderTransportError("tool-call-invalid", "Provider tool event has no identity.");
  return id;
}

function streamIndex(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ProviderTransportError("invalid-response", "Provider stream index is invalid.");
  }
  return value as number;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value.map((item) => item.toLowerCase());
}

function boundedString(value: unknown, maximum: number): string | undefined {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return undefined;
  }
  return value;
}

function requiredString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string.`);
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > maximum ||
    /[\u0000-\u0020\u007f]/u.test(normalized)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return normalized;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function objectHeaders(headers: HeadersInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(headers).entries());
}


function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}
