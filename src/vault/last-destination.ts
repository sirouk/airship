export type DurableDestination = "local-device" | "google-drive";

// A navigation hint, not a setting: disconnect still selects page memory.
// Never keep an account, folder, key, or grant alongside this marker.
const KEY = "airship.last-vault.v1";

export function rememberVaultDestination(provider: DurableDestination): void {
  try {
    localStorage.setItem(KEY, provider);
  } catch {
    // Storage policy may block this hint independently of Vault adoption.
  }
}

export function lastVaultDestination(): DurableDestination | undefined {
  try {
    const value = localStorage.getItem(KEY);
    return value === "local-device" || value === "google-drive" ? value : undefined;
  } catch {
    return undefined;
  }
}
