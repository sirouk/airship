import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebContainer, type WebContainerProcess } from "@webcontainer/api";
import {
  activateNodeWebContainer, activateNodeWebContainerHost, awaitBoundedWebContainerBoot,
  deactivateNodeWebContainer, probeNodeWebContainerRuntime, subscribeNodeWebContainerLifecycle,
} from "./node-webcontainer-pack";

vi.mock("@webcontainer/api", () => ({ WebContainer: { boot: vi.fn() } }));

describe("shared page WebContainer", () => {
  const boot = vi.mocked(WebContainer.boot);
  const host = () => ({
    teardown: vi.fn(),
    spawn: vi.fn(async () => probeProcess(0, "10.9.4\n")),
  }) as unknown as WebContainer;
  const acquire = (timeout = 1_000) => activateNodeWebContainerHost(new AbortController().signal, timeout);
  let resolve: (host: WebContainer) => void;
  let reject: (error: Error) => void;
  let unsubscribe: () => void;
  const lifecycle = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crossOriginIsolated", true);
    vi.stubGlobal("Worker", class {});
    boot.mockReset().mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
    unsubscribe = subscribeNodeWebContainerLifecycle(lifecycle.mockClear());
  });

  afterEach(async () => {
    unsubscribe();
    await deactivateNodeWebContainer();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("lets a retry join a slow boot after the first wait expires", async () => {
    const timeout = expect(acquire()).rejects.toThrow("activation exceeded 1000 ms");
    await vi.advanceTimersByTimeAsync(1_000);
    await timeout;
    const retry = acquire();
    const late = host();
    resolve(late);
    await expect(retry).resolves.toBe(late);
    await expect(acquire()).resolves.toBe(late);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(late.teardown).not.toHaveBeenCalled();
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });

  it("bounds repeated retries until a stalled provider rejects, then permits one new boot", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const timeout = expect(acquire()).rejects.toThrow("activation exceeded");
      await vi.advanceTimersByTimeAsync(1_000);
      await timeout;
      expect(boot).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
    reject(new Error("Provider failed"));
    await vi.advanceTimersByTimeAsync(0);
    const replacement = host();
    boot.mockResolvedValueOnce(replacement);
    await expect(acquire()).resolves.toBe(replacement);
    expect(boot).toHaveBeenCalledTimes(2);
  });

  it("keeps a late success for a retry that arrives after the provider settles", async () => {
    const late = host();
    const timeout = expect(acquire()).rejects.toThrow("activation exceeded");
    await vi.advanceTimersByTimeAsync(1_000);
    await timeout;
    resolve(late);
    await vi.advanceTimersByTimeAsync(0);
    await expect(acquire()).resolves.toBe(late);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(late.teardown).not.toHaveBeenCalled();
  });

  it("tears down a late result after the only caller cancelled and never boots for a cancelled request", async () => {
    const stopped = new AbortController();
    stopped.abort();
    await expect(activateNodeWebContainerHost(stopped.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(boot).not.toHaveBeenCalled();
    const cancel = new AbortController();
    const request = activateNodeWebContainerHost(cancel.signal);
    cancel.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    const discarded = host();
    resolve(discarded);
    await vi.advanceTimersByTimeAsync(0);
    expect(discarded.teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let an aborted terminal or expired adapter wait cancel other callers", async () => {
    const stop = new AbortController();
    const terminal = activateNodeWebContainerHost(stop.signal);
    const short = expect(activateNodeWebContainer(new AbortController().signal, 1_000)).rejects.toThrow("activation exceeded");
    const longer = activateNodeWebContainer(new AbortController().signal, 3_000);
    stop.abort();
    await expect(terminal).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1_000);
    await short;
    const late = host();
    resolve(late);
    await expect(longer).resolves.toBeDefined();
    await expect(acquire()).resolves.toBe(late);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(late.spawn).toHaveBeenCalledTimes(1);
  });

  it("discards an explicitly deactivated boot before starting its replacement", async () => {
    const stopped = expect(acquire()).rejects.toMatchObject({ name: "AbortError" });
    await deactivateNodeWebContainer();
    await stopped;
    const replacement = host();
    boot.mockResolvedValueOnce(replacement);
    const retry = acquire();
    expect(boot).toHaveBeenCalledTimes(1);
    const discarded = host();
    resolve(discarded);
    await expect(retry).resolves.toBe(replacement);
    expect(discarded.teardown).toHaveBeenCalledTimes(1);
    expect(boot).toHaveBeenCalledTimes(2);
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });
});

describe("bounded WebContainer boot", () => {
  it("rejects a provider boot that never settles", async () => {
    vi.useFakeTimers();
    const result = awaitBoundedWebContainerBoot(new Promise<never>(() => undefined), 1_000, new AbortController().signal);
    const rejection = expect(result).rejects.toThrow("activation exceeded 1000 ms");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    vi.useRealTimers();
  });

  it("honors cancellation before a provider result arrives", async () => {
    const controller = new AbortController();
    const result = awaitBoundedWebContainerBoot(new Promise<never>(() => undefined), 30_000, controller.signal);
    controller.abort(new DOMException("Stopped", "AbortError"));
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("promotes only after a real bounded npm process reports a version", async () => {
    const spawn = vi.fn(async () => probeProcess(0, "10.9.4\n"));
    await expect(probeNodeWebContainerRuntime({ spawn }, 1_000, new AbortController().signal))
      .resolves.toBe("10.9.4");
    expect(spawn).toHaveBeenCalledWith("npm", ["--version"], expect.objectContaining({
      env: { AIRSHIP_RUNTIME_PROBE: "node-webcontainer" },
    }));
  });

  it("rejects a booted host whose npm process cannot prove readiness", async () => {
    await expect(probeNodeWebContainerRuntime({
      spawn: async () => probeProcess(127, "npm unavailable\n"),
    }, 1_000, new AbortController().signal)).rejects.toThrow(/real npm version probe/u);
  });

  it("bounds a stalled npm spawn and kills a process that arrives after timeout", async () => {
    vi.useFakeTimers();
    try {
      let resolveSpawn!: (process: WebContainerProcess) => void;
      const spawn = vi.fn(() => new Promise<WebContainerProcess>((resolve) => { resolveSpawn = resolve; }));
      const result = probeNodeWebContainerRuntime({ spawn }, 1_000, new AbortController().signal);
      const rejection = expect(result).rejects.toThrow("activation exceeded 1000 ms");
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;

      const late = probeProcess(0, "10.9.4\n");
      resolveSpawn(late);
      await vi.runAllTimersAsync();
      expect(late.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

function probeProcess(exitCode: number, output: string): WebContainerProcess {
  return {
    exit: Promise.resolve(exitCode),
    input: new WritableStream<string>(),
    output: new ReadableStream<string>({
      start(controller) {
        controller.enqueue(output);
        controller.close();
      },
    }),
    kill: vi.fn(),
    resize: vi.fn(),
  };
}
