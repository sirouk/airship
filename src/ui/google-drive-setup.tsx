import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { loadDeferredCapabilities } from "../load-deferred-capabilities";
import { isDeployableGoogleOAuthClientId } from "../storage/google-drive-configuration";
import type { GoogleIdentityServicesAuthorizer, MemoryOnlyGoogleAccessTokenProvider } from "../storage/google-drive-auth";
import type { ConfigureGoogleDriveVaultRequest } from "../vault";
import type { JSX } from "preact";
import { recoverySeed, type WorkspaceRecoveryMaterial } from "../vault/recovery";
import { LoopbackPasskeyHint, useVaultPasskey } from "./vault-passkey";
import "./google-drive-setup.css";

/**
 * The recovery key, grouped in fours so it can be transcribed and checked.
 *
 * Grouping is layout, never content: the spans carry no separator character,
 * so `output.textContent` is still the exact key a caller pastes back in.
 *
 * It lives here rather than in a shared module because the Local Device panel
 * is one of exactly five separately budgeted local-storage packs
 * (`scripts/release-gate.mjs:1088`); importing across that boundary would make
 * a Google Drive connection download the whole device-custody surface. The
 * loopback S3 panel ships in this same deferred pack, so it imports it.
 */
export function RecoveryKeyGroups({ value }: Readonly<{ value: string }>): JSX.Element {
  const separator = value.indexOf(".");
  const prefix = separator >= 0 ? value.slice(0, separator + 1) : "";
  const body = separator >= 0 ? value.slice(separator + 1) : value;
  const groups: string[] = [];
  for (let index = 0; index < body.length; index += 4) groups.push(body.slice(index, index + 4));
  return (
    <>
      {prefix ? <span class="recovery-key__prefix">{prefix}</span> : null}
      {groups.map((group, index) => <span class="recovery-key__group" key={`${index}:${group}`}>{group}</span>)}
    </>
  );
}

export function GoogleDriveSetup({ onConfigure }: Readonly<{
  onConfigure(request: ConfigureGoogleDriveVaultRequest): void;
}>) {
  const clientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() ?? "";
  /**
   * Whether this build can open a Drive workspace at all — the same predicate
   * `GoogleIdentityServicesAuthorizer` enforces at construction, so the panel
   * cannot offer a connect flow that the authorizer will reject. A non-empty
   * but malformed client ID used to pass the truthiness check here, render the
   * whole connect flow, and then park its primary button on "Preparing Google
   * sign-in…" forever because `prepare()` never resolved.
   */
  const available = isDeployableGoogleOAuthClientId(clientId);
  const [folderName, setFolderName] = useState("Airship Workspace");
  const [recovery, setRecovery] = useState<WorkspaceRecoveryMaterial>();
  const [importedRecovery, setImportedRecovery] = useState("");
  const [showImportedRecovery, setShowImportedRecovery] = useState(false);
  const [saved, setSaved] = useState(false);
  const [gis, setGis] = useState<"loading" | "ready" | "failed">("loading");
  const prepared = gis === "ready";
  const [preparation, setPreparation] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const passkey = useVaultPasskey(available);
  const unlocking = useRef<AbortController>();
  const unlocked = useRef<Awaited<ReturnType<typeof import("../vault/passkey").unlockVaultPasskey>>>();
  const [passkeyReady, setPasskeyReady] = useState(false);
  const authorityHandedOff = useRef(false);
  const session = useMemo(() => ({ current: undefined as undefined | {
    provider: MemoryOnlyGoogleAccessTokenProvider;
    authorizer: GoogleIdentityServicesAuthorizer;
  } }), []);

  useEffect(() => {
    if (!available) return;
    let current = true;
    setGis("loading");
    setStatus(undefined);
    void loadDeferredCapabilities().then(async (capabilities) => {
      if (!current) return;
      const provider = new capabilities.MemoryOnlyGoogleAccessTokenProvider();
      const authorizer = new capabilities.GoogleIdentityServicesAuthorizer(clientId, provider);
      session.current = { provider, authorizer };
      await authorizer.prepare();
      if (current) setGis("ready");
    }).catch(() => { if (current) setGis("failed"); });
    return () => {
      current = false;
      unlocking.current?.abort();
      unlocked.current = undefined;
      // After a successful handoff the coordinator owns credential cleanup.
      // Resetting here would revoke the page-memory token between configure
      // and the mandatory live probe as this setup surface unmounts.
      if (!authorityHandedOff.current) session.current?.authorizer.reset();
      session.current = undefined;
    };
  }, [available, clientId, preparation, session]);

  useEffect(() => () => recovery?.clear(), [recovery]);

  // Keep Google consent a separate user gesture. A successful local unlock
  // grants no Drive authority, and GIS may need to open a popup immediately.
  async function unlock(): Promise<void> {
    if (busy || !passkey?.linked || passkey.reason) return;
    const controller = new AbortController();
    unlocking.current = controller;
    setBusy(true);
    setStatus(undefined);
    setImportedRecovery("");
    setShowImportedRecovery(false);
    try {
      const api = await import("../vault/passkey");
      const result = await api.unlockVaultPasskey(controller.signal).catch((error) => {
        if (!controller.signal.aborted) setStatus(api.passkeyMessage(error));
      });
      if (!result || controller.signal.aborted) return;
      unlocked.current = result;
      setPasskeyReady(true);
    } catch {
      if (!controller.signal.aborted) setStatus("Passkey unlock failed. Use your saved recovery key.");
    } finally {
      unlocking.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function generateRecovery(): Promise<void> {
    recovery?.clear();
    const capabilities = await loadDeferredCapabilities();
    setRecovery(await capabilities.WorkspaceRecoveryMaterial.generate());
    setImportedRecovery("");
    setShowImportedRecovery(false);
    setSaved(false);
  }

  function recoverExisting(): void {
    unlocked.current = undefined;
    setPasskeyReady(false);
    recovery?.clear();
    setRecovery(undefined);
    setImportedRecovery("");
    setShowImportedRecovery(false);
    setSaved(false);
    setStatus(undefined);
  }

  async function connect(): Promise<void> {
    const preparedSession = session.current;
    if (!preparedSession || !prepared) { setStatus("Google sign-in is not ready yet."); return; }
    const returned = unlocked.current;
    if (!returned && !recovery && !importedRecovery.trim()) { setStatus("Generate or import the workspace recovery key first."); return; }
    if (recovery && !saved) { setStatus("Confirm that the one-time recovery key is saved before connecting."); return; }
    setBusy(true);
    setStatus("Waiting for Google account consent…");
    try {
      // GIS must open the account chooser in the original click. In particular
      // don't spend its user activation waiting for a Web Crypto key import.
      if (!returned && !recovery) recoverySeed(importedRecovery).fill(0);
      await preparedSession.authorizer.authorize({ selectAccount: true });
      if (preparedSession !== session.current) return;
      const capabilities = await loadDeferredCapabilities();
      const workspaceKey = returned?.key ?? recovery?.workspaceKey ?? await capabilities.importWorkspaceRecoveryKey(importedRecovery);
      setStatus("Opening the encrypted Airship workspace in Google Drive…");
      const identity = await capabilities.readGoogleAccountIdentity(preparedSession.provider);
      const manager = new capabilities.GoogleDriveWorkspaceManager(preparedSession.provider, workspaceKey);
      const workspace = recovery
        ? await manager.connectOrCreate(folderName)
        : await manager.connectExisting();
      await returned?.checkDrive(workspace);
      if (preparedSession !== session.current) return;
      const store = new capabilities.GoogleDriveObjectStore({
        tokenProvider: preparedSession.provider,
        workspace,
        workspaceKey,
        requireExistingIndex: !recovery,
      });
      authorityHandedOff.current = true;
      try {
        onConfigure(Object.freeze({
          workspace,
          store,
          workspaceKey,
          accountLabel: identity.email,
          // The coordinator retains this closure with the active direct store.
          // It invokes GIS only from a later Vault click/tap and replaces the
          // expiring access token in the same memory-only provider.
          reauthorize: async () => { await preparedSession.authorizer.reauthorize(identity.subject); },
          reset: () => preparedSession.authorizer.reset(),
        }));
      } catch (error) {
        authorityHandedOff.current = false;
        throw error;
      }
      recovery?.clear();
      unlocked.current = undefined;
      setPasskeyReady(false);
      setRecovery(undefined);
      setImportedRecovery("");
      setShowImportedRecovery(false);
      setStatus(`Connected ${identity.email}. Live storage verification is next.`);
    } catch (error) {
      if (!authorityHandedOff.current) preparedSession.provider.reset();
      setStatus(error instanceof Error ? error.message : "Google Drive connection failed safely.");
    } finally {
      setBusy(false);
    }
  }

  return <section class="google-drive-setup" data-available={available ? "true" : "false"} aria-labelledby="google-drive-setup-title">
    <header>
      {/* A heading is an instruction. Printing "Connect your Google Drive"
          over a build that cannot open a Drive folder tells a person to do
          something no control on the page can do, and a state chip one line
          right does not undo a heading. The heading states the state; the
          panel below states what to do instead. */}
      <h2 id="google-drive-setup-title">{available
        ? "Connect your Google Drive"
        : "Google Drive is not available in this build"}</h2>
      {available ? <p class="google-drive-setup__eyebrow">{passkeyReady || recovery ? "3. Sign in to Google" : "2. Choose a workspace"}</p> : null}
    </header>
    {/* A build with no OAuth client cannot open a Drive folder, so it does not
        claim it can. The capability sentence renders only where it is true. */}
    {available
      ? <p>Only encrypted files go into your Drive folder. Google never receives the workspace key.</p>
      /* "no usable", not "no": this state is now also reached by a deployment
         that set a malformed client ID, and telling that operator they set
         nothing would send them looking in the wrong place. */
      : <p>This deployment has no usable Google OAuth client ID, so Airship cannot open a Drive workspace. Your data is not affected: nothing has been sent to Google, and no vault state has changed.</p>}
    {!available ? <>
      <div class="google-drive-setup__actions">
        <button type="button" onClick={() => {
          const provider = document.querySelector<HTMLElement>(".vault-provider-selector button");
          provider?.scrollIntoView({ block: "center" });
          provider?.focus();
        }}>Choose another provider</button>
      </div>
      <details class="google-drive-setup__deploy">
        <summary>For the person deploying Airship — the exact build variable this needs</summary>
        {/* Not `role="alert"`: it sits inside a closed <details>, so the role
            promised an interruption that the hidden subtree can never deliver.
            The sentence is a standing deployment instruction, and the summary
            above says who it is for and what it contains. */}
        <div class="google-drive-setup__notice">
          Set <code>VITE_GOOGLE_CLIENT_ID</code> to a Google OAuth Web client ID, enable the Drive API, and allow this page origin.
        </div>
      </details>
    </> : <>
      {passkey?.linked && !recovery ? <div class="google-drive-setup__notice">
        <strong>{passkeyReady ? "Vault key unlocked" : "Return with your passkey"}</strong>
        <p>{passkeyReady ? "Choose the Google account that holds this Vault. Airship will check the original workspace before opening it."
          : passkey.reason ?? "Unlock in this browser, then sign in to Google. No Google access token was saved."}</p>
        <div class="google-drive-setup__actions">
          {passkeyReady ? <button type="button" disabled={busy} onClick={recoverExisting}>Use recovery key instead</button>
            : !passkey.reason ? <button type="button" data-vault-unlock onClick={() => void unlock()} disabled={busy || !prepared}>
              Unlock with passkey
            </button> : null}
        </div>
      </div> : null}
      {recovery ? <label>New workspace folder<input value={folderName} maxLength={120} onInput={(event) => setFolderName(event.currentTarget.value)} /></label> : null}
      {passkeyReady ? null : <div class="google-drive-setup__key">
        {recovery ? <strong>Save this key outside Airship. You’ll need it on a new device.</strong> : null}
        {/* Starting a new workspace is the first-run path, so its control leads
            the block rather than trailing the paste box as a grey afterthought. */}
        <div class="google-drive-setup__recovery-actions">
          <button type="button" onClick={() => void generateRecovery()} disabled={busy}>{recovery ? "Generate a different key" : "Create a new workspace"}</button>
          {recovery ? <button type="button" class="google-drive-setup__secondary" onClick={recoverExisting} disabled={busy}>Recover existing instead</button> : null}
        </div>
        {recovery ? <>
          <output><RecoveryKeyGroups value={recovery.displayValue} /></output>
          <label class="google-drive-setup__check"><input type="checkbox" checked={saved} onChange={(event) => setSaved(event.currentTarget.checked)} /> I saved this recovery key</label>
        </> : <>
          <strong>Recover an existing workspace</strong>
          <p>Paste your key below. A different key or account won’t create a blank replacement.</p>
          <textarea
            class={showImportedRecovery ? "" : "google-drive-setup__masked"}
            value={importedRecovery}
            onInput={(event) => setImportedRecovery(event.currentTarget.value.slice(0, 128))}
            placeholder="Paste an existing airship-wrk-v1… key"
            rows={3}
            maxLength={128}
            autoComplete="off"
            autoCapitalize="none"
            spellcheck={false}
            data-lpignore="true"
            data-1p-ignore="true"
            aria-label="Existing Airship recovery key"
          />
          <label class="google-drive-setup__check"><input type="checkbox" checked={showImportedRecovery} onChange={(event) => setShowImportedRecovery(event.currentTarget.checked)} /> Show imported recovery key</label>
        </>}
      </div>}
      {gis === "failed" ? <>
        <p class="google-drive-setup__status" role="status">Google sign-in could not be prepared. Check this deployment’s Google client ID and script policy, then retry.</p>
        <button type="button" onClick={() => setPreparation(n => n + 1)}>Retry Google sign-in preparation</button>
      </> : <div class="google-drive-setup__actions">
        <button type="button" onClick={() => void connect()} disabled={!prepared || busy}>{busy ? "Connecting…" : prepared ? passkeyReady ? "Continue with Google" : recovery ? "Create with Google Drive" : "Recover with Google Drive" : "Preparing Google sign-in…"}</button>
      </div>}
    </>}
    {status && <p class="google-drive-setup__status" role="status">{status}</p>}
    {available && <LoopbackPasskeyHint />}
    <small>OAuth tokens remain in page memory. Airship requests <code>drive.file</code>, not access to your whole Drive.</small>
  </section>;
}
