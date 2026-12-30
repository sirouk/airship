const CALLBACK = "/auth/callback";
export const LOCAL_PLAN_ORIGIN = "http://127.0.0.1:4173";

export function supportsChatGPTPlan(origin: string, basePath: string): boolean {
  return basePath === "/" && (origin === LOCAL_PLAN_ORIGIN || origin === "http://127.0.0.1:8080");
}

/** A loopback popup may have lost its opener when crossing COOP boundaries.
 * Bind the one-use return channel to the random OAuth state and same origin. */
export function handleChatGPTCallback(): boolean {
  if (location.pathname !== CALLBACK || !supportsChatGPTPlan(location.origin, import.meta.env.BASE_URL)) return false;
  const query = location.search;
  history.replaceState(null, "", CALLBACK);
  const state = new URLSearchParams(query).get("state");
  const root = document.getElementById("app")!;
  root.textContent = "Sign-in did not complete. Close this window and return to Airship.";
  if (!state || !/^[A-Za-z0-9_-]{43}$/u.test(state) || query.length > 16384 || window.top !== window) return true;
  const channel = new BroadcastChannel("airship-chatgpt-" + state);
  const deadline = setTimeout(() => channel.close(), 10000);
  channel.onmessage = (event) => {
    if (event.data !== "received") return;
    clearTimeout(deadline);
    channel.close();
    root.textContent = "Return to Airship to check the sign-in result. You can close this window.";
    window.close();
  };
  channel.postMessage(query);
  return true;
}
