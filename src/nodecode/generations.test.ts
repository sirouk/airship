import { describe, expect, it } from "vitest";
import { bisect } from "./generations";
import { BrowserLayer, kernelCall } from "./lisp";

// nodecode-ai/nodecode test/organism/fork-test.lisp:
// fork-test-the-way-back-halts-at-the-step-that-broke.
describe("Nodecode: the way back", () => {
  const numbers = Array.from({ length: 1001 }, (_, i) => 100 + i);
  const signal = new AbortController().signal;

  it("executes upstream fork-spread and repeats only the good/bad step", async () => {
    expect(await kernelCall("fork-spread", numbers, signal, 4)).toEqual([300, 500, 700, 900]);
    const asked: number[] = [];
    let live = 0, peak = 0;
    const result = await bisect(numbers, async (number) => {
      asked.push(number);
      peak = Math.max(peak, ++live);
      await Promise.resolve();
      live--;
      return { score: number < 700 ? 1 : 0 };
    }, signal);
    expect(asked.slice(0, 2)).toEqual([100, 1100]);
    expect(peak).toBe(4);
    expect(asked.slice(-2)).toEqual([699, 700]);
    expect(new Set(asked).size).toBe(asked.length - 2);
    expect(result.tested).toHaveLength(asked.length - 2);
    expect(result).toMatchObject({ verdict: "found", good: 699, bad: 700 });
    expect(result.rounds).toBeLessThanOrEqual(8);
  });

  it("steps over silence, reports unanswered endpoints, and rejects a flaky attribution", async () => {
    const gaps = await bisect(numbers, async (n) => ({ score: n < 600 ? 1 : n < 700 ? null : -1 }), signal);
    expect(gaps).toMatchObject({ verdict: "found", good: 599, bad: 700 });
    const seen = new Set<number>();
    const flaky = await bisect(numbers, async (n) => {
      const passed = n < 700 || (n === 700 && seen.has(n));
      seen.add(n);
      return { score: passed ? 1 : 0 };
    }, signal);
    expect(flaky).toMatchObject({ verdict: "unsteady", again: [{ number: 699, score: 1 }, { number: 700, score: 1 }] });
    expect(await bisect(numbers, async () => ({ score: 1 }), signal)).toMatchObject({ verdict: "clean", good: 1100 });
    expect(await bisect(numbers, async () => ({ score: 0 }), signal)).toMatchObject({ verdict: "program", bad: 100 });
    expect(await bisect(numbers, async (n) => ({ score: n === 1100 ? null : 1 }), signal)).toMatchObject({ verdict: "unanswered" });
    expect(await bisect([1, 3], async (n) => ({ score: n < 2 ? 1 : 0 }), signal)).toMatchObject({ good: 1, bad: 3 });
  });

  it("observes cancellation and keeps iteration under the evaluator budget", async () => {
    const stop = new AbortController();
    stop.abort(new Error("Stop probing"));
    await expect(bisect(numbers, async () => ({ score: 0 }), stop.signal)).rejects.toThrow("Stop probing");
    const run = (s: string) => new BrowserLayer().run(s, {}, async () => null, signal);
    expect((await run("(loop for n from 1 to 1000000000 collect n)")).content).toContain("budget exceeded");
    expect((await run("(loop for n from 4 to 2 collect n)")).value).toEqual([]);
    expect((await run("(getf '(:a 7 :b 8) :b)")).value).toEqual(8);
    expect((await run("(getf '(:a 7) :constructor 0)")).value).toBe(0);
  });
});
