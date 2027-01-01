import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import type { SessionManifest } from "../core/contracts";
import { browserInferenceFabric, type ActivatedInferenceRoute, type BrowserInferenceConnection } from "../inference/fabric";
import {
  DEFAULT_LOCAL_MODEL_ORIGINS,
  LM_STUDIO_DEFAULT_ENDPOINT,
  OLLAMA_DEFAULT_ENDPOINT,
  type LocalModelProviderKind,
} from "../inference/local";
import type {
  InferenceModelDescriptor,
  InferenceProviderDescriptor,
  ModelCapability,
  OpenAiCompatibleProviderInput,
} from "../inference/providers";
import { providerBoundaryLabel } from "../inference/transport-boundary-label";
import { LOCAL_PLAN_ORIGIN, supportsChatGPTPlan } from "../inference/providers/chatgpt-callback";
import { chutesLoginAvailable, signInChutes } from "../inference/providers/chutes-login";
import type { PhalaAudit, PhalaEvidence } from "../inference/providers/phala-e2ee";
import { needsChatGPTRenewal } from "../inference/providers/session-route";
import { LOOPBACK_PROXY } from "../inference/providers/loopback-proxy";
import {
  reconnectRouteDisposition,
  type AccessReconnectIntent,
  type ReconnectRouteDisposition,
} from "./access-intent";
import { BrandLogo, type BrandLogoName } from "./brand-icons";
import { Icon } from "./icons";
import { MenuSelect } from "./menu-select";
import { CHUTES_ACTIVATION_NOTICE } from "./model-control";
import { contextActions } from "./context-actions";
import "./provider-connections-view.css";

/* This route's boundary sentence moved to a leaf module so the top bar — which
   must not import a deferred route chunk — states the same one. Re-exported at
   its original address so nothing that already asks here has to move. */
export { providerBoundaryLabel };

export function localPlanLink(origin: string, pathname: string, basePath: string): string | undefined {
  return origin === "http://localhost:4173" && pathname === "/" && basePath === "/"
    ? `${LOCAL_PLAN_ORIGIN}/#connection` : undefined;
}

export type ProviderConnectionsViewProps = Readonly<{
  online: boolean;
  activeBinding?: SessionManifest["inferenceBinding"];
  reconnectIntent?: AccessReconnectIntent;
  onAbandonReconnect(): void;
  onActivate(route: ActivatedInferenceRoute, signal: AbortSignal): Promise<void>;
  onDisconnect(connectionId: string): Promise<void>;
}>;

export type CustomProviderFormField =
  | "providerName"
  | "baseUrl"
  | "modelsUrl"
  | "apiKeyHeader"
  | "apiKeyScheme"
  | "apiKey";

export type CustomProviderErrorRoute = Readonly<{
  field?: CustomProviderFormField;
  /** Network and unmatched refusals need an alert in addition to field focus. */
  alertSummary: boolean;
}>;

type ProviderOperationError = Readonly<{
  connectionId: string;
  message: string;
  placement: "connection" | "setup" | "surface";
  customProviderRoute?: CustomProviderErrorRoute;
}>;

const CLOUD_PROVIDER_IDS = Object.freeze([
  "openai",
  "anthropic",
  "xai",
  "chutes",
  "venice",
  "phala",
] as const);

const PHALA_SCOPE = "Chat is encrypted to the gateway. Airship checks the Intel TDX gateway release, not the upstream model, GPU or NVLink.";
const PHALA_SOURCE = {
  hardware_proven: "Hardware evidence",
  verifier_derived: "Verifier assessment",
  provider_asserted: "Provider assertion",
  operator_asserted: "Operator assertion",
};

const CHUTES_CHECK_POLICY = "Each request uses a new lease and is encrypted separately. This connection can reuse a check for up to 2 minutes from the challenge, only if the deployment, version, instance, key and configuration match.";

/** Every exact provider ID, including custom and dynamic-local IDs, belongs to this fabric. */
export function providerFabricReconnectIntent(
  intent?: AccessReconnectIntent,
): AccessReconnectIntent | undefined {
  return intent;
}

/**
 * The two loopback services, each with the port its own installer uses.
 *
 * The endpoints were retyped here as string literals beside the modules that
 * already export them, and the detail sentence was retyped twice, character for
 * character. The defaults now come from the adapters, so moving a default port
 * cannot leave this card pointing at the old one.
 */
const LOCAL_PROVIDERS: readonly Readonly<{
  kind: LocalModelProviderKind;
  label: string;
  defaultEndpoint: string;
}>[] = Object.freeze([
  Object.freeze({ kind: "ollama" as const, label: "Ollama", defaultEndpoint: OLLAMA_DEFAULT_ENDPOINT }),
  Object.freeze({ kind: "lm-studio" as const, label: "LM Studio", defaultEndpoint: LM_STUDIO_DEFAULT_ENDPOINT }),
]);

/* Cloud setup cards carry the vendor's own mark, the same one the connect
   lanes and the Account tab show, so a person meets one picture per company. */
const CLOUD_PROVIDER_BRANDS: Readonly<Record<string, BrandLogoName>> = Object.freeze({
  openai: "openai",
  anthropic: "anthropic",
  xai: "xai",
  chutes: "chutes",
});

const PRESET_DETAIL: Record<string, string> = {
  openai: "API billing",
  anthropic: "Claude API",
  xai: "Grok API",
  chutes: "Encrypted",
  venice: "Text only",
  phala: "TDX gateway",
};

const MODEL_CAPABILITY_LABELS: Readonly<Record<ModelCapability, string>> = Object.freeze({
  "text-input": "Text input",
  "text-output": "Text output",
  "image-input": "Vision",
  "audio-input": "Audio input",
  "audio-output": "Audio output",
  "tool-calling": "Tools",
  "parallel-tool-calling": "Parallel tools",
  reasoning: "Reasoning",
  embeddings: "Embeddings",
  "structured-output": "Structured output",
});

export function ProviderConnectionsView({
  online,
  activeBinding,
  reconnectIntent,
  onAbandonReconnect,
  onActivate,
  onDisconnect,
}: ProviderConnectionsViewProps) {
  const [revision, setRevision] = useState(0);
  const [busyConnection, setBusyConnection] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<ProviderOperationError>();
  const abort = useRef<AbortController>();
  const planConfirmation = useRef<HTMLDialogElement>(null);
  const localServers = useRef<HTMLElement>(null);
  const planSupported = supportsChatGPTPlan(location.origin, import.meta.env.BASE_URL);
  const [chutesLogin, setChutesLogin] = useState(false);
  const [preset, setPreset] = useState(reconnectIntent?.providerId);
  useEffect(() => {
    if (reconnectIntent) setPreset(reconnectIntent.providerId);
  }, [reconnectIntent?.providerId, reconnectIntent?.returnSessionId]);
  useEffect(() => {
    const probe = new AbortController();
    void chutesLoginAvailable(probe.signal).then((ready) => {
      if (!probe.signal.aborted) setChutesLogin(ready);
    });
    return () => probe.abort();
  }, []);
  const focusNoticeAfterRemoval = useRef(false);
  const newlyConnected = useRef<string>();
  const noticeElement = useRef<HTMLDivElement>(null);
  const connections = useMemo(() => browserInferenceFabric.list(), [revision]);
  const cloudProviders = useMemo(
    () => CLOUD_PROVIDER_IDS.map((id) => browserInferenceFabric.providers.require(id).provider),
    [],
  );
  const fabricReconnectIntent = providerFabricReconnectIntent(reconnectIntent);
  const reconnectDispositions = reconnectIntent
    ? new Map(connections.map((entry) => [
        entry.connection.id,
        providerReconnectDisposition(reconnectIntent, entry),
      ] as const))
    : undefined;
  const exactReconnectHeld = reconnectDispositions
    ? [...reconnectDispositions.values()].some((disposition) => disposition === "exact")
    : false;
  const customProviderError = error?.placement === "setup"
    && error.connectionId === "openai-compatible-custom"
    ? error
    : undefined;

  useEffect(() => browserInferenceFabric.subscribe(() => setRevision((value) => value + 1)), []);
  useEffect(() => () => abort.current?.abort(new DOMException("Connection view closed.", "AbortError")), []);
  function focusConnectedCard() {
    if (!newlyConnected.current || planConfirmation.current?.open) return;
    const card = document.getElementById(`provider-connection-${newlyConnected.current}`);
    if (!card) return;
    newlyConnected.current = undefined;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "start" });
  }
  useEffect(() => {
    if (!busyConnection) focusConnectedCard();
  }, [revision, busyConnection]);
  useEffect(() => {
    if (!focusNoticeAfterRemoval.current || !notice) return;
    focusNoticeAfterRemoval.current = false;
    const frame = requestAnimationFrame(() => noticeElement.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [notice, revision]);

  async function run(
    id: string,
    work: (signal: AbortSignal) => Promise<void>,
    requiresInternet = true,
    errorPlacement: ProviderOperationError["placement"] = "surface",
    routeCustomProviderError?: (error: unknown) => CustomProviderErrorRoute,
  ): Promise<boolean> {
    /*
     * Route activation crosses local model selection and the App's immutable
     * session commit. It is not safe to supersede that transaction merely by
     * aborting its discovery signal: the session commit may already be in
     * progress. Use a synchronous admission fence in addition to rendered
     * disabled state so two click events in one frame cannot overlap.
     */
    if (abort.current) return false;
    const controller = new AbortController();
    abort.current = controller;
    setBusyConnection(id);
    setNotice(undefined);
    setError(undefined);
    try {
      await work(controller.signal);
      return true;
    } catch (caught) {
      if (!controller.signal.aborted) {
        let customProviderRoute: CustomProviderErrorRoute | undefined;
        try {
          customProviderRoute = routeCustomProviderError?.(caught);
        } catch {
          // An error router is diagnostic only. It must never hide the refusal.
        }
        setNotice(undefined);
        setError({
          connectionId: id,
          message: id === LOOPBACK_PROXY.id ? gatewaySetupError(caught) : safeProviderErrorMessage(caught, requiresInternet ? online : true),
          placement: errorPlacement,
          ...(customProviderRoute ? { customProviderRoute } : {}),
        });
      }
      return false;
    } finally {
      if (abort.current === controller) {
        abort.current = undefined;
        setBusyConnection(undefined);
      }
    }
  }

  return (
    <section
      class="provider-fabric"
      aria-labelledby="provider-fabric-title"
      aria-busy={Boolean(busyConnection)}
    >
      {/*
        * The route's own name, clipped to the accessible tree.
        *
        * Providers was the one settled route in the product with no `<h1>` at
        * all: its heading tree started at the `<h2>` below, so a reader who
        * navigates by heading level landed nowhere on the route the shell sends
        * them to when nothing is connected. `route-header.tsx` already carries
        * this recipe — "`title` is always a real `<h1>`; `titleVisible={false}`
        * clips it to the accessible tree" — and this is the same thing without
        * importing the primitive, which the entry budget will not pay for.
        *
        * The word is the one `document.title` and the rail already use, so the
        * three names for this route agree. The visible `<h2>` keeps its sentence
        * and becomes a correct child of the page's heading, which is also what
        * stops `e2e/touch-target-floor.spec.ts` measuring the boot splash here.
        */}
      <h1 class="sr-only">Providers</h1>
      <header class="provider-fabric__heading">
        <div>
          <h2 id="provider-fabric-title">Cloud and local models</h2>
          {connections.length ? (
            <p>Each conversation keeps its original connection and model. Reloading disconnects providers.</p>
          ) : (
            <p class="provider-fabric__empty">Reloading disconnects providers.</p>
          )}
        </div>
        {connections.length ? <span class="provider-fabric__count">{providerConnectionCountLabel(connections.length)}</span> : null}
      </header>

      {fabricReconnectIntent ? (
        <div
          class={`provider-fabric__notice provider-fabric__return provider-fabric__return--${exactReconnectHeld ? "exact" : "blocked"}`}
          role="status"
        >
          <span aria-hidden="true" />
          <p>{exactReconnectHeld
            ? "Only the original connection can resume this chat. It’s still here."
            : "Exact connection no longer held. A new key or connection can’t resume this chat. Nothing changed."}</p>
          {busyConnection
            ? <span class="provider-fabric__return-pending" aria-disabled="true">Connection change in progress</span>
            : <button class="provider-fabric__return-abandon" type="button" onClick={onAbandonReconnect}>Abandon return request</button>}
        </div>
      ) : null}

      {connections.length ? (
        <div class="provider-fabric__connections" role="group" aria-label="Connected inference providers">
          {connections.map((entry) => {
            const active = isActiveConnection(entry, activeBinding);
            const reconnectDisposition = reconnectDispositions?.get(entry.connection.id);
            const reconnects = fabricReconnectIntent && reconnectDisposition === "exact"
              ? fabricReconnectIntent
              : undefined;
            const targetAvailable = fabricReconnectIntent
              && entry.provider.id === fabricReconnectIntent.providerId
              && entry.models.some((model) => model.id === fabricReconnectIntent.model);
            return (
              <ConnectedProvider
                key={`${entry.connection.id}:${entry.connection.generation}`}
                entry={entry}
                activeBinding={activeBinding}
                targetModelId={targetAvailable ? fabricReconnectIntent.model : undefined}
                returningToConversation={Boolean(reconnects)}
                reconnectDisposition={reconnectDisposition}
                activationError={error?.placement === "connection"
                  && error.connectionId === entry.connection.id
                  ? error.message
                  : undefined}
                busy={busyConnection === entry.connection.id}
                disabled={Boolean(busyConnection)}
                canRefresh={online || entry.provider.transportBoundary === "loopback-local"}
                onRefresh={() => run(entry.connection.id, async (signal) => {
                  const refreshed = await browserInferenceFabric.refreshModels(entry.connection.id, signal);
                  setNotice(`${entry.provider.label}: refreshed ${refreshed.models.length} models. Conversation pins are unchanged.`);
                }, entry.provider.transportBoundary !== "loopback-local", "connection")}
                onActivate={(modelId) => run(entry.connection.id, async (signal) => {
                  setNotice(`Selecting ${entry.provider.label}/${modelId} on this exact connection…`);
                  const route = await browserInferenceFabric.activate(entry.connection.id, modelId, signal);
                  await onActivate(route, signal);
                  signal.throwIfAborted();
                  setNotice(reconnects
                    ? `${entry.provider.label}/${modelId} restored the requested conversation's exact inference route.`
                    : `${entry.provider.label}/${modelId} is active in a new pinned conversation.`);
                }, entry.provider.transportBoundary !== "loopback-local", reconnects ? "connection" : "surface")}
                onDisconnect={() => run(entry.connection.id, async () => {
                  const revoke = browserInferenceFabric.connections.prepareChatGPTLogout(entry.connection.id);
                  await onDisconnect(entry.connection.id);
                  focusNoticeAfterRemoval.current = true;
                  setError(undefined);
                  if (revoke) {
                    const confirmed = await revoke().catch(() => false);
                    setNotice(confirmed
                      ? "ChatGPT was disconnected and the renewable session was revoked."
                      : "Disconnected locally. Remote revocation was not confirmed. Disconnect Airship in ChatGPT settings.");
                    return;
                  }
                  setNotice(active
                    ? `${entry.provider.label} was released from page memory. This conversation remains readable and permanently pinned to that released generation; another connection starts a new conversation.`
                    : `${entry.provider.label} was released from page memory. Existing conversations were not rewritten.`);
                }, false)}
              />
            );
          })}
        </div>
      ) : null}

      <div class="provider-fabric__setup">
        <section aria-labelledby="cloud-provider-setup-title">
          <div class="provider-fabric__subheading">
            <h3 id="cloud-provider-setup-title">Cloud providers</h3>
            <button type="button" onClick={() => {
              localServers.current?.focus();
              localServers.current?.scrollIntoView({ block: "start" });
            }}>Local servers ↓</button>
          </div>
          {planSupported ? (
            <article class="provider-setup-card provider-plan-card">
              <header><BrandLogo name="openai" size={20} /><h4>Use your ChatGPT plan or credits</h4></header>
              <details class="provider-auth-contract"><summary>What stays here</summary><p>No extension needed on local preview. Tokens stay in this tab. The browser remembers only the public registration.</p></details>
              {busyConnection === "chatgpt-plan" ? (
                <button type="button" onClick={() => {
                  abort.current?.abort();
                  setNotice("ChatGPT sign-in cancelled.");
                }}>Cancel sign-in</button>
              ) : connections.some((entry) => entry.provider.id === "chatgpt-plan") ? (
                <p>ChatGPT is connected. Choose a model above.</p>
              ) : (
                <button type="button" disabled={!online || Boolean(busyConnection)} onClick={() => {
                  void run("chatgpt-plan", async (signal) => {
                    const popup = window.open("about:blank", "_blank", "popup,width=540,height=720");
                    if (!popup) throw new Error("Allow a sign-in window for local Airship and try again.");
                    popup.opener = null;
                    popup.document.title = "Connecting to ChatGPT";
                    popup.document.body.textContent = "Checking OpenAI’s public signing keys…";
                    try {
                      const { firstSignIn, connected } = await browserInferenceFabric.connectChatGPT(popup, signal);
                      newlyConnected.current = connected.connection.id;
                      if (firstSignIn) planConfirmation.current?.showModal();
                      setNotice(`ChatGPT connected with ${connected.models.length} models. Select one to start a conversation.`);
                    } finally {
                      popup.close();
                    }
                  }, true, "setup");
                }}>
                  Continue with ChatGPT
                </button>
              )}
              {error?.connectionId === "chatgpt-plan" ? <p class="provider-fabric__error" role="alert">{error.message}</p> : null}
              <dialog ref={planConfirmation} class="provider-plan-confirmation" onClose={focusConnectedCard} aria-labelledby="plan-confirmation-title">
                <h3 id="plan-confirmation-title">You’re using your ChatGPT plan</h3>
                <p>Eligible requests through this connection count toward your plan. <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">Manage usage</a> in ChatGPT settings.</p>
                <button type="button" onClick={() => planConfirmation.current?.close()}>Got it</button>
              </dialog>
            </article>
          ) : null}
          <details class="provider-fabric__cloud-disclosure" open>
            <summary>
              <span>{chutesLogin ? "Cloud connections" : "Configure cloud API keys"}</span>
              <small>{cloudProviders.length} presets</small>
            </summary>
            <div class="provider-fabric__cloud-grid">
              {cloudProviders.map((provider) => {
                const connected = connections.some((entry) => entry.provider.id === provider.id);
                return (
                  <CloudProviderCard
                    key={provider.id}
                    cardId={`provider-setup-${provider.id}`}
                    expanded={preset === provider.id}
                    onChoose={setPreset}
                    provider={provider}
                    online={online}
                    connected={connected}
                    busy={busyConnection === provider.id}
                    disabled={Boolean(busyConnection)}
                    login={provider.id === "chutes" && chutesLogin ? {
                      start: () => void run(provider.id, async (signal) => {
                        const grant = await signInChutes(signal);
                        const connected = await browserInferenceFabric.connectChutes(grant, signal);
                        newlyConnected.current = connected.connection.id;
                        setNotice("Chutes connected. Choose a model for encrypted chat.");
                      }, true, "setup"),
                      cancel: () => abort.current?.abort(),
                    } : undefined}
                    connectionError={error?.placement === "setup" && error.connectionId === provider.id
                      ? error.message
                      : undefined}
                    onConnect={(apiKey) => run(provider.id, async (signal) => {
                      setNotice(`Reading the live ${provider.label} model catalog…`);
                      const connected = await browserInferenceFabric.connectCloud({
                        providerId: provider.id,
                        apiKey,
                        acknowledgeDirectBrowserCredentialRisk: true,
                        signal,
                      });
                      newlyConnected.current = connected.connection.id;
                      setNotice(provider.id === "phala" ? "Public Phala catalog loaded. Your first message checks the key."
                        : `${provider.label} connected. Choose a model; access is checked on the first turn.`);
                    }, true, "setup")}
                  />
                );
              })}
            </div>
          </details>
          <details class="provider-fabric__cloud-disclosure provider-custom-disclosure">
            <summary>
              <span>Custom OpenAI-compatible endpoint</span>
              <small>Use another HTTPS provider</small>
            </summary>
            <OpenAiCompatibleProviderCard
              online={online}
              busy={busyConnection === "openai-compatible-custom"}
              disabled={Boolean(busyConnection)}
              connectionError={customProviderError?.message}
              connectionErrorField={customProviderError?.customProviderRoute?.field}
              connectionErrorAlert={customProviderError?.customProviderRoute?.alertSummary ?? true}
              onConnect={(provider, apiKey) => run("openai-compatible-custom", async (signal) => {
                setNotice(`Reading the model catalog from ${provider.baseUrl}…`);
                const connected = await browserInferenceFabric.connectOpenAiCompatible({
                  provider,
                  apiKey,
                  acknowledgeDirectBrowserCredentialRisk: true,
                  signal,
                });
                newlyConnected.current = connected.connection.id;
                setNotice(`${connected.provider.label} is connected in page memory with ${connected.models.length} reported model${connected.models.length === 1 ? "" : "s"}. Select one to create a pinned conversation; access is checked on the first turn.`);
              }, true, "setup", (caught) => customProviderErrorRoute(caught, provider))}
            />
          </details>
          <details class="provider-fabric__cloud-disclosure provider-gateway-disclosure">
            <summary>
              <span>Optional local gateway · CCS / CLIProxy</span>
              <small>May forward remotely</small>
            </summary>
            <CloudProviderCard
              cardId="provider-setup-ccs-cliproxy"
              provider={LOOPBACK_PROXY}
              online={online}
              connected={connections.some((entry) => entry.provider.id === LOOPBACK_PROXY.id)}
              busy={busyConnection === LOOPBACK_PROXY.id}
              disabled={Boolean(busyConnection)}
              connectionError={error?.connectionId === LOOPBACK_PROXY.id ? error.message : undefined}
              onConnect={(gatewayKey, textOnly) => run(LOOPBACK_PROXY.id, async (signal) => {
                const connected = await browserInferenceFabric.connectGateway({ gatewayKey, textOnly, acknowledgeForwarding: true, signal });
                newlyConnected.current = connected.connection.id;
                setNotice("Gateway connected. Choose a model advertised by your gateway.");
              }, true, "setup")}
            />
          </details>
        </section>

        <section aria-labelledby="local-provider-setup-title" ref={localServers} tabIndex={-1}>
          <div class="provider-fabric__subheading">
            <h3 id="local-provider-setup-title">Local model servers</h3>
            <small>No remote account</small>
          </div>
          <p class="provider-custom-lifetime">Check the models and capabilities your local server reports.</p>
          <div class="provider-fabric__local-grid">
            {LOCAL_PROVIDERS.map((provider) => (
              <LocalProviderCard
                key={provider.kind}
                id={provider.kind}
                label={provider.label}
                defaultEndpoint={provider.defaultEndpoint}
                connected={connections.some((entry) => entry.provider.id === provider.kind)}
                busy={busyConnection === provider.kind}
                disabled={Boolean(busyConnection)}
                onConnect={(endpoint) => run(provider.kind, async (signal) => {
                  setNotice(`Checking ${provider.label} at ${endpoint} and reading its installed model catalog…`);
                  const connected = await browserInferenceFabric.connectLocal({ kind: provider.kind, options: { endpoint }, signal });
                  newlyConnected.current = connected.connection.id;
                  setNotice(`${provider.label} is connected at ${endpoint} with ${connected.models.length} advertised models. Choose a text model in Chat or below to start a conversation; the first turn checks access.`);
                }, false)}
              />
            ))}
          </div>
          <details class="provider-fabric__local-requirements">
            <summary>Local connection requirements</summary>
            {/* This said "Airship checks only the exact loopback defaults shown
                here", and the card offered no way to change them — so the one
                configuration `DEFAULT_LOCAL_MODEL_ORIGINS` went out of its way
                to permit, a second Ollama on `OLLAMA_HOST=:11435`, was
                unreachable from the product that ships its origin in the CSP.
                The list is rendered from that constant rather than retyped:
                twelve origins also appear as exact `connect-src` sources in
                index.html and public/_headers, and a prose copy of an
                allowlist is a copy that goes stale silently. */}
            <p><Icon name="lock" size={15} />Airship connects only to the loopback origins in its shipped allowlist. Any other host, including a private-LAN address, is refused before a request leaves the page. Your browser and local service must still allow this Airship origin through CORS and browser local-network access.</p>
            <p>{DEFAULT_LOCAL_MODEL_ORIGINS.join(" · ")}</p>
            <p><strong>LM Studio:</strong> load a chat model in Developer, enable CORS for browser access and start the server on port <code>1234</code>. Keep it on localhost. Other devices don’t need access.</p>
          </details>
        </section>
      </div>

      {notice ? (
        <div ref={noticeElement} class="provider-fabric__notice" role="status" aria-live="polite" tabIndex={-1}>
          <span aria-hidden="true" />
          <p>{notice}</p>
        </div>
      ) : null}
      {error?.placement === "surface"
        ? <p class="provider-fabric__error" role="alert"><Icon name="warning" size={16} />{error.message}</p>
        : null}
    </section>
  );
}

function showDetails(details: HTMLDetailsElement | null) {
  if (!details) return;
  details.open = true;
  details.querySelector("summary")?.focus();
}

function providerDetail(label: string, value: ComponentChildren) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function PhalaReceipt({ connectionId, evidence }: { connectionId: string; evidence: PhalaEvidence }) {
  const [check, setCheck] = useState<{ reply: PhalaEvidence; result: PhalaAudit | "pending" | "failed" }>();
  const request = useMemo(() => new AbortController(), [evidence]);
  useEffect(() => () => request.abort(), [request]);
  // Replies can share gateway measurements. Only the original observation owns the result.
  const result = check?.reply === evidence ? check.result : undefined;
  async function verify() {
    setCheck({ reply: evidence, result: "pending" });
    const outcome = await browserInferenceFabric.auditPhala(connectionId, evidence, request.signal)
      .catch(() => "failed" as const);
    if (!request.signal.aborted) setCheck({ reply: evidence, result: outcome });
  }
  return (
    <>
      <p>Use your key to check this reply with Phala. The result is not saved.</p>
      <button type="button" onClick={verify} disabled={result === "pending"}>Check serving receipt</button>
      <div role="status" aria-atomic="true">
        {result === "pending" ? <p>Checking serving receipt…</p>
          : result === "failed" ? <p>Serving receipt not verified. Encrypted reply unchanged.</p>
          : result ? (
            <>
              <p>Serving receipt verified for this reply.</p>
              {result.upstreamRequestDiffers && <p>Gateway forwarded a different request body.</p>}
              <p>Phala reports:</p>
              <dl>
                {providerDetail("GPU", [result.gpuArch, result.gpuMode].filter(Boolean).join(" · ") || "Not reported")}
                {result.gpuCount != null && providerDetail("GPUs", result.gpuCount)}
                {result.switchCount != null && providerDetail("NVSwitches", result.switchCount)}
                {providerDetail("Accelerator coverage", { asserted: "Reported complete", refuted: "Reported incomplete", unknown: "Unconfirmed" }[result.acceleratorStatus])}
                {providerDetail("Source", result.acceleratorSource ? PHALA_SOURCE[result.acceleratorSource] : "Not reported")}
              </dl>
              <p>Airship does not independently verify GPUs or NVLink.</p>
            </>
          ) : null}
      </div>
    </>
  );
}

function ConnectedProvider({
  entry,
  activeBinding,
  targetModelId,
  returningToConversation,
  reconnectDisposition,
  activationError,
  busy,
  disabled,
  canRefresh,
  onRefresh,
  onActivate,
  onDisconnect,
}: Readonly<{
  entry: BrowserInferenceConnection;
  activeBinding?: SessionManifest["inferenceBinding"];
  targetModelId?: string;
  returningToConversation: boolean;
  reconnectDisposition?: ReconnectRouteDisposition;
  activationError?: string;
  busy: boolean;
  disabled: boolean;
  canRefresh: boolean;
  onRefresh(): Promise<unknown>;
  onActivate(modelId: string): Promise<unknown>;
  onDisconnect(): Promise<unknown>;
}>) {
  const titleId = useId();
  const disconnectNoticeId = useId();
  const returnProtectionId = useId();
  const activationErrorId = useId();
  const checkNoticeId = useId();
  const checksOnActivation = entry.provider.contentEncryption === "chutes-e2ee-v1";
  const activeModel = isActiveConnection(entry, activeBinding) ? activeBinding?.modelId : undefined;
  const [modelId, setModelId] = useState(
    targetModelId ?? activeModel ?? "",
  );
  const [disconnectArmed, setDisconnectArmed] = useState(false);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  function refresh() {
    setRefreshing(true);
    void onRefresh().finally(() => setRefreshing(false));
  }
  const visibleModels = filterProviderModels(entry.models, query);
  const count = entry.models.length === 1 ? "1 model" : `${visibleModels.length} of ${entry.models.length} models`;
  const checkedAt = entry.connection.capabilities["models:list"].checkedAt;
  const evidence = entry.lastEncryptionEvidence;
  const continuesRequestedConversation = returningToConversation && modelId === targetModelId;
  const returnBlocked = reconnectDisposition !== undefined && reconnectDisposition !== "exact";
  const protectsReturn = reconnectDisposition === "exact";
  const selected = visibleModels.find((model) => model.id === modelId);
  const routeHost = providerChatHost(entry.provider);
  const supported = selected ? supportedModelCapabilityLabels(selected) : [];

  useEffect(() => {
    setModelId((current) => {
      if (targetModelId && entry.models.some((model) => model.id === targetModelId)) return targetModelId;
      if (activeModel && entry.models.some((model) => model.id === activeModel)) return activeModel;
      return entry.models.some((model) => model.id === current) ? current : "";
    });
    setDisconnectArmed(false);
  }, [activeModel, entry.connection.generation, entry.models, targetModelId]);

  return (
    <article
      class={activeModel ? "provider-connection active" : "provider-connection"}
      id={`provider-connection-${entry.connection.id}`}
      tabIndex={0}
      {...contextActions(() => [
        { label: "Find a model", run: () => search.current?.focus(), disabled: disabled || reconnectDisposition !== undefined },
        { label: "Refresh models", run: refresh, disabled: disabled || !canRefresh || protectsReturn },
        { label: "Connection details", run: () => showDetails(details.current) },
      ], `${entry.connection.id}:${entry.connection.generation}`)}
      aria-labelledby={titleId}
    >
      <header>
        <div>
          <span>{entry.provider.transportBoundary === "loopback-local" ? "Local"
            : entry.provider.transportBoundary === "loopback-proxy" ? "Gateway · may forward remotely"
            : entry.provider.contentEncryption ? "Cloud · encrypted only" : "Cloud · direct"}</span>
          <h3 id={titleId}>{entry.provider.label}</h3>
        </div>
        <span class={`provider-health ${entry.connection.health.state}`}>
          {needsChatGPTRenewal(entry.connection) ? "Renews on use"
            : entry.provider.id === "phala" && !evidence && entry.connection.health.state === "ready"
              ? "Catalog only" : connectionHealthLabel(entry.connection.health.state)}
        </span>
      </header>
      {activeModel ? <small>Current conversation · {activeModel}</small> : null}
      {entry.provider.id === LOOPBACK_PROXY.id ? <small>{entry.connection.label}</small> : null}
      <details ref={details} class="provider-auth-contract">
        <summary>{routeHost} · Connection details</summary>
        <dl>
          {providerDetail("Connection", entry.connection.label)}
          {providerDetail("Transport", providerBoundaryLabel(entry.provider.transportBoundary))}
          {providerDetail("Credential", entry.connection.authKind === "local-none" ? "None · loopback" : "Page memory only")}
          {checkedAt ? (
            providerDetail("Catalog", <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString()}</time>)
          ) : null}
        </dl>
      </details>
      {entry.provider.id === "chatgpt-plan" ? (
        <small>Using ChatGPT plan · <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">Manage usage</a></small>
      ) : null}
      {entry.provider.contentEncryption === "chutes-e2ee-v1" ? (
        <details class="provider-auth-contract">
          <summary>{evidence ? "Last encrypted reply · details" : "Encrypted only · no reply yet"}</summary>
          {evidence && "instanceId" in evidence ? (
            <dl>
              {providerDetail("Model", evidence.model)}
              {providerDetail("Instance", evidence.instanceId)}
              {providerDetail("Intel TDX", "Key bound · runtime matched")}
              {providerDetail("Checked at", <time dateTime={evidence.checkedAt}>{new Date(evidence.checkedAt).toLocaleString()}</time>)}
              {providerDetail("NVIDIA", <>{evidence.gpuSignatures} device signature{evidence.gpuSignatures === 1 ? "" : "s"} matched</>)}
              {providerDetail("Quote SHA-256", evidence.quoteDigest)}
              {providerDetail("Decrypted", <>{evidence.decryptedChunks} chunks</>)}
            </dl>
          ) : null}
          <p>{CHUTES_CHECK_POLICY}</p>
          <p>Requires Intel TDX, Chutes runtime measurements and GPU signatures. GPU freshness and firmware, model weights and stream completeness are not verified.</p>
        </details>
      ) : entry.provider.contentEncryption === "venice-e2ee-v1" ? (
        <details class="provider-auth-contract">
          <summary>{evidence ? "Last encrypted reply · verification details" : "Encryption checks · awaiting encrypted reply"}</summary>
          {evidence && "signingAddress" in evidence ? (
            <dl>
              {providerDetail("Model", evidence.model)}
              {providerDetail("Checked", new Date(evidence.checkedAt).toLocaleString())}
              {providerDetail("Intel TDX", "Signature, challenge and key binding passed. Platform current at the time of the check.")}
              {providerDetail("Messages", <>{evidence.encryptedMessages} encrypted · {evidence.decryptedChunks} reply chunk{evidence.decryptedChunks === 1 ? "" : "s"} decrypted</>)}
              {providerDetail("Key address", evidence.signingAddress)}
              {providerDetail("MR TD", evidence.mrTd)}
            </dl>
          ) : null}
          <p>Each request requires a fresh Intel TDX report. The GPU, exact software build and response signer are not independently verified.</p>
        </details>
      ) : entry.provider.contentEncryption === "phala-ohttp-v3" ? (
        <details class="provider-auth-contract">
          <summary>{evidence ? "Last reply · TDX gateway details" : "Public catalog · no encrypted reply yet"}</summary>
          {evidence && "composeHash" in evidence ? (
            <dl>
              {providerDetail("Requested model", evidence.model)}
              {providerDetail("Checked at", <time dateTime={evidence.checkedAt}>{new Date(evidence.checkedAt).toLocaleString()}</time>)}
              {providerDetail("MR TD", evidence.mrTd)}
              {providerDetail("Gateway compose SHA-256", evidence.composeHash)}
              {providerDetail("Decrypted events", evidence.decryptedChunks)}
            </dl>
          ) : null}
          <p>{PHALA_SCOPE} No signed conversation.</p>
          {evidence && "composeHash" in evidence
            ? <PhalaReceipt connectionId={entry.connection.id} evidence={evidence} /> : null}
        </details>
      ) : null}
      <div class="provider-model-filter">
        <label class="provider-key-field">
          <span>Find a model</span>
          <input ref={search} type="search" value={query} placeholder="Name or feature"
            aria-label={`Find a ${entry.provider.label} model`}
            disabled={disabled || reconnectDisposition !== undefined}
            onInput={(event) => setQuery(event.currentTarget.value)} />
        </label>
        <button class="quiet" type="button" disabled={disabled || !canRefresh || protectsReturn}
          onClick={refresh}>
          <Icon name="refresh" size={16} />{refreshing ? "Refreshing…" : "Refresh models"}
        </button>
      </div>
      <small role="status" aria-atomic="true">
        {entry.models.length === 0 ? "No models reported. Try refreshing."
          : visibleModels.length ? `${count}${!checksOnActivation && !activeModel && !returningToConversation ? " · First message checks access" : ""}`
          : "No matching models. Clear the filter to see all models."}
      </small>
      <MenuSelect
        ariaLabel={`${entry.provider.label} model for ${returningToConversation ? "the requested conversation" : "a new pinned conversation"}`}
        value={modelId}
        placement="down"
        disabled={disabled || reconnectDisposition !== undefined || visibleModels.length === 0}
        options={visibleModels.map((model) => ({
          value: model.id,
          label: model.label,
          description: modelOptionDescription(model),
          disabled: model.availability.state === "unavailable",
        }))}
        onChange={(nextModel) => {
          setDisconnectArmed(false);
          setModelId(nextModel);
        }}
      />
      {visibleModels.length ? (
        <div class="provider-capabilities" role="group" aria-label="Capabilities reported for the selected model">
          {supported.length
            ? supported.slice(0, 6).map((capability) => <span key={capability}>{capability}</span>)
            : <span>{capabilityStripPlaceholder(entry.models.length, selected !== undefined)}</span>}
          {supported.length > 6 ? <span>+{supported.length - 6} more</span> : null}
        </div>
      ) : null}
      {protectsReturn ? (
        <p id={returnProtectionId} class="provider-disconnect-warning" role="status">
          This exact connection is held for the requested conversation. Abandon the return request before disconnecting it.
        </p>
      ) : disconnectArmed ? (
        <p id={disconnectNoticeId} class="provider-disconnect-warning" role="status">
          This conversation stays readable and permanently pinned to this generation. Another connection starts a new conversation.
        </p>
      ) : null}
      {checksOnActivation ? <small id={checkNoticeId}>{CHUTES_ACTIVATION_NOTICE}</small> : null}
      <footer>
        <button
          type="button"
          disabled={!selected || disabled || returnBlocked || (activeModel === modelId && !continuesRequestedConversation)}
          aria-current={activeModel === modelId && !continuesRequestedConversation ? "true" : undefined}
          aria-describedby={activationError ? activationErrorId : checksOnActivation ? checkNoticeId : undefined}
          onClick={() => void onActivate(modelId)}
        >
          {busy && !refreshing
            ? "Selecting…"
            : reconnectDisposition === "replacement"
              ? "Exact connection no longer held"
              : reconnectDisposition === "unrelated"
                ? "Return request active"
            : continuesRequestedConversation
              ? "Continue requested conversation"
              : activeModel === modelId
                ? "Current conversation"
                : "Use in new conversation"}
        </button>
        <button
          type="button"
          class={disconnectArmed ? "danger" : "quiet"}
          disabled={disabled || protectsReturn}
          aria-describedby={protectsReturn ? returnProtectionId : disconnectArmed ? disconnectNoticeId : undefined}
          onClick={() => {
            if (activeModel && !disconnectArmed) {
              setDisconnectArmed(true);
              return;
            }
            void onDisconnect();
          }}
        >
          {protectsReturn ? "Connection held for requested return" : disconnectArmed ? "Confirm disconnect" : "Disconnect"}
        </button>
      </footer>
      {activationError ? (
        <p id={activationErrorId} class="provider-fabric__error provider-connection__activation-error" role="alert">
          <Icon name="warning" size={16} />{activationError}
        </p>
      ) : null}
    </article>
  );
}

export function providerReconnectDisposition(
  intent: AccessReconnectIntent,
  entry: BrowserInferenceConnection,
): ReconnectRouteDisposition {
  const targetAvailable = entry.models.some((model) => model.id === intent.model);
  return reconnectRouteDisposition(intent, {
    providerId: entry.provider.id,
    method: entry.connection.authKind === "oauth-public-pkce" || entry.connection.authKind === "oauth-loopback-pkce"
      ? "oauth-pkce"
      : entry.connection.authKind,
    model: targetAvailable ? intent.model : "",
    connectionId: entry.connection.id,
    connectionGeneration: entry.connection.generation,
  });
}

function OpenAiCompatibleProviderCard({
  online,
  busy,
  disabled,
  connectionError,
  connectionErrorField,
  connectionErrorAlert,
  onConnect,
}: Readonly<{
  online: boolean;
  busy: boolean;
  disabled: boolean;
  connectionError?: string;
  connectionErrorField?: CustomProviderFormField;
  connectionErrorAlert: boolean;
  onConnect(provider: OpenAiCompatibleProviderInput, apiKey: string): Promise<boolean>;
}>) {
  const titleId = useId();
  const nameId = useId();
  const baseUrlId = useId();
  const modelsUrlId = useId();
  const headerId = useId();
  const schemeId = useId();
  const keyId = useId();
  const riskId = useId();
  const errorId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const baseUrlInput = useRef<HTMLInputElement>(null);
  const modelsUrlInput = useRef<HTMLInputElement>(null);
  const headerInput = useRef<HTMLInputElement>(null);
  const schemeInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const advancedSettings = useRef<HTMLDetailsElement>(null);
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelsUrl, setModelsUrl] = useState("");
  const [apiKeyHeader, setApiKeyHeader] = useState("Authorization");
  const [rawKey, setRawKey] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const ready = Boolean(label.trim() && baseUrl.trim() && apiKeyHeader.trim() && hasKey && accepted);

  useEffect(() => {
    if (!connectionError || !connectionErrorField || disabled) return;
    if (
      connectionErrorField === "modelsUrl"
      || connectionErrorField === "apiKeyHeader"
      || connectionErrorField === "apiKeyScheme"
    ) {
      if (advancedSettings.current) advancedSettings.current.open = true;
    }
    let target: HTMLInputElement | null = null;
    switch (connectionErrorField) {
      case "providerName": target = nameInput.current; break;
      case "baseUrl": target = baseUrlInput.current; break;
      case "modelsUrl": target = modelsUrlInput.current; break;
      case "apiKeyHeader": target = headerInput.current; break;
      case "apiKeyScheme": target = schemeInput.current; break;
      case "apiKey": target = keyInput.current; break;
    }
    const frame = requestAnimationFrame(() => target?.focus());
    return () => cancelAnimationFrame(frame);
  }, [connectionError, connectionErrorField, disabled]);

  return (
    <form
      class="provider-setup-card provider-setup-card--custom"
      aria-labelledby={titleId}
      onSubmit={(event) => {
        event.preventDefault();
        const apiKey = keyInput.current?.value ?? "";
        const provider: OpenAiCompatibleProviderInput = {
          label: label.trim(),
          baseUrl: baseUrl.trim(),
          ...(modelsUrl.trim() ? { modelsUrl: modelsUrl.trim() } : {}),
          apiKeyHeader: apiKeyHeader.trim(),
          apiKeyScheme: rawKey ? "raw" : "bearer",
        };
        void onConnect(provider, apiKey).then((succeeded) => {
          if (!succeeded) return;
          if (keyInput.current) keyInput.current.value = "";
          setHasKey(false);
          setAccepted(false);
        });
      }}
    >
      <header><Icon name="model" size={18} /><div><h4 id={titleId}>OpenAI-compatible endpoint</h4><span>Custom HTTPS provider · page memory</span></div></header>
      <p>Use an OpenAI-compatible chat API with a model catalog and CORS access for this site.</p>
      <p class="provider-custom-lifetime">Endpoint settings and credentials last for this page only. Saved conversations retain the provider ID, model, and old connection generation, but never the URL or key. Re-enter the same settings after a reload to create a new connection.</p>
      <div class="provider-custom-fields">
        <label class="provider-key-field" for={nameId}>
          <span>Provider name</span>
          <input
            ref={nameInput}
            id={nameId}
            value={label}
            required
            disabled={disabled}
            autoComplete="off"
            maxLength={128}
            placeholder="My inference provider"
            aria-invalid={connectionErrorField === "providerName" ? "true" : undefined}
            aria-describedby={connectionErrorField === "providerName" ? errorId : undefined}
            onInput={(event) => setLabel(event.currentTarget.value)}
          />
        </label>
        <label class="provider-key-field" for={baseUrlId}>
          <span>API base URL · HTTPS</span>
          <input
            ref={baseUrlInput}
            id={baseUrlId}
            type="url"
            inputMode="url"
            value={baseUrl}
            required
            disabled={disabled}
            autoComplete="off"
            autoCapitalize="none"
            spellcheck={false}
            placeholder="https://provider.example/v1/"
            aria-invalid={connectionErrorField === "baseUrl" ? "true" : undefined}
            aria-describedby={connectionErrorField === "baseUrl" ? errorId : undefined}
            onInput={(event) => setBaseUrl(event.currentTarget.value)}
          />
        </label>
      </div>
      <details ref={advancedSettings} class="provider-auth-contract">
        <summary>Advanced catalog and API-key settings</summary>
        <div class="provider-custom-fields provider-custom-fields--advanced">
          <label class="provider-key-field" for={modelsUrlId}>
            <span>Model catalog URL · optional</span>
            <input
              ref={modelsUrlInput}
              id={modelsUrlId}
              type="url"
              inputMode="url"
              value={modelsUrl}
              disabled={disabled}
              autoComplete="off"
              autoCapitalize="none"
              spellcheck={false}
              placeholder="Defaults to &lt;base URL&gt;/models"
              aria-invalid={connectionErrorField === "modelsUrl" ? "true" : undefined}
              aria-describedby={connectionErrorField === "modelsUrl" ? errorId : undefined}
              onInput={(event) => setModelsUrl(event.currentTarget.value)}
            />
          </label>
          <label class="provider-key-field" for={headerId}>
            <span>API-key header</span>
            <input
              ref={headerInput}
              id={headerId}
              value={apiKeyHeader}
              required
              disabled={disabled}
              autoComplete="off"
              autoCapitalize="none"
              spellcheck={false}
              placeholder="Authorization"
              aria-invalid={connectionErrorField === "apiKeyHeader" ? "true" : undefined}
              aria-describedby={connectionErrorField === "apiKeyHeader" ? errorId : undefined}
              onInput={(event) => setApiKeyHeader(event.currentTarget.value)}
            />
          </label>
        </div>
        <label class="provider-risk-check" for={schemeId}>
          <input
            ref={schemeInput}
            id={schemeId}
            type="checkbox"
            checked={rawKey}
            disabled={disabled}
            aria-invalid={connectionErrorField === "apiKeyScheme" ? "true" : undefined}
            aria-describedby={connectionErrorField === "apiKeyScheme" ? errorId : undefined}
            onChange={(event) => setRawKey(event.currentTarget.checked)}
          />
          <span>Send the key as the raw header value instead of prefixing it with <code>Bearer </code>.</span>
        </label>
      </details>
      <label class="provider-key-field" for={keyId}>
        <span>API key · page memory only</span>
        <input
          ref={keyInput}
          id={keyId}
          type="password"
          required
          autoComplete="off"
          autoCapitalize="none"
          inputMode="text"
          spellcheck={false}
          aria-invalid={connectionErrorField === "apiKey" ? "true" : undefined}
          aria-describedby={connectionErrorField === "apiKey" ? `${riskId} ${errorId}` : riskId}
          disabled={disabled}
          placeholder="Paste credential"
          onInput={(event) => setHasKey(Boolean(event.currentTarget.value.trim()))}
        />
      </label>
      <label class="provider-risk-check" id={riskId}>
        <input
          type="checkbox"
          checked={accepted}
          required
          disabled={disabled}
          onChange={(event) => setAccepted(event.currentTarget.checked)}
        />
        <span>I understand this tab sends the key directly to the configured API and catalog URLs. Airship does not persist it.</span>
      </label>
      <button
        type="submit"
        disabled={!online || disabled || !ready}
        aria-describedby={connectionError && !connectionErrorField ? errorId : undefined}
      >{busy ? "Connecting…" : "Connect custom endpoint"}</button>
      {connectionError ? (
        <p
          id={errorId}
          class="provider-fabric__error provider-setup-card__error"
          role={connectionErrorAlert ? "alert" : undefined}
        >
          <Icon name="warning" size={16} />
          <span>{connectionError} {connectionErrorField
            ? "Correct the marked field, then try again. The other endpoint settings and credential were kept."
            : "The endpoint settings and credential were kept so you can correct them."}</span>
        </p>
      ) : null}
    </form>
  );
}

function CloudProviderCard({
  cardId,
  expanded = true,
  onChoose,
  provider,
  online,
  connected,
  busy,
  disabled,
  connectionError,
  login,
  onConnect,
}: Readonly<{
  cardId: string;
  expanded?: boolean;
  onChoose?(id?: string): void;
  provider: InferenceProviderDescriptor;
  online: boolean;
  connected: boolean;
  busy: boolean;
  disabled: boolean;
  connectionError?: string;
  login?: { start(): void; cancel(): void };
  onConnect(apiKey: string, textOnly?: boolean): Promise<boolean>;
}>) {
  const inputId = useId();
  const riskId = useId();
  const errorId = useId();
  const keyInput = useRef<HTMLInputElement>(null);
  const [hasKey, setHasKey] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const apiKeyMethod = provider.authMethods.find((method) => method.kind === "api-key");
  const gateway = provider.transportBoundary === "loopback-proxy";
  const planLink = provider.id === "openai" ? localPlanLink(location.origin, location.pathname, import.meta.env.BASE_URL) : undefined;
  const [textOnly, setTextOnly] = useState(false);
  const [preferKey, setPreferKey] = useState(false);
  const [loginCancelled, setLoginCancelled] = useState(false);
  const showLogin = login && !preferKey && !hasKey && !accepted;
  const details = useRef<HTMLDetailsElement>(null);

  if (!apiKeyMethod || apiKeyMethod.kind !== "api-key") return null;

  const mark = Object.hasOwn(CLOUD_PROVIDER_BRANDS, provider.id)
    ? <BrandLogo name={CLOUD_PROVIDER_BRANDS[provider.id]} size={18} />
    : <Icon name={provider.contentEncryption ? "lock" : "model"} size={18} />;
  const actions = () => [
    { label: gateway ? "Enter gateway key" : "Enter API key", run: () => {
      onChoose?.(provider.id);
      setPreferKey(true);
      requestAnimationFrame(() => keyInput.current?.focus());
    }, disabled: disabled || connected },
    { label: "Setup & privacy", run: () => {
      onChoose?.(provider.id);
      requestAnimationFrame(() => showDetails(details.current));
    }, disabled },
  ];
  // Keep drafts in their original fields. Changing the visible preset must
  // never copy a key or its acknowledgement into another provider's card.
  return <>
    {onChoose ? <button class="provider-choice" type="button" aria-expanded={expanded}
      aria-controls={cardId} disabled={disabled} {...contextActions(actions, cardId)}
      onClick={() => {
        onChoose(expanded ? undefined : provider.id);
        if (!expanded) requestAnimationFrame(() => document.getElementById(cardId)?.scrollIntoView({ block: "nearest" }));
      }}>
      {mark}
      <span>{provider.label}<small>{connected ? "Catalog loaded" : connectionError ? "Check setup"
        : login ? "Sign in or key" : PRESET_DETAIL[provider.id]}</small></span>
    </button> : null}
    <article id={cardId} class="provider-setup-card" tabIndex={0} hidden={!expanded}
      {...contextActions(actions, cardId)}>
      <header>
        {mark}
        <div><h4>{provider.label}</h4><span>{gateway ? "Local gateway" : showLogin ? "OAuth · local preview" : "API key · page memory"}</span></div>
      </header>
      {gateway ? (
        <p>Use a gateway key for <strong>{new URL(provider.baseUrl).host}</strong>, never a provider key, sign-in token or admin secret. This does not sign you in to any provider.</p>
      ) : provider.contentEncryption === "chutes-e2ee-v1" ? (
        <p>Chat is encrypted to the server. Airship checks that Intel TDX evidence matches the key and verifies signed GPU reports, not model weights.</p>
      ) : provider.contentEncryption === "venice-e2ee-v1" ? (
        <p>Encrypted text only. Venice sees metadata. No tools or images.</p>
      ) : provider.contentEncryption === "phala-ohttp-v3" ? (
        <p>Phala recommends server-side keys. Only use your own key in a build you trust. {PHALA_SCOPE}</p>
      ) : provider.id === "openai" ? (
        <p>API billing is separate. This key won’t use your ChatGPT plan.
          {planLink ? <> <a href={planLink} target="_blank" rel="noopener noreferrer">Open ChatGPT setup in a new tab</a>. The 127.0.0.1 address has a separate vault and drafts.</> : null}
        </p>
      ) : provider.id === "anthropic" || provider.id === "xai" ? (
        <p>{provider.id === "anthropic" ? "Use an Anthropic API key, not a Claude subscription." : "Use an xAI API key, not a Grok subscription."}</p>
      ) : null}
      {showLogin ? <>
        <details ref={details} class="provider-auth-contract">
          <summary>Sign-in and privacy</summary>
          <p>The local preview exchanges your code. Your profile and inference grant lasts until reload or expiry. {CHUTES_CHECK_POLICY}</p>
        </details>
        <button type="button" disabled={connected || (!busy && (disabled || !online))}
          onClick={() => {
            setLoginCancelled(busy);
            if (busy) login.cancel();
            else login.start();
          }}>
          {connected ? "Connected above" : busy ? "Cancel sign-in" : "Sign in to Chutes"}
        </button>
        {loginCancelled && !connected ? <p role="status">Sign-in cancelled. Close the Chutes window if it’s still open.</p> : null}
      </> : <>
      {gateway ? (
        <details ref={details} class="provider-auth-contract">
          <summary>Gateway setup and privacy</summary>
          <p>Start your gateway on this device and allow this site through CORS. Airship uses Authorization: Bearer to read models and stream chat. Reloading clears the key.</p>
          <p>The gateway sees your requests and chooses the upstream provider. Use only authorized API access.</p>
        </details>
      ) : <details ref={details} class="provider-auth-contract">
        <summary>Why a page-memory API key?</summary>
        <p>This card accepts an API key, keeps it only in this page, and sends it directly to the provider when needed.</p>
        {provider.id === "openai" ? (
          <p>ChatGPT plan sign-in requires local Airship at 127.0.0.1:4173 or :8080.</p>
        ) : provider.contentEncryption === "chutes-e2ee-v1" ? (
          <p>{CHUTES_CHECK_POLICY} No plaintext fallback.</p>
        ) : provider.contentEncryption === "venice-e2ee-v1" ? (
          <p>Airship checks Intel TDX using public verification data from Phala, then encrypts every message before sending. No plaintext fallback.</p>
        ) : provider.contentEncryption === "phala-ohttp-v3" ? (
          <p>The catalog is public. OHTTP v3 encrypts your key and chat to the checked gateway. No plaintext fallback.</p>
        ) : <p>{provider.oauth.detail}</p>}
      </details>}
      <label class="provider-key-field" for={inputId}>
        <span>{apiKeyMethod.label} · page memory only</span>
        <input
          ref={keyInput}
          id={inputId}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          inputMode="text"
          spellcheck={false}
          aria-describedby={connectionError ? `${riskId} ${errorId}` : riskId}
          disabled={connected || disabled}
          onInput={(event) => setHasKey(Boolean(event.currentTarget.value.trim()))}
          placeholder={gateway ? "Paste gateway key" : "Paste API key"}
        />
      </label>
      {gateway && !connected ? (
        <label class="provider-risk-check">
          <input type="checkbox" checked={textOnly} disabled={connected || disabled}
            onChange={(event) => setTextOnly(event.currentTarget.checked)} />
          <span>Text only · no tools or images. Choose this for models without tool support.</span>
        </label>
      ) : null}
      <label class="provider-risk-check" id={riskId}>
        <input
          type="checkbox"
          aria-label={gateway ? undefined : `Send this key directly to ${provider.label}. Reloading clears it. I accept this browser-direct credential boundary. ${apiKeyMethod.warning}`}
          checked={accepted}
          disabled={connected || disabled}
          onChange={(event) => setAccepted(event.currentTarget.checked)}
        />
        <span>{gateway ? apiKeyMethod.warning : `Send this key directly to ${provider.label}. Reloading clears it.`}</span>
      </label>
      <button
        type="button"
        disabled={connected || !online || disabled || !accepted || !hasKey}
        aria-describedby={connectionError ? errorId : undefined}
        onClick={() => {
          const key = keyInput.current?.value ?? "";
          void onConnect(key, textOnly).then((succeeded) => {
            if (!succeeded) {
              keyInput.current?.focus();
              return;
            }
            if (keyInput.current) keyInput.current.value = "";
            setHasKey(false);
            setAccepted(false);
          });
        }}
      >
        {connected ? "Connected above" : busy ? "Connecting…" : `Connect ${provider.label}`}
      </button>
      </>}
      {login && !connected ? <button type="button" disabled={disabled} onClick={() => {
        setHasKey(false);
        setAccepted(false);
        setLoginCancelled(false);
        setPreferKey(Boolean(showLogin));
      }}>{showLogin ? "Use an API key instead" : "Use Chutes sign-in"}</button> : null}
      {connectionError ? (
        <p id={errorId} class="provider-fabric__error provider-setup-card__error" role="alert">
          <Icon name="warning" size={16} />
          <span>{connectionError}{hasKey && accepted ? " Your credential and acknowledgement were kept. Correct the problem, then try again." : ""}</span>
        </p>
      ) : null}
    </article>
  </>;
}

/**
 * The endpoint is a field, not a printed constant.
 *
 * This card rendered the default origin in a `<code>` and dialled it, so the
 * connection was hard-pinned to 2 of the 12 loopback origins this build ships
 * and permits in its CSP. A developer running a second Ollama on
 * `OLLAMA_HOST=:11435` — the single configuration `DEFAULT_LOCAL_MODEL_ORIGINS`
 * names as the reason it enumerates ports at all — had no field, no slash
 * command and no preference anywhere in the product to reach it.
 *
 * The value is free text with the allowlist offered as suggestions rather than
 * a picker of twelve: `resolveLocalEndpoint` already fails closed and names the
 * origin it refused, so a typed private-LAN host produces that diagnostic,
 * which teaches the boundary. A picker could only hide it.
 */
function LocalProviderCard({
  id,
  label,
  defaultEndpoint,
  connected,
  busy,
  disabled,
  onConnect,
}: Readonly<{
  id: string;
  label: string;
  defaultEndpoint: string;
  connected: boolean;
  busy: boolean;
  disabled: boolean;
  onConnect(endpoint: string): Promise<unknown>;
}>) {
  const endpointId = useId();
  const originsId = useId();
  const [endpoint, setEndpoint] = useState(defaultEndpoint);

  return (
    <article class="provider-setup-card local" data-provider={id}>
      <header><Icon name="terminal" size={18} /><div><h4>{label}</h4></div></header>
      {/* `.provider-key-field` is the cloud card's field layout: one caption
          over one full-width control at `--density-control` height. Reused
          rather than reinvented so the two setup cards do not grow two answers
          to "how tall is a field on a phone". */}
      <label class="provider-key-field" for={endpointId}>
        <span>Endpoint · loopback allowlist only</span>
        <input
          id={endpointId}
          type="url"
          list={originsId}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellcheck={false}
          value={endpoint}
          disabled={connected || disabled}
          onInput={(event) => setEndpoint(event.currentTarget.value)}
        />
      </label>
      <datalist id={originsId}>
        {DEFAULT_LOCAL_MODEL_ORIGINS.map((origin) => <option key={origin} value={origin} />)}
      </datalist>
      <button
        type="button"
        disabled={connected || disabled || !endpoint.trim()}
        onClick={() => void onConnect(endpoint.trim())}
      >
        {connected ? "Connected above" : busy ? "Checking…" : `Check ${label}`}
      </button>
    </article>
  );
}

export function providerConnectionCountLabel(count: number): string {
  return `${count} connection${count === 1 ? "" : "s"}`;
}

/**
 * What the capability strip says when it has nothing to list.
 *
 * One sentence used to answer three different states, and it was wrong in two
 * of them. A card opens with no model selected, so "The model catalog did not
 * report capabilities" was the first thing a person read after connecting —
 * and choosing a model in the picker directly above it, with no reload, then
 * printed Text input, Text output, Tools and Reasoning from the same catalog
 * the sentence had just blamed. The screen contradicted itself in one gesture.
 *
 * So the strip says which of the three it is: nothing to choose from, nothing
 * chosen yet, or a chosen model whose catalog entry really did report no
 * capabilities. The third keeps its original wording, because that state is
 * the one it was always true of.
 */
export function capabilityStripPlaceholder(catalogSize: number, modelChosen: boolean): string {
  if (catalogSize === 0) return "This connection reported no models";
  return modelChosen
    ? "The model catalog did not report capabilities"
    : "Choose a model to see its reported capabilities";
}

export function supportedModelCapabilityLabels(
  model: Pick<InferenceModelDescriptor, "capabilities">,
): readonly string[] {
  return Object.entries(model.capabilities)
    .filter((entry): entry is [ModelCapability, NonNullable<(typeof entry)[1]>] =>
      entry[1]?.state === "supported" && entry[0] in MODEL_CAPABILITY_LABELS)
    .map(([capability]) => MODEL_CAPABILITY_LABELS[capability]);
}

export function filterProviderModels(
  models: readonly InferenceModelDescriptor[],
  query: string,
): readonly InferenceModelDescriptor[] {
  const terms = query.toLowerCase().trim().split(/\s+/u);
  if (!terms[0]) return models;
  return models.filter((model) => {
    const text = [model.label, model.id, ...supportedModelCapabilityLabels(model)].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function modelOptionDescription(
  model: Pick<InferenceModelDescriptor, "capabilities" | "availability" | "source">,
): string {
  const capabilities = supportedModelCapabilityLabels(model);
  const source = modelSourceLabel(model.source.kind);
  const availability = model.availability.state === "available"
    ? "available"
    : model.availability.state === "unavailable"
      ? "unavailable"
      : "availability unknown";
  return capabilities.length
    ? `${source} · ${availability} · ${capabilities.join(" · ")}`
    : `${source} · ${availability} · capabilities not reported`;
}

/**
 * Assign a refused custom-provider connection to the control that can correct
 * it. Local validation has one exact owner. Catalog/network failures keep an
 * alert summary and only focus a URL when the failed request identifies that
 * authority. Unknown failures deliberately have no field target, so they can
 * never fall through to the credential input.
 */
export function customProviderErrorRoute(
  error: unknown,
  provider: Pick<OpenAiCompatibleProviderInput, "modelsUrl"> = {},
): CustomProviderErrorRoute {
  let message = "";
  let code: unknown;
  let status: unknown;
  try {
    if (error && typeof error === "object") {
      const candidateMessage = Reflect.get(error, "message");
      if (typeof candidateMessage === "string") message = candidateMessage.toLowerCase();
      code = Reflect.get(error, "code");
      status = Reflect.get(error, "status");
    }
  } catch {
    return Object.freeze({ alertSummary: true });
  }

  if (/\bprovider name\b/u.test(message)) {
    return Object.freeze({ field: "providerName", alertSummary: false });
  }
  if (/\bprovider models url\b/u.test(message)) {
    return Object.freeze({ field: "modelsUrl", alertSummary: false });
  }
  if (/\bprovider base url\b/u.test(message)) {
    return Object.freeze({ field: "baseUrl", alertSummary: false });
  }
  if (/\bapi-key header(?: name)?\b/u.test(message)) {
    return Object.freeze({ field: "apiKeyHeader", alertSummary: false });
  }
  if (/\bapi-key format\b/u.test(message)) {
    return Object.freeze({ field: "apiKeyScheme", alertSummary: false });
  }
  if (/\binference api key\b/u.test(message)) {
    return Object.freeze({ field: "apiKey", alertSummary: false });
  }

  const catalogField: CustomProviderFormField = provider.modelsUrl?.trim()
    ? "modelsUrl"
    : "baseUrl";
  const httpStatus = typeof status === "number"
    ? status
    : /\bhttp (\d{3})\b/u.exec(message)?.[1];
  const parsedStatus = typeof httpStatus === "string" ? Number(httpStatus) : httpStatus;
  if (parsedStatus === 401 || parsedStatus === 403) {
    return Object.freeze({ field: "apiKey", alertSummary: true });
  }
  if (parsedStatus === 404 || parsedStatus === 405 || parsedStatus === 410) {
    return Object.freeze({ field: catalogField, alertSummary: true });
  }
  if (
    code === "network-or-cors"
    || code === "timeout"
    || code === "invalid-content-type"
    || code === "invalid-response"
    || code === "response-too-large"
    || /could not be reached|catalog response|returned invalid json|model catalog|returned no models|timed out/u.test(message)
  ) {
    return Object.freeze({ field: catalogField, alertSummary: true });
  }
  return Object.freeze({ alertSummary: true });
}

export function gatewaySetupError(error: unknown): string {
  const { status, code } = error instanceof Error ? error as Error & { status?: number; code?: string } : {};
  if (status === 401 || status === 403) return "Gateway refused access. Check your gateway key and allowed models.";
  if (code === "network-or-cors" || code === "timeout") {
    return "Cannot reach the gateway. Check port 8317, browser local network permission and CORS for this site.";
  }
  return safeProviderErrorMessage(error, true);
}

export function safeProviderErrorMessage(error: unknown, online: boolean): string {
  if (!online) return "Offline · remote provider checks are paused; local state was kept.";
  const raw = error instanceof Error ? error.message : "";
  if (!raw) return "The connection operation failed safely. No remote success was assumed.";
  const redacted = raw
    .replace(/\bBearer\s+\S+/giu, "Bearer [credential]")
    .replace(/\b(?:c[ap]k|sk|xai|api)[_-][A-Za-z0-9._-]{8,}/giu, "[credential]")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!redacted) return "The connection operation failed safely. No remote success was assumed.";
  return redacted.length > 320 ? `${redacted.slice(0, 317)}…` : redacted;
}

function isActiveConnection(
  entry: BrowserInferenceConnection,
  activeBinding?: SessionManifest["inferenceBinding"],
): boolean {
  return activeBinding?.connectionId === entry.connection.id
    && activeBinding.connectionGeneration === entry.connection.generation;
}

export function providerChatHost(provider: Pick<InferenceProviderDescriptor, "contentEncryption" | "baseUrl">): string {
  // Chutes lists models on llm.chutes.ai but sends encrypted chat to its invoke host.
  return provider.contentEncryption === "chutes-e2ee-v1" ? "api.chutes.ai" : new URL(provider.baseUrl).host;
}

export function connectionHealthLabel(
  health: BrowserInferenceConnection["connection"]["health"]["state"],
): string {
  switch (health) {
    case "ready": return "Connected";
    case "degraded": return "Degraded";
    case "offline": return "Offline";
    case "expired": return "Expired";
    case "unchecked": return "Unchecked";
  }
}

function modelSourceLabel(source: InferenceModelDescriptor["source"]["kind"]): string {
  switch (source) {
    case "provider-directory": return "Provider catalog";
    case "local-discovery": return "Local discovery";
    case "live-probe": return "Live probe";
    case "manual": return "Manual metadata";
  }
}
