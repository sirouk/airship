import { isRecord } from "../../core/records";
import { LOCAL_PLAN_ORIGIN } from "./chatgpt-callback";

const root = "/auth/chutes/";
const localPreview = () => import.meta.env.BASE_URL === "/"
  && (location.origin === "http://localhost:4173" || location.origin === LOCAL_PLAN_ORIGIN);
const options = { credentials: "omit", cache: "no-store", redirect: "error", mode: "same-origin" } as const;

export async function chutesLoginAvailable(signal: AbortSignal) {
  if (!localPreview() || !globalThis.BroadcastChannel) return false;
  const result = await fetch(root + "available", { ...options, method: "HEAD", signal }).catch(() => undefined);
  return result?.status === 204 && result.headers.get("X-Airship-Chutes") === "1";
}

export async function signInChutes(signal: AbortSignal) {
  if (!localPreview()) throw new Error("Chutes sign-in requires local Airship.");
  const popup = window.open("about:blank", "_blank", "popup,width=520,height=740");
  if (!popup) throw new Error("Allow the Chutes sign-in window and try again.");
  popup.opener = null;
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  const headers: Record<string, string> = { "X-Airship-Login": "1" };
  const post = (verb: string) => fetch(root + verb, {
    ...options, method: "POST", headers, signal: verb === "cancel" ? undefined : lifetime,
  });
  let channel: BroadcastChannel | undefined;
  try {
    const start = await post("start");
    if (!start.ok) throw new Error("Local Chutes sign-in is unavailable. Check your preview configuration.");
    const data = await start.json();
    const valid = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{43}$/u.test(v);
    if (!isRecord(data) || !valid(data.handle) || !valid(data.state) || typeof data.url !== "string"
      || !data.url.startsWith("https://api.chutes.ai/idp/authorize?")
      || new URL(data.url).searchParams.get("state") !== data.state) {
      throw new Error("Unexpected Chutes sign-in response.");
    }
    headers["X-Airship-Handle"] = data.handle;
    headers["X-Airship-State"] = data.state;
    const returned = channel = new BroadcastChannel("airship-chutes-" + data.state);
    const url = data.url;
    await new Promise<void>((resolve, reject) => {
      lifetime.throwIfAborted();
      const abort = () => reject(new Error("Chutes sign-in ended. Start again."));
      lifetime.addEventListener("abort", abort, { once: true });
      returned.onmessage = (event) => {
        if (event.data !== "returned") return;
        lifetime.removeEventListener("abort", abort);
        returned.postMessage("received");
        resolve();
      };
      popup.location.replace(url);
    });
    const result = await post("finish");
    if (!result.ok) throw new Error(result.status === 401
      ? "Chutes rejected the exchange. Check the local app registration and sign in again."
      : "Chutes sign-in did not complete. Try again.");
    const grant = await result.json();
    if (!isRecord(grant) || typeof grant.accessToken !== "string" || typeof grant.expiresAt !== "string"
      || !Array.isArray(grant.scopes)) throw new Error("Incomplete Chutes grant.");
    return { accessToken: grant.accessToken, expiresAt: grant.expiresAt, scopes: grant.scopes };
  } catch (error) {
    if (channel && lifetime.aborted) void post("cancel").catch(() => {});
    throw error;
  } finally {
    channel?.close();
    popup.close();
  }
}
