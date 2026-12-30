import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64Url } from "../core/hash";
import * as keyring from "../storage/local-device-keyring";
import { googleDriveNamespace } from "../storage/google-drive-workspace";
import { WorkspaceRecoveryMaterial } from "./recovery";
import { enrollVaultPasskey, passkeyMessage, passkeyUnavailableReason, unlockVaultPasskey } from "./passkey";
import { lastVaultDestination, rememberVaultDestination } from "./last-destination";

// A deterministic ceremony boundary. Chromium exercises real WebAuthn in
// e2e/vault-passkey.spec.ts; these cases cover refusals a user cannot script.
class TestCredential {
  readonly type = "public-key";
  get id() { return toBase64Url(new Uint8Array(this.rawId)); }
  constructor(readonly rawId: ArrayBuffer, readonly response: object, readonly getClientExtensionResults: () => object) {}
}

describe("browser passkey custody", () => {
  const partition = "personal";
  const local = { provider: "local-device", partition } as const;
  let store: keyring.MemoryLocalDeviceKeyHandleStore;
  let signal: AbortSignal;
  let recovery: string;
  let root: keyring.LocalDeviceWorkspaceKey;
  let fault = "";
  let prf: Uint8Array;
  const origin = "https://airship.test";

  async function ceremony(options: CredentialCreationOptions | CredentialRequestOptions, create: boolean) {
    const request = options.publicKey!;
    if (fault === "cancelled") throw new DOMException("private detail", "NotAllowedError");
    const id = new Uint8Array([1, 2, !create && fault === "different credential" ? 0 : 3]);
    const challenge = new Uint8Array(request.challenge as ArrayBuffer);
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({
      type: create ? "webauthn.create" : "webauthn.get",
      challenge: fault === "challenge" ? "" : toBase64Url(challenge),
      origin: fault === "origin" ? "https://other.test" : origin,
    }));
    const data = new Uint8Array(58);
    data.set(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
      fault === "RP ID" ? "other.test" : "airship.test",
    ))));
    data[32] = (create ? 64 : 0) | (fault === "UV" ? 1 : 5);
    if (create) {
      expect((request as PublicKeyCredentialCreationOptions).authenticatorSelection?.userVerification).toBe("required");
      data[54] = id.byteLength;
      data.set(id, 55);
    } else {
      expect((request as PublicKeyCredentialRequestOptions).userVerification).toBe("required");
      const salt = request.extensions?.prf?.eval?.first as Uint8Array<ArrayBuffer>;
      prf = new Uint8Array(await crypto.subtle.digest("SHA-256", salt)).slice(fault === "short output" ? 1 : 0);
    }
    return new TestCredential(id.buffer, { clientDataJSON, authenticatorData: data, getAuthenticatorData: () => data },
      () => fault === "ignored" ? {} : { prf: create
        ? { enabled: fault !== "disabled" }
        : { results: { first: prf.buffer } } });
  }

  beforeEach(async () => {
    fault = "";
    signal = new AbortController().signal;
    store = new keyring.MemoryLocalDeviceKeyHandleStore();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("location", new URL(origin));
    vi.stubGlobal("PublicKeyCredential", TestCredential);
    vi.stubGlobal("navigator", { credentials: {
      create: (options: CredentialCreationOptions) => ceremony(options, true),
      get: (options: CredentialRequestOptions) => ceremony(options, false),
    } });
    vi.spyOn(keyring, "authenticateLocalAuthority").mockResolvedValue();
    vi.spyOn(keyring, "loadPasskeySlot").mockImplementation((slot) => store.load(slot));
    vi.spyOn(keyring, "installPasskey").mockImplementation((record, prior) => store.installPasskey(record, prior));
    const enrollment = await keyring.prepareLocalDeviceWorkspaceKeyEnrollment({
      partition, store, initializeAuthority: async () => undefined,
    });
    recovery = enrollment.recoveryKey;
    root = await enrollment.commit({ recoveryKeySavedAcknowledged: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("replaces automatic unlock, clears PRF, and never silently restores automatic unlock after recovery", async () => {
    await enrollVaultPasskey(local, recovery, signal);
    const record = await store.load(partition);
    expect(record?.version).toBe(2);
    expect(record).not.toHaveProperty("handle");
    expect(JSON.stringify(record)).not.toContain(recovery.split(".")[1]);
    expect(prf.every((byte) => byte === 0)).toBe(true);
    await expect(keyring.openLocalDeviceWorkspaceKey({ partition, store })).resolves.toBeUndefined();
    await expect(keyring.openLocalDeviceWorkspaceKeyForReturn({ partition, store })).resolves.toBe("locked");
    const unlocked = await unlockVaultPasskey(signal, partition);
    expect(await unlocked.key.opaqueObjectId("id")).toBe(await root.key.opaqueObjectId("id"));
    expect(unlocked.key.persistedHandle().extractable).toBe(false);
    const recovered = await keyring.importLocalDeviceWorkspaceRecoveryKey({
      partition, store, recoveryKey: recovery, authenticateAuthority: async () => undefined,
    });
    expect(recovered.custody).toBe("passkey");
    await expect(keyring.openLocalDeviceWorkspaceKeyForReturn({ partition, store })).resolves.toBe("locked");
    await expect(keyring.openLocalDeviceWorkspaceKey({ partition, store })).resolves.toBeUndefined();
    expect(await store.load(partition)).toBe(record);
  });

  it.each(["cancelled", "ignored", "disabled", "different credential", "UV", "RP ID", "origin", "challenge", "short output"])(
    "does not replace the prior key if verification fails: %s", async (problem) => {
      fault = problem;
      await expect(enrollVaultPasskey(local, recovery, signal)).rejects.toThrow();
      expect((await store.load(partition))?.version).toBe(1);
      expect(passkeyMessage(new DOMException("private detail", "NotAllowedError"))).not.toContain("private detail");
    },
  );

  it("rejects mismatched Drive keys and requires the same rediscovered Drive folder", async () => {
    const material = await WorkspaceRecoveryMaterial.generate();
    const drive = { provider: "google-drive", namespace: await googleDriveNamespace(root.key), workspaceFolderId: "folder1" } as const;
    await expect(enrollVaultPasskey(drive, material.displayValue, signal)).rejects.toThrow("does not match");
    material.clear();
    await enrollVaultPasskey(drive, recovery, signal);
    const result = await unlockVaultPasskey(signal);
    const workspace = { ...drive, workspaceName: "Vault", rootFolderId: "r", segmentsFolderId: "s", namespaceId: drive.namespace };
    await expect(result.checkDrive(workspace)).resolves.toBeUndefined();
    await expect(result.checkDrive({ ...workspace, workspaceFolderId: "folder2" })).rejects.toThrow("different workspace");
    expect((await store.load(partition))?.version).toBe(1);
  });

  it.each(["target", "salt", "createdAt", "nonce", "ciphertext"] as const)(
    "will not open a wrapper after a change to %s", async (field) => {
      await enrollVaultPasskey(local, recovery, signal);
      const record = (await store.load(partition)) as keyring.PasskeyRecord;
      const changed = (record[field][0] === "A" ? "B" : "A") + record[field].slice(1);
      await store.installPasskey({ ...record, [field]: changed }, record);
      await expect(unlockVaultPasskey(signal, partition)).rejects.toThrow();
    },
  );

  it("blocks accidental replacement by another tab and refuses cancelled ceremonies", async () => {
    const prior = await store.load(partition);
    await enrollVaultPasskey(local, recovery, signal);
    const record = (await store.load(partition)) as keyring.PasskeyRecord;
    await expect(store.installPasskey(record, prior)).rejects.toThrow("Another tab");
    await expect(enrollVaultPasskey(local, recovery, AbortSignal.abort())).rejects.toThrow();
    expect(await store.load(partition)).toBe(record);
  });

  it("explains an unsupported context and remembers only a destination, never a login", async () => {
    vi.stubGlobal("isSecureContext", false);
    expect(await passkeyUnavailableReason()).toContain("secure");
    let value: string | undefined;
    vi.stubGlobal("localStorage", { setItem: (_key: string, item: string) => { value = item; }, getItem: () => value });
    expect(lastVaultDestination()).toBeUndefined();
    rememberVaultDestination("google-drive");
    expect(value).toBe("google-drive");
    expect(lastVaultDestination()).toBe("google-drive");
    value = "other";
    expect(lastVaultDestination()).toBeUndefined();
  });
});
