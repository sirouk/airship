/**
 * Browser adapter for organism/generation.lisp and organism/fork.lisp.
 * A seal here is a journaled change of kept code, never a copy of the VFS.
 * No check replays a tool call, installs a live definition or boots a worker.
 */
import type { JsonValue } from "../core/contracts";
import type { DurableEvent } from "../core/journal";
import { requiredString } from "../tools/schema";
import { cellFiles, sameCellCode } from "./cells";
import { BrowserLayer, kernelCall, truthy, type Form } from "./lisp";
import { keywords, record } from "./recall";
import { forkWidth } from "./upstream.json";

export function restoreLayer(events: readonly DurableEvent[], seal?: (layer: BrowserLayer, event: DurableEvent) => void) {
  let layer = new BrowserLayer();
  let child = false;
  for (const event of events) {
    if (event.type !== "nodecode.fork" && event.type !== "tool.resulted") continue;
    const payload = record(event.payload);
    const metadata = event.type === "nodecode.fork" ? record(payload?.snapshot)
      : payload?.name === "eval" ? record(payload.metadata) : undefined;
    if (!metadata) continue;
    const saved = metadata.nodecodeDefinitions;
    const cells = metadata.nodecodeCellSources;
    if (event.type === "nodecode.fork") child = true;
    // A restore is a replacement checkpoint, not a delta: names added since
    // the target must disappear even on a later replay, with no disk access.
    const reset = metadata.nodecodeRestoredGeneration !== undefined;
    if (reset) {
      if (child || !Array.isArray(saved) || !Array.isArray(cells)) throw new Error("Invalid generation checkpoint.");
      positive(metadata.nodecodeRestoredGeneration);
      layer = new BrowserLayer();
    }
    // A cell edit can release a name that a later defun in this eval takes.
    if (Array.isArray(metadata.nodecodeHeld)) layer.restoreHeld([]); // The same eval may revert then redefine.
    layer.cells.restore(cells, metadata.nodecodeCurrentCell);
    if (Array.isArray(saved)) for (const source of saved) layer.restore(requiredString(source, "definition"));
    if (Array.isArray(metadata.nodecodeHeld)) layer.restoreHeld(metadata.nodecodeHeld);
    if (event.type === "nodecode.fork") layer.protectInherited();
    if (reset || (Array.isArray(saved) && saved.length) || (Array.isArray(cells) && cells.length)) seal?.(layer, event);
  }
  return layer;
}

type Version = {
  number: number;
  at: string;
  seq: number;
  definitions: Map<string, string>;
  cells: ReturnType<BrowserLayer["cells"]["snapshot"]>;
  current: string | null;
  changes: string[];
};

type Code = Pick<Version, "definitions" | "cells">;
function changed(before: Code | undefined, now: Code) {
  const changes: string[] = [];
  if (before) {
    for (const name of before.definitions.keys()) if (!now.definitions.has(name)) changes.push("removed definition " + name);
    for (const { name } of before.cells) if (!now.cells.some((row) => row.name === name)) changes.push("unloaded cell " + name);
  }
  for (const [name, source] of now.definitions) {
    if (before?.definitions.get(name) !== source) changes.push("definition " + name);
  }
  for (const cell of now.cells) {
    const prior = before?.cells.find((row) => row.name === cell.name);
    if (!prior || !sameCellCode(prior, cell) || prior.enabled !== cell.enabled) {
      changes.push("cell " + cell.name + (cell.enabled ? "" : " (parked)"));
    }
  }
  return changes;
}

export function history(events: readonly DurableEvent[]) {
  const versions: Version[] = [];
  restoreLayer(events, (layer, event) => {
    const version: Version = {
      number: versions.length + 1, at: event.recordedAt, seq: event.sequence,
      definitions: layer.keptSources(), cells: layer.cells.snapshot(), current: layer.cells.current, changes: [],
    };
    version.changes = changed(versions.at(-1), version);
    if (version.changes.length) versions.push(version);
  });
  return { versions, child: events.some((event) => event.type === "nodecode.fork") };
}

function positive(value: JsonValue | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Expected a positive generation number or count.");
  }
  return value;
}

export function generations(versions: Version[], args: JsonValue[]) {
  const options = keywords(args);
  if (Object.keys(options).some((name) => name !== "newest")) throw new Error("Expected (generations :newest N).");
  const count = options.newest === undefined ? versions.length : positive(options.newest);
  return versions.slice(-count).reverse().map(({ number, at, seq, changes }) =>
    ({ number, at, seq, current: number === versions.length, changes }));
}

export function generationSource(versions: Version[], args: JsonValue[]) {
  const [n, key, kind] = args;
  if (args.length > 3 || typeof key !== "string" || (kind !== undefined && kind !== ":cell" && kind !== ":definition")) {
    throw new Error("Expected (generation-source number name [:cell or :definition]).");
  }
  const version = versions[positive(n) - 1];
  if (!version) throw new Error("Unknown generation.");
  if (key.startsWith("/") && kind !== ":definition") {
    for (const cell of version.cells) {
      const text = cellFiles(cell)[key];
      if (text !== undefined) return text;
    }
    throw new Error("No such cell file at this generation.");
  }
  const cell = kind === ":definition" ? undefined : version.cells.find((row) => row.name === key)?.source;
  const fn = kind === ":cell" ? undefined : version.definitions.get(key);
  if (cell !== undefined && fn !== undefined) throw new Error("Name is ambiguous. Specify :cell or :definition.");
  if (cell === undefined && fn === undefined) throw new Error("No such cell or kept definition at this generation.");
  return cell ?? fn!;
}

function materialize(version: Version) {
  const layer = new BrowserLayer();
  for (const source of version.definitions.values()) layer.restore(source);
  layer.cells.restore(version.cells, version.current);
  return layer;
}

// Like upstream restore-steps, compute all refusals before an effect. The
// browser has single-file CAS, not atomic multi-file checkout. Never pretend
// sequential writes are atomic and never delete files on a shared workspace.
export function restorePlan(journal: ReturnType<typeof history>, active: BrowserLayer, args: JsonValue[]) {
  if (journal.child) throw new Error("A fork cannot restore an inherited layer.");
  if (active.heldSources().length) throw new Error("Revert held definitions before restoring a generation.");
  const version = journal.versions[positive(args[0]) - 1];
  if (!version) throw new Error("Unknown generation.");
  const options = keywords(args.slice(1));
  if (Object.keys(options).some((key) => key !== "loaded-only") ||
    (options["loaded-only"] != null && options["loaded-only"] !== true)) {
    throw new Error("Expected a generation and optional :loaded-only t.");
  }
  const loadedOnly = options["loaded-only"] === true;
  const live = { definitions: active.keptSources(), cells: active.cells.snapshot() };
  const files = (state: Code) => new Map(state.cells.flatMap((cell) => Object.entries(cellFiles(cell))));
  const current = files(live);
  const target = files(version);
  const paths = [...target.keys()].filter((path) => target.get(path) !== current.get(path));
  const writes = loadedOnly ? [] : paths;
  const retained = [...current.keys()].filter((path) => !target.has(path));
  const refusal = writes.length > 1 ? "Several source files differ. Use :loaded-only t or repair individual files first."
    : writes.length && !current.has(writes[0]!) ? "No loaded source for comparison. Load the cell first or use :loaded-only t."
    : null;
  const plan = { generation: version.number, changes: changed(live, version), writes, retained, loadedOnly, refusal };
  return {
    plan,
    prepare: () => materialize(version),
    write: writes.length === 1 ? [writes[0]!, target.get(writes[0]!)!, current.get(writes[0]!)!] : undefined,
  };
}

type Score = { score: 1 | 0 | -1 | null; error?: string };
type Row = Score & { number: number };
type Verdict = "clean" | "program" | "unanswered" | "found" | "unsteady";

/** Port of fork-bisect: silence is not failure. Re-ask both ends of a
 * narrowed step before attributing a change; retain the first answers. */
export async function bisect(numbers: number[], ask: (n: number) => Promise<Score>, signal: AbortSignal) {
  if (numbers.length < 2) throw new Error("A check needs at least two sealed generations in range.");
  const rows = new Map<number, Row>();
  let rounds = 0;
  const round = async (indices: number[]) => {
    rounds++;
    return Promise.all(indices.map(async (i) => {
      signal.throwIfAborted();
      const number = numbers[i]!;
      const row = { number, ...await ask(number) };
      if (!rows.has(i)) rows.set(i, row);
      return row;
    }));
  };
  const result = (verdict: Verdict, good: number | null, bad: number | null, again: Row[] = []) => ({
    verdict, range: [numbers[0]!, numbers.at(-1)!],
    good: good === null ? null : numbers[good]!, bad: bad === null ? null : numbers[bad]!,
    rounds, tested: [...rows.values()].sort((a, b) => a.number - b.number), again,
  });
  const failed = (score?: number | null) => score === 0 || score === -1;
  let good = 0, bad = numbers.length - 1;
  await round([good, bad]);
  if (rows.get(bad)!.score === 1) return result("clean", bad, null);
  if (failed(rows.get(good)!.score)) return result("program", null, good);
  if (rows.get(good)!.score !== 1 || !failed(rows.get(bad)!.score)) return result("unanswered", null, null);
  while (true) {
    const between: number[] = [];
    for (let i = good + 1; i < bad; i++) if (!rows.has(i)) between.push(i);
    if (!between.length) break;
    const indices = await kernelCall("fork-spread", between, signal, forkWidth);
    await round(indices as number[]);
    for (let i = good + 1; i < bad; i++) if (failed(rows.get(i)?.score)) { bad = i; break; }
    for (let i = bad - 1; i > good; i--) if (rows.get(i)?.score === 1) { good = i; break; }
  }
  const again = await round([good, bad]);
  return result(again[0]!.score === 1 && failed(again[1]!.score) ? "found" : "unsteady", good, bad, again);
}

export async function checkGenerations(
  journal: ReturnType<typeof history>, from: JsonValue | undefined, check: Form, signal: AbortSignal,
) {
  if (journal.child) throw new Error("A fork cannot fork.");
  const { versions } = journal;
  if (Array.isArray(from) && from.length !== 2) throw new Error("Expected :from G or :from '(old new).");
  const bounds = Array.isArray(from) ? from.map(positive) : [positive(from), versions.length];
  const selected = versions.slice(Math.min(...bounds) - 1, Math.max(...bounds));
  const report = await bisect(selected.map((version) => version.number), async (number) => {
    const version = versions[number - 1]!;
    const probe = materialize(version);
    let blocked = false;
    const result = await probe.run({ check }, {}, async (name) => {
      blocked = true;
      throw new Error("A generation check cannot invoke " + name + ".");
    }, signal);
    if (result.isError) return { score: blocked ? null : -1, error: result.content.slice(0, 256) };
    return { score: truthy(result.value) ? 1 : 0 };
  }, signal);
  const { verdict, good, bad } = report;
  const changes = verdict === "found" ? changed(versions[good! - 1], versions[bad! - 1]!) : [];
  const says = {
    found: "Passed at generation " + good + " and failed by " + bad + ", both checked twice. Changes: " + (changes.join(", ") || "none") + ".",
    clean: "The newest generation in range passed.",
    program: "The oldest generation in range already failed.",
    unsteady: "The repeated checks disagreed. No step attributed.",
    unanswered: "An endpoint could not be checked. See tested for details.",
  }[verdict];
  return { ...report, changes, says };
}
