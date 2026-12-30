import { type WorkspacePort } from "../../workspace/contracts";

/**
 * The unsent draft, kept in the same store as the transcript it belongs to.
 *
 * Measured in the Journey Atlas with the encrypted Local Device Vault active:
 * `textarea.value` before reload was "and one more thing I still need to check
 * before Friday"; after reload `""`; after a full browser restart `""`. Same
 * URL, same conversation restored, no notice. The person had paid for
 * durability and the one thing they had not finished saying was the one thing
 * Airship threw away.
 *
 * `thread-draft.ts` keeps the fast copy in `sessionStorage`, which is the right
 * home for a page-memory session — tab-scoped text under a posture whose own
 * claim is "Ephemeral · this page only". It is the wrong home for a session
 * whose journal is durable and encrypted, and `localStorage` would be worse
 * still: plaintext on disk under a chip that reads "Encrypted · this device"
 * is a weaker durability boundary than the screen claims. So the durable copy goes
 * through the adopted Vault's own workspace port, encrypted by the same
 * envelope as everything else it holds, under the reserved `.airship` tree that
 * `isWorkspaceControlPlanePath` already keeps out of retrieval, Git and the
 * file view.
 *
 * The caller passes the *Profile's* workspace port rather than the storage
 * authority: profiles are real silos, and a draft is as profile-local as the
 * conversation it belongs to. A local-folder mount can replace the outer port
 * while retaining the same Profile backing. The write queue therefore resolves
 * that stable backing before it serializes a physical draft path.
 */

/** Reserved, control-plane, and therefore invisible to model context and Git. */
export const DURABLE_DRAFT_ROOT = "/workspace/.airship/composer-drafts/v1";

/**
 * The same ceiling `thread-draft.ts` applies to the tab-scoped copy. It is
 * restated rather than imported because the two modules are owned by different
 * passes; if they are ever merged, this is the constant to delete.
 */
const MAX_DRAFT_CHARS = 100_000;

const draftWrites = new WeakMap<WorkspacePort, Map<string, Promise<void>>>();

type DraftWriteAddress = Readonly<{ authority: WorkspacePort; namespace: string }>;

function workspaceBacking(port: WorkspacePort): WorkspacePort | undefined {
  const backing = (port as Partial<{ backing: unknown }>).backing;
  if (!backing || typeof backing !== "object") return undefined;
  const candidate = backing as Partial<WorkspacePort>;
  return (
    typeof candidate.read === "function"
    && typeof candidate.list === "function"
    && typeof candidate.write === "function"
    && typeof candidate.remove === "function"
  ) ? candidate as WorkspacePort : undefined;
}

/**
 * Resolve the physical authority and Profile namespace that identify a path.
 *
 * Folder mounts and encryption decorators may replace their outer objects.
 * Profile ports can also be reconstructed over the same backing authority
 * during storage publication. Walking every ordinary `backing` decorator and
 * retaining the first Profile `backingRoot` makes all of those wrappers share
 * one queue without serializing a different Profile's path.
 */
function draftWriteAddress(port: WorkspacePort): DraftWriteAddress {
  const seen = new Set<WorkspacePort>();
  let authority = port;
  let namespace = "";
  while (!seen.has(authority)) {
    seen.add(authority);
    const backingRoot = (authority as Partial<{ backingRoot: unknown }>).backingRoot;
    if (!namespace && typeof backingRoot === "string") namespace = backingRoot;
    const backing = workspaceBacking(authority);
    if (!backing) break;
    authority = backing;
  }
  return Object.freeze({ authority, namespace });
}

function enqueueDraftWrite<T>(
  port: WorkspacePort,
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const { authority, namespace } = draftWriteAddress(port);
  const writeKey = `${namespace}\0${sessionId}`;
  let writes = draftWrites.get(authority);
  if (!writes) {
    writes = new Map();
    draftWrites.set(authority, writes);
  }
  const result = (writes.get(writeKey) ?? Promise.resolve()).then(operation);
  const settled = result.then(() => undefined, () => undefined);
  writes.set(writeKey, settled);
  void settled.then(() => {
    if (writes?.get(writeKey) === settled) writes.delete(writeKey);
  });
  return result;
}

export function durableDraftPath(sessionId: string): string {
  // Conversation identities are opaque UUIDs, but encoding keeps a future
  // identity scheme from writing a path separator into the reserved tree.
  return `${DURABLE_DRAFT_ROOT}/${encodeURIComponent(sessionId)}.json`;
}

export type DurableDraftRecord = Readonly<{ prompt: string; claim?: string }>;

/**
 * Persist the first edit immediately, then coalesce a burst. Flush the last
 * edit against its original authority on navigation or page hide, never
 * against whatever session happened to replace it. Sending clears promptly.
 */
export function createDurableDraftWriter(
  port: WorkspacePort,
  sessionId: string,
  saved: string,
  mayWrite: () => boolean,
) {
  let latest = saved;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (latest !== saved && mayWrite()) {
      saved = latest;
      void writeDurableDraft(port, sessionId, latest);
    }
  };
  const onVisibility = () => { if (document.hidden) flush(); };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", onVisibility);
  return {
    update(prompt: string) {
      if (latest === prompt) return;
      latest = prompt;
      if (!prompt || timer === undefined) {
        flush();
        if (prompt) timer = setTimeout(flush, 700);
      }
    },
    close() {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    },
  };
}

export function readDurableDraftRecord(
  port: WorkspacePort,
  sessionId: string,
): Promise<DurableDraftRecord> {
  return enqueueDraftWrite(port, sessionId, async () => {
    try {
      const file = await port.read(durableDraftPath(sessionId));
      if (!file) return Object.freeze({ prompt: "" });
      const parsed: unknown = JSON.parse(file.content);
      if (typeof parsed !== "object" || parsed === null) return Object.freeze({ prompt: "" });
      const prompt = (parsed as Record<string, unknown>).prompt;
      const claim = (parsed as Record<string, unknown>).claim;
      return Object.freeze({
        prompt: typeof prompt === "string" ? prompt.slice(0, MAX_DRAFT_CHARS) : "",
        ...(typeof claim === "string" ? { claim } : {}),
      });
    } catch {
      return Object.freeze({ prompt: "" });
    }
  });
}

export async function readDurableDraft(
  port: WorkspacePort,
  sessionId: string,
  consumed?: (claim: string) => boolean,
): Promise<string> {
  const record = await readDurableDraftRecord(port, sessionId);
  if (record.claim && consumed?.(record.claim)) {
    void clearClaimedDurableDraft(port, sessionId, record.claim);
    return "";
  }
  return record.prompt;
}

export function writeDurableDraft(
  port: WorkspacePort,
  sessionId: string,
  prompt: string,
  claim?: string,
): Promise<string | undefined> {
  return enqueueDraftWrite(port, sessionId, async () => {
    const path = durableDraftPath(sessionId);
    try {
      if (!prompt) {
        await port.remove(path);
        return undefined;
      }
      return (await port.write(path, JSON.stringify({
        prompt: prompt.slice(0, MAX_DRAFT_CHARS),
        ...(claim ? { claim } : {}),
      }))).revision;
    } catch {
      // Quota, conflict and absent-remove failures never change the composer.
      return undefined;
    }
  });
}

/** Remove one cross-authority logical claim after all older writes settle. */
export function clearClaimedDurableDraft(
  port: WorkspacePort,
  sessionId: string,
  claim: string,
): Promise<void> {
  return enqueueDraftWrite(port, sessionId, async () => {
    const path = durableDraftPath(sessionId);
    try {
      const file = await port.read(path);
      if (!file) return;
      const parsed: unknown = JSON.parse(file.content);
      if (
        typeof parsed !== "object"
        || parsed === null
        || (parsed as Record<string, unknown>).claim !== claim
      ) return;
      await port.remove(path, { expectedRevision: file.revision });
    } catch {
      // A newer logical claim or authority wins over this exact cleanup.
    }
  });
}
