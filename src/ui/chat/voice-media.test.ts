import { afterEach, describe, expect, it, vi } from "vitest";
import { audioOperation, speechBoundary, spokenAnswer } from "./voice-media";

describe("voice turn boundaries", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("rejects isolated noise, holds pauses and closes after the last spoken phrase", () => {
    const observe = speechBoundary();
    expect(observe(0.8, 0)).toBe("waiting");
    expect(observe(0.004, 50)).toBe("waiting");
    expect(observe(0.04, 500)).toBe("waiting");
    expect(observe(0.04, 620)).toBe("talking");
    expect(observe(0, 1100)).toBe("talking");
    expect(observe(0.04, 1200)).toBe("talking");
    expect(observe(0.04, 1320)).toBe("talking");
    expect(observe(0, 2099)).toBe("talking");
    expect(observe(0, 2100)).toBe("done");
    expect(speechBoundary()(0, 12_000)).toBe("silent");
  });

  it("leaves fenced code and link targets on screen, tolerating unfinished fences", () => {
    expect(spokenAnswer("**See** [docs](https://example.com)\n```ts\nconst x=2")).toBe("See docs Code is in the chat.");
    expect(spokenAnswer("yes ".repeat(600))).toMatch(/The rest is in chat\.$/u);
  });

  it("cancels unresponsive decoding immediately and ignores late completion", async () => {
    vi.useFakeTimers();
    const player = new AbortController();
    let complete!: () => void;
    const pending = audioOperation(new Promise<void>(resolve => { complete = resolve; }), player.signal);
    player.abort();
    await expect(pending).rejects.toBe(player.signal.reason);
    complete();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a call when the browser never resolves audio startup", async () => {
    vi.useFakeTimers();
    const start = audioOperation(new Promise(() => {}), new AbortController().signal);
    const check = expect(start).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await check;
    expect(vi.getTimerCount()).toBe(0);
  });
});
