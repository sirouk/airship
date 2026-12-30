/**
 * src/organism/made-cells.lisp: a made cell keeps source, not evaluations.
 * The VFS is shared by conversations in the Profile. A conversation loads
 * a particular generation of that source; it never silently runs disk edits.
 */
import type { JsonValue } from "../core/contracts";
import { normalizeWorkspacePath } from "../workspace/contracts";
import { keywords, record } from "./recall";

export const CELL_VERBS = new Set([
  "new-cell", "enter-cell", "leave-cell", "current-cell", "cells", "cell-directory",
  "park-cell", "unpark-cell", "load-source",
]);
// One listing plus each source must fit the same bounded host-call budget.
export const MAX_HOST_CALLS = 32;
type Source = { name: string; enabled: boolean; generation: number; source: string; components: Record<string, string> };
type Call = (name: string, args: JsonValue[]) => Promise<JsonValue>;
type Definition = { source: string };
export type CellCode<T> = {
  functions: Map<string, T>;
  commands: Map<string, { fn: T | string; description: string }>;
  help: Map<string, { summary: string; text: string }>;
  hooks: string[];
};
type Loaded<T> = { saved: Source; code: CellCode<T>; size: number };

function cellName(value: JsonValue | undefined) {
  if (typeof value !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) || value === "memory" || value.length > 80) {
    throw new Error('Use lowercase letters, numbers and hyphens for a cell name. "memory" is reserved.');
  }
  return value;
}

function directory(name: string) { return "/workspace/nodecode/cells/" + name + "/"; }
function main(name: string) { return directory(name) + name + ".lisp"; }
const COMPONENT = /^[a-z0-9]+(?:-[a-z0-9]+)*\.lisp$/u;
function fromPath(path: JsonValue | undefined) {
  if (typeof path !== "string") return;
  const match = /^\/workspace\/nodecode\/cells\/([^/]+)\/([^/]+)$/u.exec(normalizeWorkspacePath(path));
  if (match && COMPONENT.test(match[2]!)) return cellName(match[1]);
}

export function cellFiles(cell: Source) {
  return { [main(cell.name)]: cell.source, ...cell.components };
}

export function sameCellCode(a: Source, b: Source): boolean {
  return a.source === b.source && Object.keys(a.components).length === Object.keys(b.components).length &&
    Object.entries(a.components).every(([path, text]) => b.components[path] === text);
}

function cellSources(name: string, source: string, components: JsonValue | undefined) {
  const parts: Record<string, string> = {};
  if (components !== undefined) {
    const saved = record(components);
    if (!saved) throw new Error("Invalid cell components.");
    for (const [path, text] of Object.entries(saved)) {
      if (typeof text !== "string" || path === main(name) || normalizeWorkspacePath(path) !== path || fromPath(path) !== name) {
        throw new Error("Invalid cell component.");
      }
      parts[path] = text;
    }
  }
  if (Object.keys(parts).length + 2 > MAX_HOST_CALLS) throw new Error("Too many source files for one cell load.");
  return { source, components: parts };
}

export class MadeCells<T extends Definition> {
  private readonly loaded = new Map<string, Loaded<T>>();
  private readonly changed = new Set<string>();
  private readonly inspected = new Set<string>();
  current: string | null = null;

  constructor(
    private compile: (sources: string[], name: string) => CellCode<T>,
    private occupied: (name: string) => boolean,
    private invalidate: () => void,
  ) {}

  definitions() {
    const result = new Map<string, T>();
    for (const { saved, code } of this.loaded.values()) {
      if (saved.enabled) for (const [key, fn] of code.functions) result.set(key, fn);
    }
    return result;
  }

  owns(key: string) {
    for (const { code } of this.loaded.values()) if (code.functions.has(key)) return true;
    return false;
  }

  lookup(key: string) {
    for (const { saved, code } of this.loaded.values()) if (saved.enabled && code.functions.has(key)) return code.functions.get(key);
  }

  topic(key: string) {
    for (const { saved, code } of this.loaded.values()) if (saved.enabled && code.help.has(key)) return code.help.get(key);
  }

  commands() {
    return [...this.loaded.values()].flatMap(({ saved, code }) => saved.enabled
      ? [...code.commands].map(([name, { description }]) => ({ cell: saved.name, name, description })) : []);
  }

  async command(key: JsonValue | undefined, host: Call) {
    if (typeof key !== "string" || !/^(?:[a-z0-9-]+\/)?[a-z][a-z0-9-]*$/u.test(key)) {
      throw new Error("Expected a command name or cell/name.");
    }
    const [first, second] = key.split("/");
    if (second && !this.loaded.has(first!)) {
      // A qualified command opts into loading exactly one folder. No startup
      // directory walk, no unpark, no source execution or bypass of review.
      await this.call("load-source", [main(cellName(first))], host);
    }
    for (const { saved, code } of this.loaded.values()) {
      if (second && saved.name !== first) continue;
      const fn = code.commands.get(second ?? first!)?.fn;
      if (fn && saved.enabled) return typeof fn === "string" ? code.functions.get(fn)! : fn;
    }
    throw new Error("No active command " + key + ".");
  }

  snapshot() { return [...this.loaded.values()].map(({ saved }) => ({ ...saved })); }

  restore(value: JsonValue | undefined, current: JsonValue | undefined) {
    if (Array.isArray(value)) for (const row of value) {
      const saved = record(row);
      const name = cellName(saved?.name);
      if (!saved || typeof saved.source !== "string" || typeof saved.enabled !== "boolean"
        || typeof saved.generation !== "number" || !Number.isSafeInteger(saved.generation) || saved.generation < 1) {
        throw new Error("Invalid saved cell generation.");
      }
      this.loaded.set(name, this.prepare(name, saved.source, saved.components, saved.enabled, saved.generation));
    }
    if (current !== undefined) {
      this.current = current === null ? null : cellName(current);
      if (this.current && !this.loaded.get(this.current)?.saved.enabled) throw new Error("Invalid current cell.");
    }
  }

  private prepare(name: string, source: string, components?: JsonValue, enabled = true, generation = (this.loaded.get(name)?.saved.generation ?? 0) + 1) {
    if (!this.loaded.has(name) && this.loaded.size >= 24) throw new Error("The conversation has reached 24 made cells.");
    const saved = { name, generation, enabled, ...cellSources(name, source, components) };
    const inputs = Object.values(cellFiles(saved));
    const size = inputs.reduce((n, text) => n + text.length, 0);
    let total = size;
    for (const [key, other] of this.loaded) if (name !== key) total += other.size;
    if (total > 128 * 1024) throw new Error("The conversation's bounded cell store is full.");
    const code = this.compile(inputs, name);
    for (const [key, other] of this.loaded) {
      if (name === key) continue;
      for (const field of ["functions", "commands", "help"] as const) {
        for (const id of code[field].keys()) if (other.code[field].has(id)) throw new Error(id + " already belongs to " + key + ".");
      }
    }
    for (const fn of code.functions.keys()) if (this.occupied(fn)) throw new Error(fn + " already belongs to the layer.");
    return { saved, code, size };
  }

  private activate(next: Loaded<T>) {
    const { name } = next.saved;
    this.loaded.set(name, next);
    this.changed.add(name);
    this.inspected.add(name);
    this.invalidate();
  }

  private describe(name: string) {
    const { saved, code } = this.loaded.get(name)!;
    this.inspected.add(name);
    return { name, generation: saved.generation, enabled: saved.enabled, definitions: [...code.functions.keys()],
      commands: [...code.commands.keys()], hooks: code.hooks, topics: [...code.help.keys()],
      path: main(name), files: Object.keys(cellFiles(saved)) };
  }

  receipts() {
    const nodecodeCells = [...this.inspected].map((name) => this.describe(name));
    const nodecodeCellSources = [...this.changed].map((name) => this.loaded.get(name)!.saved);
    this.inspected.clear();
    this.changed.clear();
    return { nodecodeCells, nodecodeCellSources, nodecodeCurrentCell: this.current };
  }

  async call(verb: string, args: JsonValue[], host: Call): Promise<JsonValue> {
    if (verb === "write-file" || verb === "edit") {
      const name = fromPath(args[0]);
      if (!name || !this.loaded.has(name)) return host(verb, args);
      const prior = this.loaded.get(name)!.saved;
      const path = normalizeWorkspacePath(args[0] as string);
      const before = path === main(name) ? prior.source : prior.components[path];
      if (!prior.enabled) throw new Error("Unpark " + name + " before editing its source.");
      if (typeof args[1] !== "string" || args.length !== (verb === "edit" ? 3 : 2)) throw new Error("Invalid cell file arguments.");
      let source = args[1];
      if (verb === "edit") {
        const replacement = args[2];
        if (before === undefined || typeof replacement !== "string" || !source || before.split(source).length !== 2) {
          throw new Error("A cell edit needs exactly one match in the loaded source.");
        }
        source = before.replace(source, () => replacement);
      }
      // Stage the complete generation before the approved write. The host
      // compares the loaded source and commits against its actual revision.
      const next = path === main(name) ? this.prepare(name, source, prior.components)
        : this.prepare(name, prior.source, { ...prior.components, [path]: source });
      const receipt = await host("save-cell", [path, source, before ?? null]);
      this.activate(next);
      return receipt;
    }
    if (verb === "cells" || verb === "leave-cell" || verb === "current-cell") {
      if (args.length) throw new Error(verb + " takes no arguments.");
      if (verb === "cells") return [...this.loaded.keys()].sort().map((name) => this.describe(name));
      const previous = this.current;
      if (previous) this.inspected.add(previous);
      if (verb === "leave-cell") {
        this.current = null;
        this.invalidate();
      }
      return previous;
    }
    if (verb !== "new-cell" && args.length !== 1) throw new Error(verb + " expects one argument.");
    const name = cellName(verb === "load-source" ? fromPath(args[0]) : args[0]);
    if (verb === "cell-directory") return directory(name);
    const existing = this.loaded.get(name);
    if (verb === "new-cell") {
      if (existing) throw new Error("Cell already exists. Use enter-cell.");
      const opts = keywords(args.slice(1));
      const description = opts.description ?? name;
      if (Object.keys(opts).some((key) => key !== "description") || typeof description !== "string") {
        throw new Error("new-cell accepts :description text in the browser workspace.");
      }
      const source = ";;;; " + name + ".lisp — " + description.replace(/[\r\n]/gu, " ") + "\n";
      const next = this.prepare(name, source);
      await host("save-cell", [main(name), source, null]);
      this.activate(next);
      this.current = name;
      return directory(name);
    }
    if (verb === "load-source" || verb === "enter-cell" || verb === "unpark-cell") {
      if (existing && !existing.saved.enabled && verb !== "unpark-cell") throw new Error("Cell is parked. Use unpark-cell.");
      // Discover sibling components in the same directory. Only canonical
      // direct .lisp children are ever read; every read has its own review.
      const listing = await host("list-files", [directory(name)]);
      if (typeof listing !== "string") throw new Error("Expected a cell directory listing.");
      const paths = new Set<string>();
      for (const row of listing.split("\n")) {
        const path = row.split(" ", 1)[0]!;
        if (path.startsWith(directory(name)) && COMPONENT.test(path.slice(directory(name).length))) paths.add(path);
      }
      if (!paths.has(main(name)) || (verb === "load-source" && !paths.has(normalizeWorkspacePath(args[0] as string)))) {
        throw new Error("Missing cell source. Check (cell-directory name).");
      }
      if (paths.size >= MAX_HOST_CALLS) throw new Error("Too many source files for one cell load.");
      const parts: Record<string, string> = {};
      for (const path of [...paths].sort()) {
        const text = await host("read-file", [path]);
        if (typeof text !== "string") throw new Error("Expected a text cell source.");
        parts[path] = text;
      }
      const source = parts[main(name)]!;
      delete parts[main(name)];
      const next = this.prepare(name, source, parts);
      if (!existing || !sameCellCode(existing.saved, next.saved) || !existing.saved.enabled) this.activate(next);
      this.inspected.add(name);
      if (verb === "enter-cell") this.current = name;
      return directory(name);
    }
    if (verb !== "park-cell" || !existing) throw new Error("No loaded cell " + name + ".");
    this.activate({ ...existing, saved: { ...existing.saved, enabled: false } });
    if (this.current === name) this.current = null;
    return name;
  }
}
