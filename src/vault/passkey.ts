import { ownedArrayBuffer } from "../core/bytes";
import { fromBase64Url, toBase64Url } from "../core/hash";
import { WorkspaceRootKey } from "../storage/encrypted-envelope";
import { googleDriveNamespace, type GoogleDriveWorkspace } from "../storage/google-drive-workspace";
import {
  authenticateLocalAuthority, DRIVE_PASSKEY_SLOT, installPasskey, loadPasskeySlot,
  type PasskeyRecord,
} from "../storage/local-device-keyring";
import { recoverySeed } from "./recovery";

export type PasskeyDestination =
  | Readonly<{ provider: "local-device"; partition: string }>
  | Readonly<{ provider: "google-drive"; namespace: string; workspaceFolderId: string }>;

const encoder = new TextEncoder();
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const unavailable = "Passkey encryption is unavailable here. Use your recovery key.";
const invalid = "Passkey verification failed. Try again or use your recovery key.";

export async function passkeyStatus(localPartition?: string) {
  const [slot, reason] = await Promise.all([
    loadPasskeySlot(localPartition ?? DRIVE_PASSKEY_SLOT),
    passkeyUnavailableReason(),
  ]);
  return { linked: slot?.version === 2, reason };
}

export async function passkeyUnavailableReason(): Promise<string | undefined> {
  if (!globalThis.isSecureContext || window.top !== window.self || !window.location.hostname) {
    return "Passkeys require a secure, top-level page. Use your recovery key.";
  }
  if (/^(?:[\d.]+|\[.+\])$/u.test(location.hostname)) {
    return "This IP address cannot use passkeys. Use your recovery key here. A hostname such as localhost has separate browser storage.";
  }
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials?.create
    || !navigator.credentials.get || !crypto.subtle || typeof indexedDB === "undefined") return unavailable;
  // Older clients may not expose a capability inventory. The actual ceremony,
  // not this hint, decides whether the specific authenticator supports PRF.
  const capabilities = await PublicKeyCredential.getClientCapabilities?.().catch(() => undefined);
  if (capabilities?.["extension:prf"] === false) return unavailable;
  return undefined;
}

/** Do not expose DOMException details or attacker-controlled provider strings. */
export function passkeyMessage(error: unknown): string {
  if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
    return "Passkey request cancelled or not allowed. Retry or use your recovery key.";
  }
  if (error instanceof DOMException && ["NotSupportedError", "SecurityError"].includes(error.name)) return unavailable;
  return error instanceof PasskeyError ? error.message : invalid;
}

class PasskeyError extends Error {}

function bytes(value: string, length?: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,1364}$/u.test(value)) throw new PasskeyError(invalid);
  const decoded = new Uint8Array(fromBase64Url(value));
  if ((length && length !== decoded.length) || toBase64Url(decoded) !== value) throw new PasskeyError(invalid);
  return decoded;
}

// This is a local decryption ceremony, not a server identity assertion. The
// authenticated ciphertext below requires the exact credential's PRF output.
async function checkedCredential(
  credential: Credential | null,
  challenge: Uint8Array,
  expectedId?: string,
): Promise<PublicKeyCredential> {
  if (!(credential instanceof PublicKeyCredential) || credential.type !== "public-key"
    || credential.id !== toBase64Url(new Uint8Array(credential.rawId))
    || (expectedId && credential.id !== expectedId)) throw new PasskeyError(invalid);
  const response = credential.response;
  const data = JSON.parse(new TextDecoder().decode(response.clientDataJSON));
  if (data.type !== (expectedId ? "webauthn.get" : "webauthn.create")
    || data.challenge !== toBase64Url(challenge) || data.origin !== location.origin
    || data.crossOrigin || data.topOrigin) throw new PasskeyError(invalid);
  const auth = new Uint8Array(expectedId
    ? (response as AuthenticatorAssertionResponse).authenticatorData
    : (response as AuthenticatorAttestationResponse).getAuthenticatorData());
  const rp = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(location.hostname)));
  // rpIdHash, then UP (bit 0) and UV (bit 2). Check the attested ID as well.
  if (auth.length < 37 || !rp.every((byte, i) => auth[i] === byte) || (auth[32] & 5) !== 5) {
    throw new PasskeyError(invalid);
  }
  if (!expectedId && (!(auth[32] & 64) || auth.length < 55
    || ((auth[53] << 8) | auth[54]) !== credential.rawId.byteLength
    || toBase64Url(auth.subarray(55, 55 + credential.rawId.byteLength)) !== credential.id)) {
    throw new PasskeyError(invalid);
  }
  return credential;
}

async function register(drive: boolean, signal: AbortSignal): Promise<string> {
  const challenge = random(32);
  const name = drive ? "Google Drive Vault" : "Local Device Vault";
  const created = await checkedCredential(await navigator.credentials.create({
    signal,
    publicKey: {
      challenge,
      rp: { name: "Airship", id: location.hostname },
      user: { id: random(32), name, displayName: name },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      extensions: { prf: {} },
      attestation: "none",
    },
  }), challenge);
  if (created.getClientExtensionResults().prf?.enabled !== true) throw new PasskeyError(unavailable);
  return created.id;
}

async function wrappingKey(credentialId: string, salt: string, signal: AbortSignal): Promise<CryptoKey> {
  const challenge = random(32);
  const assertion = await checkedCredential(await navigator.credentials.get({
    signal,
    publicKey: {
      challenge, rpId: location.hostname, userVerification: "required",
      allowCredentials: [{ type: "public-key", id: bytes(credentialId) }],
      extensions: { prf: { eval: { first: bytes(salt, 32) } } },
    },
  }), challenge, credentialId);
  const value = assertion.getClientExtensionResults().prf?.results?.first;
  if (!value) throw new PasskeyError(unavailable);
  const output = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
  try {
    if (output.byteLength !== 32) throw new PasskeyError(invalid);
    return await crypto.subtle.importKey("raw", output, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    output.fill(0);
  }
}

function params(record: Omit<PasskeyRecord, "ciphertext">) {
  bytes(record.target, 32);
  return {
    name: "AES-GCM",
    iv: bytes(record.nonce, 12),
    additionalData: encoder.encode(JSON.stringify([
      "airship/passkey-prf/aes-256-gcm/wrk-v1", record.version, location.origin, record.partition,
      record.target, record.createdAt, record.credentialId, record.salt,
    ])),
  };
}

function target(key: WorkspaceRootKey, partition: string, folder = ""): Promise<string> {
  return key.opaqueObjectId(`airship/passkey-target/v1\0${partition}\0${folder}`);
}

export async function checkLocalRestoreKey(partition: string, key: WorkspaceRootKey): Promise<void> {
  const slot = await loadPasskeySlot(partition);
  if (slot?.version === 2 && await target(key, partition) !== slot.target) {
    throw new Error("The backup recovery key conflicts with this browser’s passkey-linked Vault.");
  }
}

async function unwrap(record: PasskeyRecord, wrapping: CryptoKey): Promise<WorkspaceRootKey> {
  const seed = new Uint8Array(await crypto.subtle.decrypt(params(record), wrapping, bytes(record.ciphertext, 48)));
  try {
    return await WorkspaceRootKey.import(seed);
  } finally {
    seed.fill(0);
  }
}

/** Enroll only after adoption. An already-open non-extractable key cannot export its seed. */
export async function enrollVaultPasskey(destination: PasskeyDestination, recovery: string, signal: AbortSignal): Promise<void> {
  const drive = destination.provider === "google-drive";
  const partition = drive ? DRIVE_PASSKEY_SLOT : destination.partition;
  const prior = await loadPasskeySlot(partition);
  let seed: Uint8Array;
  try {
    seed = recoverySeed(recovery);
  } catch {
    throw new PasskeyError("Paste the saved recovery key for this Vault.");
  }
  try {
    const key = await WorkspaceRootKey.import(seed);
    if (drive) {
      if (await googleDriveNamespace(key) !== destination.namespace) {
        throw new PasskeyError("That recovery key does not match the connected Google Drive workspace.");
      }
    } else {
      await authenticateLocalAuthority(key, partition).catch(() => {
        throw new PasskeyError("That recovery key could not open this Local Device Vault.");
      });
    }
    signal.throwIfAborted();
    const credentialId = await register(drive, signal);
    const salt = toBase64Url(random(32));
    const wrapping = await wrappingKey(credentialId, salt, signal);
    const metadata = {
      version: 2 as const, partition, createdAt: new Date().toISOString(), credentialId, salt,
      nonce: toBase64Url(random(12)), target: await target(key, partition, drive ? destination.workspaceFolderId : ""),
    };
    const encrypted = await crypto.subtle.encrypt(params(metadata), wrapping, ownedArrayBuffer(seed));
    const record = { ...metadata, ciphertext: toBase64Url(new Uint8Array(encrypted)) };
    const check = await unwrap(record, wrapping);
    if (await target(check, partition, drive ? destination.workspaceFolderId : "") !== record.target) {
      throw new PasskeyError(invalid);
    }
    signal.throwIfAborted();
    await installPasskey(record, prior).catch(() => {
      throw new PasskeyError("This browser could not save the passkey link. Reopen the Vault and try again.");
    });
  } finally {
    seed.fill(0);
  }
}

export async function unlockVaultPasskey(signal: AbortSignal, partition = DRIVE_PASSKEY_SLOT) {
  const record = await loadPasskeySlot(partition);
  if (record?.version !== 2) throw new PasskeyError("No passkey link was found here. Use your recovery key.");
  const key = await unwrap(record, await wrappingKey(record.credentialId, record.salt, signal));
  signal.throwIfAborted();
  if (partition !== DRIVE_PASSKEY_SLOT && await target(key, partition) !== record.target) throw new PasskeyError(invalid);
  return {
    key,
    async checkDrive(workspace: GoogleDriveWorkspace) {
      if (partition !== DRIVE_PASSKEY_SLOT || await target(key, partition, workspace.workspaceFolderId) !== record.target) {
        throw new PasskeyError("Google Drive returned a different workspace. Check the account and recovery key.");
      }
    },
  };
}
