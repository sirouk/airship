import { isRecord } from "../core/records";
import { pageExtensionBridge, type ExtensionBridgeClient } from "../inference/bridge/client";
import { boundedResponseBytes } from "../tools/repository-import";

export type GitHubRepository = Readonly<{
  id: number;
  fullName: string;
  private: boolean;
  fetch: typeof globalThis.fetch;
}>;
export type GitHubSession = Readonly<{
  login: string;
  repositories: readonly GitHubRepository[];
  close(): void;
}>;

const companionHelp = "Install the matching Airship Companion and reload to sign in with GitHub.";
const api = "https://api.github.com";

async function json(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error(`GitHub couldn’t complete this request (HTTP ${response.status}).`);
  const bytes = await boundedResponseBytes(response, 2_000_000, signal, "GitHub response");
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isRecord(value)) return value;
  } catch { /* Never include a response body in a UI error. */ }
  throw new Error("GitHub sent an unreadable response. Try signing in again.");
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Only these two GitHub device grants go through Companion. No OAuth App scopes or secret. */
export async function connectGitHub(
  clientId: string,
  onCode: (code?: string) => void,
  signal: AbortSignal,
  bridge: Pick<ExtensionBridgeClient, "fetch"> | undefined = pageExtensionBridge(),
): Promise<GitHubSession> {
  if (!/^Iv[A-Za-z0-9._-]{10,78}$/u.test(clientId)) throw new Error("GitHub sign-in isn’t configured for this build.");
  if (!bridge) throw new Error(companionHelp);
  const post = async (path: "device/code" | "oauth/access_token", fields = {}) => {
    const response = await bridge.fetch({
      provider: "github-device", url: `https://github.com/login/${path}`, method: "POST", stream: false,
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, ...fields }).toString(), signal,
    }).catch(() => { throw new Error(companionHelp); });
    return json(response, signal);
  };
  const device = await post("device/code");
  if (device.error === "device_flow_disabled") throw new Error("Enable device flow in the GitHub App settings.");
  if (typeof device.user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(device.user_code)
    || typeof device.device_code !== "string" || !/^[A-Za-z0-9_-]{40}$/u.test(device.device_code)
    || device.verification_uri !== "https://github.com/login/device"
    || typeof device.interval !== "number" || !Number.isSafeInteger(device.interval) || device.interval < 1
    || typeof device.expires_in !== "number" || !Number.isSafeInteger(device.expires_in) || device.expires_in < 1) {
    throw new Error("GitHub couldn’t start sign-in. Check the app settings and try again.");
  }
  const deadline = Date.now() + Math.min(device.expires_in, 900) * 1000;
  let interval = device.interval * 1000;
  signal.throwIfAborted();
  onCode(device.user_code);
  while (Date.now() < deadline) {
    await wait(Math.min(interval, deadline - Date.now()), signal);
    if (Date.now() >= deadline) break;
    const result = await post("oauth/access_token", {
      device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (result.error === "authorization_pending") continue;
    if (result.error === "slow_down") { interval += 5000; continue; }
    if (result.error === "expired_token") break;
    if (result.error === "access_denied") throw new Error("GitHub sign-in was declined.");
    if (result.error || result.scope || result.token_type !== "bearer"
      || typeof result.access_token !== "string" || !/^ghu_[A-Za-z0-9_]+$/u.test(result.access_token)) {
      throw new Error("GitHub didn’t grant access to this app. Try signing in again.");
    }
    signal.throwIfAborted();
    onCode();
    return listRepositories(result.access_token, signal);
  }
  throw new Error("Your GitHub code expired. Sign in again for a new code.");
}

async function listRepositories(token: string, signal: AbortSignal): Promise<GitHubSession> {
  const controller = new AbortController();
  const close = () => { token = ""; controller.abort(); };
  signal.addEventListener("abort", close, { once: true });
  const read = async (url: string, requestSignal?: AbortSignal | null) => {
    controller.signal.throwIfAborted();
    const response = await globalThis.fetch(url, {
      method: "GET", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      signal: requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: url.includes("/git/blobs/") ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
    });
    if (response.status === 401) { close(); throw new Error("Your GitHub session expired. Sign in again."); }
    return response;
  };
  async function* pages(path: string, key: "installations" | "repositories") {
    for (let page = 1; page <= 50; page++) {
      const response = await read(`${api}${path}?per_page=100&page=${page}`);
      const data = await json(response, signal);
      const rows = data[key];
      if (!Array.isArray(rows) || typeof data.total_count !== "number") throw new Error("Couldn’t read your GitHub list.");
      for (const row of rows) if (isRecord(row)) yield row;
      if (page * 100 >= data.total_count) return;
    }
    throw new Error("Too many repositories. Select fewer in the GitHub App settings.");
  }
  try {
    const { login } = await json(await read(`${api}/user`), signal);
    if (typeof login !== "string" || !login) throw new Error("GitHub didn’t confirm your account.");
    const repositories: GitHubRepository[] = [];
    for await (const installation of pages("/user/installations", "installations")) {
      if (!Number.isSafeInteger(installation.id) || installation.suspended_at) continue;
      const permissions = installation.permissions;
      if (!isRecord(permissions) || permissions.contents !== "read"
        || Object.entries(permissions).some(([key, level]) => !["contents", "metadata"].includes(key) || level !== "read")) {
        throw new Error("This GitHub App must have read-only Contents and Metadata permissions only.");
      }
      for await (const repo of pages(`/user/installations/${installation.id}/repositories`, "repositories")) {
        if (typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || typeof repo.private !== "boolean"
          || typeof repo.full_name !== "string" || !/^[\w-]+\/[\w.-]+$/u.test(repo.full_name)) continue;
        const root = `${api}/repos/${repo.full_name}`;
        repositories.push(Object.freeze({
          id: repo.id, fullName: repo.full_name, private: repo.private,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const suffix = url.slice(root.length);
            if (init?.method !== "GET" || !url.startsWith(root)
              || !/^(?:\/commits\/[\w%.-]+|\/git\/trees\/[0-9a-f]{40}\?recursive=1|\/git\/blobs\/[0-9a-f]{40})?$/u.test(suffix)
              || new URL(url).href !== url) throw new Error("Choose a repository from your GitHub list.");
            return read(url, init.signal);
          },
        }));
      }
    }
    if (!repositories.length) throw new Error("Install the GitHub App on the repositories you want to import, then sign in again.");
    return Object.freeze({ login, repositories: Object.freeze(repositories.sort((a, b) => a.fullName.localeCompare(b.fullName))), close });
  } catch (error) {
    close();
    throw error;
  }
}
