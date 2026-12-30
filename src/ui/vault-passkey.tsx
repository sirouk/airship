import { useEffect, useRef, useState } from "preact/hooks";
import type { PasskeyDestination } from "../vault/passkey";

type Availability = { linked: boolean; reason?: string };

/** WebAuthn requires a domain. Never transfer parameters or the current workspace. */
export function LoopbackPasskeyHint() {
  if (typeof location === "undefined" || !["127.0.0.1", "[::1]"].includes(location.hostname)) return null;
  const url = new URL(location.origin);
  url.hostname = "localhost";
  url.pathname = location.pathname;
  url.hash = "vault";
  return <p>Passkeys need a hostname. <a href={url.href} target="_blank" rel="noopener noreferrer">Open localhost for new setup</a>
    {" "}in a new tab. This origin’s Local Device data and passkey links won’t follow. Moving local data requires an encrypted backup and the recovery key. Set up passkeys again there.</p>;
}

/** Consult local metadata only; never open a WebAuthn prompt on page load. */
export function useVaultPasskey(enabled: boolean, localPartition?: string) {
  const [availability, setAvailability] = useState<Availability>();
  useEffect(() => {
    setAvailability(undefined);
    if (!enabled) return;
    let active = true;
    void import("../vault/passkey").then((api) => api.passkeyStatus(localPartition)).then((status) => {
      if (active) setAvailability(status);
    }).catch(() => {
      if (active) setAvailability({ linked: false, reason: "Passkey storage could not be checked in this browser." });
    });
    return () => { active = false; };
  }, [enabled, localPartition]);
  return availability;
}

/** The caller passes only the active destination, never a secret or key handle. */
export function VaultPasskeySettings({ destination }: Readonly<{ destination: PasskeyDestination }>) {
  const local = destination.provider === "local-device";
  const status = useVaultPasskey(true, local ? destination.partition : undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<AbortController>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const linked = saved || status?.linked;

  useEffect(() => () => pending.current?.abort(), []);

  async function enroll() {
    if (pending.current || !input.current) return;
    const recovery = input.current.value.trim();
    input.current.value = "";
    if (!recovery) { setError("Enter your saved recovery key first."); return; }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const api = await import("../vault/passkey");
      await api.enrollVaultPasskey(destination, recovery, controller.signal).catch((reason) => {
        throw new Error(api.passkeyMessage(reason));
      });
      if (controller.signal.aborted) return;
      setSaved(true);
      setOpen(false);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Passkey setup failed.");
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (!status) return null;
  return <section class="vault-passkey" aria-label="Passkey unlock">
    <strong>{linked ? "Passkey linked in this browser" : "Unlock with a passkey next time"}</strong>
    <p>{local
      ? linked ? "This Vault now needs your passkey or recovery key to reopen." : "Replace automatic opening with a passkey prompt in this browser."
      : "Google still asks you to sign in. Only one Drive passkey link is saved in this browser."} Keep your recovery key; clearing site data removes this link.</p>
    {status.reason ? <><p>{status.reason}</p><LoopbackPasskeyHint /></> : open ? <>
      <label>Confirm with your saved recovery key
        <textarea ref={input} rows={2} maxLength={128} autoComplete="off" autoCapitalize="none"
          spellcheck={false} disabled={busy} data-lpignore="true" data-1p-ignore="true" />
      </label>
      <p>Your device will ask you to create and then verify the passkey.
        {linked ? " This replaces the previous link here, not the credential in your passkey manager." : ""}</p>
      <div class="vault-view__actions">
        <button type="button" disabled={busy} onClick={() => void enroll()}>{busy ? "Waiting for verification…" : "Create passkey"}</button>
        <button type="button" class="vault-view__button--quiet" disabled={busy}
          onClick={() => { setError(undefined); setOpen(false); }}>Cancel</button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </> : <div class="vault-view__actions">
      <button type="button" class="vault-view__button--secondary" onClick={() => setOpen(true)}>
        {linked ? "Replace passkey link" : "Set up a passkey"}
      </button>
      {saved ? <span role="status">Passkey verified and saved.</span> : null}
    </div>}
  </section>;
}
