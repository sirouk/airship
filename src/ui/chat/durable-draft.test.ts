import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEntry, WorkspaceFile, WorkspacePort } from "../../workspace/contracts";
import { MemoryWorkspace } from "../../workspace/memory";
import { ProfileWorkspacePort } from "../../workspace/profile-scope";
import {
  createDurableDraftWriter,
  durableDraftPath,
  readDurableDraft,
  writeDurableDraft,
} from "./durable-draft";
import { clearAdmittedResendDraft } from "./turn-recovery";
import { readThreadDraft, threadDraftKey, writeThreadDraft } from "./thread-draft";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe("durable draft writer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: true }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("saves the first edit immediately, coalesces typing, and flushes on a page or chat change", async () => {
    const vault = new MemoryWorkspace();
    const writer = createDurableDraftWriter(vault, "A", "", () => true);
    writer.update("first");
    writer.update("second");
    expect(await readDurableDraft(vault, "A")).toBe("first");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await readDurableDraft(vault, "A")).toBe("second");
    writer.update("third");
    writer.update("fourth");
    window.dispatchEvent(new Event("pagehide"));
    expect(await readDurableDraft(vault, "A")).toBe("fourth");
    writer.update("fifth");
    writer.update("sixth");
    writer.close();
    const next = createDurableDraftWriter(vault, "B", "", () => true);
    next.update("other");
    await vi.runAllTimersAsync();
    expect(await readDurableDraft(vault, "A")).toBe("sixth");
    expect(await readDurableDraft(vault, "B")).toBe("other");
    next.close();
  });

  it("does not resurrect a sent prompt or override a resend claim while switching", async () => {
    const vault = new MemoryWorkspace();
    let pending = false;
    const writer = createDurableDraftWriter(vault, "A", "", () => !pending);
    writer.update("first");
    writer.update("unsent");
    await vi.runAllTimersAsync();
    expect(await readDurableDraft(vault, "A")).toBe("unsent");
    writer.update("sent");
    writer.update("");
    expect(await readDurableDraft(vault, "A")).toBe("");
    writer.update("retried");
    writer.update("queued");
    pending = true;
    await writeDurableDraft(vault, "A", "retry", "claim");
    writer.close();
    await vi.runAllTimersAsync();
    expect(await readDurableDraft(vault, "A")).toBe("retry");
  });
});

describe("durable draft admission cleanup", () => {
  it("removes one logical claim across authority-local revisions", async () => {
    const captured = new MemoryWorkspace();
    const current = new MemoryWorkspace();
    const storage = memoryStorage();
    const claim = "claim-consumed";
    writeThreadDraft("session-a", "consumed prompt", storage);
    const threadDraft = storage.getItem(threadDraftKey("session-a"));
    const durableWrite = writeDurableDraft(captured, "session-a", "consumed prompt", claim);
    await durableWrite;
    const carried = await captured.read(durableDraftPath("session-a"));
    await current.write(durableDraftPath("session-a"), carried!.content);

    await clearAdmittedResendDraft(
      captured, current, "session-a", threadDraft, claim, durableWrite, true, storage,
    );
    expect(readThreadDraft("session-a", storage)).toBe("");
    expect(await readDurableDraft(captured, "session-a")).toBe("");
    expect(await readDurableDraft(current, "session-a")).toBe("");

  });

  it("preserves invalidated tab intent while clearing its consumed Vault claim", async () => {
    const workspace = new MemoryWorkspace();
    const storage = memoryStorage();
    writeThreadDraft("session-newer", "same text", storage);
    const raw = storage.getItem(threadDraftKey("session-newer"));
    const durableWrite = writeDurableDraft(
      workspace, "session-newer", "same text", "claim-consumed-newer",
    );
    await clearAdmittedResendDraft(
      workspace,
      workspace,
      "session-newer",
      raw,
      "claim-consumed-newer",
      durableWrite,
      false,
      storage,
    );
    expect(readThreadDraft("session-newer", storage)).toBe("same text");
    expect(await readDurableDraft(workspace, "session-newer")).toBe("");
  });

  it("serializes distinct Profile wrappers over the same physical authority and path", async () => {
    const backing = new MemoryWorkspace();
    let releaseWrite = (): void => {};
    let markWriteStarted = (): void => {};
    const held = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const started = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    class HeldWrapper implements WorkspacePort {
      constructor(readonly backing: WorkspacePort) {}
      read(path: string): Promise<WorkspaceFile | undefined> { return this.backing.read(path); }
      list(path?: string): Promise<WorkspaceEntry[]> { return this.backing.list(path); }
      async write(path: string, content: string, options?: Readonly<{ expectedRevision?: string | null }>) {
        markWriteStarted();
        await held;
        return await this.backing.write(path, content, options);
      }
      remove(path: string, options?: Readonly<{ expectedRevision?: string }>): Promise<void> {
        return this.backing.remove(path, options);
      }
    }
    const captured = new ProfileWorkspacePort(new HeldWrapper(backing), "profile-a");
    const current = new ProfileWorkspacePort(backing, "profile-a");
    const claimWrite = writeDurableDraft(captured, "session-wrapper", "claimed old", "claim-wrapper");
    await started;
    const newerWrite = writeDurableDraft(current, "session-wrapper", "NEWER DRAFT");
    releaseWrite();
    await Promise.all([claimWrite, newerWrite]);

    await clearAdmittedResendDraft(
      captured,
      current,
      "session-wrapper",
      null,
      "claim-wrapper",
      claimWrite,
      true,
      memoryStorage(),
    );
    expect(await readDurableDraft(current, "session-wrapper")).toBe("NEWER DRAFT");
  });

  it("serializes an older in-flight write before the claimed resend write", async () => {
    const workspace = new MemoryWorkspace();
    let releaseFirst = (): void => undefined;
    let markStarted = (): void => undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    let writes = 0;
    const port = {
      read: workspace.read.bind(workspace),
      list: workspace.list.bind(workspace),
      remove: workspace.remove.bind(workspace),
      async write(path: string, content: string, options?: { expectedRevision?: string | null }) {
        writes += 1;
        if (writes === 1) {
          markStarted();
          await firstGate;
        }
        return workspace.write(path, content, options);
      },
    };
    const oldWrite = writeDurableDraft(port, "session-serial", "same text");
    await firstStarted;
    const claimWrite = writeDurableDraft(port, "session-serial", "same text", "claim-serial");
    await Promise.resolve();
    releaseFirst();
    await Promise.all([oldWrite, claimWrite]);

    await clearAdmittedResendDraft(
      port, port, "session-serial", null, "claim-serial", claimWrite, true, memoryStorage(),
    );
    expect(await readDurableDraft(workspace, "session-serial")).toBe("");
  });

  it("preserves a newer same-text draft and a removal-race revision", async () => {
    const workspace = new MemoryWorkspace();
    const claim = "claim-old";
    const durableWrite = writeDurableDraft(workspace, "session-race", "same text", claim);
    await durableWrite;
    await writeDurableDraft(workspace, "session-race", "same text");
    await clearAdmittedResendDraft(
      workspace, workspace, "session-race", null, claim, durableWrite, true, memoryStorage(),
    );
    expect(await readDurableDraft(workspace, "session-race")).toBe("same text");
  });
});
