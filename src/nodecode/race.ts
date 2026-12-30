import type { JsonValue } from "../core/contracts";
import { BrowserLayer, truthy, type Form } from "./lisp";
import { race as limits } from "./upstream.json";

// Filled from the worker's actual evaluator and completed session only.
// Never parse a provider's answer or rely on the clipped :ran transcript.
export type Rival = { name: string; source?: string; session?: string; blocked?: boolean; label?: string };
type Timing = { calls: number | null; "median-us": number | null; broken: string | null };
type Entrant = Timing & { label: string; fn?: ReturnType<BrowserLayer["version"]> };

function timing(): Timing { return { calls: null, "median-us": null, broken: null }; }

// fork-choose: a passing original only yields on measured improvement.
// Otherwise prefer a timed version, then the first passer that never broke.
export function choose(standing: Timing & { passed: boolean | null }, passing: Entrant[]) {
  const timed = (v: Timing) => !v.broken && (v.calls ?? 0) >= limits.least && v["median-us"] !== null;
  const best = passing.filter(timed).sort((a, b) => a["median-us"]! - b["median-us"]!)[0];
  if (standing.passed === false) return best ?? passing.find(row => !row.broken);
  if (standing.passed && best && timed(standing) &&
      best["median-us"]! < standing["median-us"]! * (1 - limits.faster)) return best;
}

export async function race(active: BrowserLayer, name: string, rivals: Rival[], check: Form, signal: AbortSignal, during?: Form) {
  const snapshot = active.snapshot();
  function copy() {
    const layer = new BrowserLayer();
    for (const fn of snapshot.nodecodeDefinitions) layer.restore(fn);
    layer.cells.restore(snapshot.nodecodeCellSources, snapshot.nodecodeCurrentCell);
    layer.restoreHeld(snapshot.nodecodeHeld);
    return layer;
  }
  async function probe(source?: string) {
    const layer = copy();
    if (source) layer.restore(source);
    let blocked = false;
    const result = await layer.run({ check }, {}, async () => {
      blocked = true;
      throw new Error("A check cannot invoke host operations.");
    }, signal);
    return blocked ? null : !result.isError && truthy(result.value);
  }
  const standing = { passed: await probe(), ...timing() };
  const passing: Entrant[] = [];
  const versions = [];
  for (const [i, rival] of rivals.entries()) {
    const label = rival.label ?? "fork " + (i + 1);
    const row = { label, source: rival.session ?? null, passed: false, out: null as string | null, ...timing() };
    try {
      if (rival.blocked || !rival.session || !rival.source) throw new Error("No eligible evaluated definition.");
      const fn = active.version(name, rival.name, rival.source);
      if (!await probe(fn.source)) throw new Error("Check did not pass.");
      row.passed = true;
      passing.push({ label, fn, ...timing() });
    } catch (error) {
      signal.throwIfAborted();
      row.out = String(error).slice(0, 256);
    }
    versions.push(row);
  }

  // Browser equivalent of fork-race-live. Rotate once per actual invocation
  // in the caller's bounded workload. No synthetic calls, loops or timers.
  let workload: JsonValue | undefined;
  if (during && passing.length && standing.passed !== null) {
    const original = { label: "what stands", ...timing() };
    const ring: Entrant[] = standing.passed ? [original, ...passing] : passing;
    const times = new Map(ring.map(row => [row, [] as number[]]));
    const end = performance.now() + limits.seconds * 1000;
    let tick = 0;
    const result = await copy().run({ check: during, target: name, async serve(call) {
      for (let i = 0; i < ring.length && performance.now() < end; i++) {
        const row = ring[++tick % ring.length]!;
        const samples = times.get(row)!;
        if (row.broken || samples.length >= limits.calls) continue;
        const start = performance.now();
        try {
          const value = await call(row.fn);
          samples.push((performance.now() - start) * 1000);
          return value;
        } catch (error) {
          signal.throwIfAborted();
          if (!row.fn) throw error;
          row.broken = String(error).slice(0, 256);
          break;
        }
      }
      return call();
    } }, {}, async () => { throw new Error("Race workloads cannot invoke host operations."); }, signal);
    if (result.isError) throw new Error(result.content);
    workload = result.value;
    for (const [row, samples] of times) {
      const n = samples.length;
      samples.sort((a, b) => a - b);
      row.calls = n;
      row["median-us"] = n ? (samples[(n - 1) >> 1]! + samples[n >> 1]!) / 2 : null;
      const report = row === original ? standing : versions.find(v => v.label === row.label)!;
      Object.assign(report, { calls: n, "median-us": row["median-us"], broken: row.broken });
    }
  }
  signal.throwIfAborted();
  const winner = choose(standing, passing);
  if (winner) active.hold(name, winner.fn!);
  return {
    keep: name, standing, versions, winner: winner?.label ?? null,
    ...(workload === undefined ? {} : { workload }),
    says: winner ? winner.label + " is live, HELD. (revert '" + name + ") restores the original."
      : name + " unchanged. No eligible replacement.",
  };
}
