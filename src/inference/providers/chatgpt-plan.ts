import { base64url, createLocalJWKSet, jwtVerify } from "jose";
import { isRecord } from "../../core/records";
import { randomUuid, UUID_V4_PATTERN } from "../../core/id";
import { pageExtensionBridge } from "../bridge/client";
import { readJson } from "./browser-cloud";
import { supportsChatGPTPlan } from "./chatgpt-callback";
import type { InferenceProviderDescriptor } from "./contracts";
import { OPENAI_PROVIDER } from "./official-providers";
import { credential, scopes } from "./validation";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE = ISSUER + "/api/accounts/authorize";
const TOKEN = ISSUER + "/api/accounts/oauth/token";
const REVOKE = ISSUER + "/api/accounts/oauth/revoke";
const API = "https://api.openai.com/v1";
const REQUEST = { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" } as const;
const NEW_CLIENT = "dynamic_agent_client";
const SCOPES = ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];
const HOST_KEY = "airship.chatgpt.host.v1";
const REGISTRATION = "airship.chatgpt.registration.v1";
const ISSUED_CLIENT = /^(?!dynamic_agent_client$)[a-zA-Z0-9_-]{3,512}$/u;
// A code may expire after registration but before we can verify its owner.
// Use this ID only for a fresh sign-in on this page, never as a saved account.
let interrupted: { host: string; id: string } | undefined;
export class ChatGPTGrantExpired extends Error {}

type Tokens = Readonly<{
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scopes: readonly string[];
}>;

export type ChatGPTGrant = Readonly<{
  provider: InferenceProviderDescriptor;
  label: string;
  tokens: Tokens;
  firstSignIn: boolean;
}>;

function planDescriptor(clientId: string, redirect: string): InferenceProviderDescriptor {
  const authMethodId = "chatgpt-oss-pkce";
  return {
    ...OPENAI_PROVIDER,
    id: "chatgpt-plan",
    label: "ChatGPT plan",
    documentationUrl: "https://developers.openai.com/siwc/token-sharing-open-source",
    oauth: { state: "configured-public-pkce", authMethodId, detail: "OpenAI local open-source registration" },
    authMethods: [{
      kind: "oauth-public-pkce", id: authMethodId, label: "Continue with ChatGPT",
      authorizationEndpoint: AUTHORIZE, tokenEndpoint: TOKEN, clientId,
      redirectUris: [redirect], scopes: SCOPES,
      browserUse: "reviewed-direct", tokenEndpointAuthMethod: "none", codeChallengeMethod: "S256",
      review: {
        id: "openai-oss-loopback",
        reviewedAt: "2026-12-30T00:00:00.000Z",
        sourceUrl: "https://developers.openai.com/siwc/token-sharing-open-source/sign-in",
      },
    }],
  };
}

function randomValue(): string {
  return base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value: string): Promise<string> {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

// A single registration for this local Airship installation. The host and
// issued client IDs are public; only a digest of the account binding persists.
function registration() {
  const saved = localStorage.getItem(REGISTRATION);
  const value: unknown = saved ? JSON.parse(saved) : undefined;
  let host = localStorage.getItem(HOST_KEY);
  if (!host && !saved) {
    host = "urn:uuid:" + randomUuid();
    localStorage.setItem(HOST_KEY, host);
  }
  if (!host?.startsWith("urn:uuid:") || !UUID_V4_PATTERN.test(host.slice(9))) {
    throw new Error("Invalid local ChatGPT host.");
  }
  if (!saved) return { host };
  if (!isRecord(value) || typeof value.id !== "string" || !ISSUED_CLIENT.test(value.id)
    || typeof value.binding !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(value.binding)) {
    throw new Error("Invalid local ChatGPT registration.");
  }
  return { host, id: value.id, binding: value.binding, needsConsent: value.needsConsent === true };
}

async function requestTokens(params: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(TOKEN, {
    method: "POST", body: new URLSearchParams({ ...params, resource: API }),
    ...REQUEST,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  if (response.status !== 200) {
    const failure = await readJson(response, 16 * 1024, "OpenAI").catch(() => undefined);
    const code = isRecord(failure) ? failure.error : undefined;
    if (response.status >= 400 && response.status < 500 && typeof code === "string"
      && ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
        "refresh_token_invalidated", "refresh_token_reused"].includes(code)) {
      throw new ChatGPTGrantExpired("The ChatGPT authorization expired. Sign in again.");
    }
    throw new Error("The ChatGPT token exchange failed. Sign in again.");
  }
  const body = await readJson(response, 128 * 1024, "OpenAI");
  if (!isRecord(body) || body.token_type !== "Bearer" || typeof body.scope !== "string"
    || typeof body.access_token !== "string" || (body.refresh_token !== undefined && typeof body.refresh_token !== "string")
    || typeof body.expires_in !== "number" || !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0) {
    throw new Error("OpenAI did not supply a complete authorization.");
  }
  const granted = scopes(body.scope.trim().split(/\s+/u), "OpenAI scopes");
  if (granted.some((scope) => !SCOPES.includes(scope))) throw new Error("OpenAI returned an unexpected permission.");
  const refreshToken = body.refresh_token === undefined ? undefined : credential(body.refresh_token, "OpenAI refresh token");
  if (!granted.includes("chatgpt.tokens.use.direct") || !granted.includes("resource.invoke")) {
    return { idToken: body.id_token, refreshToken, tokens: undefined };
  }
  if (!refreshToken) throw new Error("OpenAI did not supply a renewable authorization.");
  const tokens: Tokens = {
    accessToken: credential(body.access_token, "OpenAI access token"),
    refreshToken,
    scopes: granted,
    expiresAt: new Date(Date.now() + body.expires_in * 1000).toISOString(),
  };
  return { tokens, idToken: body.id_token, refreshToken };
}

export async function renewChatGPT(clientId: string, refresh: string): Promise<Tokens> {
  const { tokens, refreshToken } = await requestTokens({
    grant_type: "refresh_token", client_id: clientId, refresh_token: refresh,
  }, AbortSignal.timeout(30000));
  if (!tokens) {
    if (refreshToken) await revokeChatGPT(clientId, refreshToken);
    throw new ChatGPTGrantExpired("ChatGPT plan permission was removed. Sign in again.");
  }
  return tokens;
}

export async function revokeChatGPT(clientId: string, refresh: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 500));
    const result = await fetch(REVOKE, {
      method: "POST",
      body: new URLSearchParams({ token: refresh, token_type_hint: "refresh_token", client_id: clientId }),
      ...REQUEST,
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
    if (result && result.status < 500) return result.status === 200;
  }
  return false;
}

function waitForCallback(popup: Window, url: URL, state: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<URLSearchParams>((resolve, reject) => {
    const channel = new BroadcastChannel("airship-chatgpt-" + state);
    function close() {
      channel.close();
      signal.removeEventListener("abort", abort);
    }
    function abort() {
      close();
      reject(new Error("ChatGPT authorization did not complete. Start a new sign-in."));
    }
    signal.addEventListener("abort", abort, { once: true });
    channel.onmessage = (event) => {
      if (typeof event.data !== "string" || event.data.length > 16384) return;
      const query = new URLSearchParams(event.data);
      if (query.get("state") !== state || query.getAll("state").length !== 1) return;
      channel.postMessage("received");
      close();
      resolve(query);
    };
    try {
      popup.location.replace(url.href);
    } catch {
      abort();
    }
  });
}

/** Dynamic registration under OpenAI's local OSS program. Only public keys
 * pass through the preview server or Companion. Grants stay in this page. */
export async function authorizeChatGPT(popup: Window, signal: AbortSignal): Promise<ChatGPTGrant> {
  if (!supportsChatGPTPlan(location.origin, import.meta.env.BASE_URL) || window.top !== window) {
    throw new Error("ChatGPT plan sign-in requires the local Airship build on 127.0.0.1.");
  }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(5 * 60 * 1000)]);
  let keys = await fetch("/auth/chatgpt/keys", {
    ...REQUEST, signal: AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]),
  }).catch(() => undefined);
  lifetime.throwIfAborted();
  // Static loopback hosts may return their HTML shell instead of a 404.
  if (keys?.status !== 200 || !keys.headers.get("content-type")?.includes("application/json")) {
    keys = await pageExtensionBridge()?.fetch({
      provider: "openai-jwks", url: ISSUER + "/.well-known/jwks.json",
      method: "GET", headers: {}, stream: false, signal: lifetime,
    }).catch(() => undefined);
  }
  if (keys?.status !== 200) {
    throw new Error("OpenAI keys unavailable. Use npm run preview or the development Companion.");
  }
  const jwks = await readJson(keys, 128 * 1024, "OpenAI signing keys");
  if (!isRecord(jwks) || !Array.isArray(jwks.keys) || !jwks.keys.length) {
    throw new Error("OpenAI’s public signing keys could not be loaded.");
  }
  const verifier = createLocalJWKSet({ keys: jwks.keys });
  const saved = registration();
  const clientId = saved.id ?? (interrupted?.host === saved.host ? interrupted.id : undefined);
  const redirect = location.origin + "/auth/callback";
  const state = randomValue();
  const nonce = randomValue();
  const secret = randomValue();
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId ?? NEW_CLIENT, ext_agent_host_id: saved.host,
    ...(clientId ? {} : { agent_name_hint: "Airship" }),
    ...(saved.needsConsent ? { prompt: "consent" } : {}),
    redirect_uri: redirect, scope: SCOPES.join(" "), resource: API, state, nonce,
    code_challenge_method: "S256", code_challenge: await digest(secret),
  }).toString();
  const query = await waitForCallback(popup, url, state, lifetime);
  const code = query.get("code");
  const id = query.get("client_id") ?? clientId;
  if (query.has("error") || !code || query.getAll("code").length !== 1 || query.getAll("client_id").length > 1
    || !id || !ISSUED_CLIENT.test(id) || (clientId && clientId !== id)) {
    throw new Error("ChatGPT sign-in was declined or the registration did not match. No code was exchanged.");
  }

  const { tokens, idToken, refreshToken } = await requestTokens({
    grant_type: "authorization_code", client_id: id, code, code_verifier: secret, redirect_uri: redirect,
  }, lifetime).catch(error => {
    if (!saved.id && error instanceof ChatGPTGrantExpired) interrupted = { id, host: saved.host };
    throw error;
  });
  let binding: string;
  try {
    if (typeof idToken !== "string") throw new Error();
    const { payload } = await jwtVerify(idToken, verifier, {
      issuer: ISSUER, audience: id, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "nonce"],
    });
    if (!payload.sub || payload.nonce !== nonce || (payload.azp !== undefined && payload.azp !== id)) throw new Error();
    binding = await digest(id + ":" + payload.sub);
    if (saved.binding && binding !== saved.binding) throw new Error();
    lifetime.throwIfAborted();
    const current = registration();
    if (saved.host !== current.host || saved.id !== current.id || saved.binding !== current.binding) throw new Error();
    localStorage.setItem(REGISTRATION, JSON.stringify({ id, binding, ...(!tokens ? { needsConsent: true } : {}) }));
    interrupted = undefined;
  } catch {
    if (refreshToken) await revokeChatGPT(id, refreshToken);
    throw new Error("OpenAI’s identity, account or authorization could not be verified. Sign in again.");
  }
  if (!tokens) {
    if (refreshToken) await revokeChatGPT(id, refreshToken);
    throw new Error("Plan access wasn’t granted. Choose Continue with ChatGPT to review permissions, or use an OpenAI API key with separate billing.");
  }
  return {
    provider: planDescriptor(id, redirect),
    label: "ChatGPT plan · account " + binding.slice(0, 8),
    tokens,
    firstSignIn: !saved.id || saved.needsConsent,
  };
}
