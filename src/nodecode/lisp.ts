/**
 * Airship's browser subset of Nodecode's eval seam (src/engine/exec.lisp).
 * This is a reader and interpreter, never JavaScript compilation. A symbol
 * can resolve only to a lexical binding, a retained form, or a named verb.
 */
import type { JsonValue } from "../core/contracts";
import { CELL_VERBS, MadeCells, type CellCode } from "./cells";
import { bindLambda, lambdaList, takesEveryCall } from "./lambda";
import { forms as kernelForms } from "./upstream.json";

export const MAX_FORM = 32_768;
const MAX_DEPTH = 64;
const MAX_STEPS = 10_000;
const MAX_VALUE_CHARS = 128 * 1024;
const MAX_DEFINITIONS = 64;
const MAX_LAYER_CHARS = MAX_FORM * 2;

type SymbolForm = { symbol: string };
export type Form = number | string | SymbolForm | Form[];
type FunctionCell = { params: Form[]; shape: ReturnType<typeof lambdaList>; body: Form[]; source: string };
type Probe = {
  check: Form;
  target?: string;
  serve?: (call: (fn?: FunctionCell) => Promise<JsonValue>) => Promise<JsonValue>;
};
type Bindings = Map<string, JsonValue> & { functions?: Map<string, FunctionCell & { closure: Bindings }> };
function childScope(parent?: Bindings): Bindings {
  const child: Bindings = new Map(parent);
  if (parent?.functions) child.functions = parent.functions;
  return child;
}
type Verb = (name: string, args: JsonValue[], check?: Form, during?: Form) => Promise<JsonValue>;

function symbol(form: Form | undefined): string {
  if (!form || typeof form !== "object" || Array.isArray(form)) throw new Error("Expected a symbol.");
  return form.symbol;
}

function readForms(text: string, allowEmpty = false, sources?: WeakMap<Form[], string>) {
  if ((!allowEmpty && !text.trim()) || text.length > MAX_FORM) throw new Error("Expected 1–32768 characters of Lisp.");
  let cursor = 0;
  let count = 0;
  const skip = () => {
    while (cursor < text.length) {
      if (text[cursor] === ";") {
        while (cursor < text.length && text[cursor] !== "\n") cursor++;
      } else if (/\s/u.test(text[cursor]!)) cursor++;
      else break;
    }
  };
  const read = (depth: number): Form => {
    if (depth > MAX_DEPTH || ++count > MAX_STEPS) throw new Error("Lisp reader budget exceeded.");
    skip();
    const ch = text[cursor++];
    if (ch === undefined || ch === ")") throw new Error("Unexpected end or closing parenthesis.");
    if (ch === "'") return [{ symbol: "quote" }, read(depth + 1)];
    if (ch === "#" && text[cursor] === "'") {
      cursor++;
      return [{ symbol: "function" }, read(depth + 1)];
    }
    if (ch === "(") {
      const start = cursor - 1;
      const values: Form[] = [];
      skip();
      while (text[cursor] !== ")") {
        values.push(read(depth + 1));
        skip();
      }
      cursor++;
      if (sources && values.length && typeof values[0] === "object" && !Array.isArray(values[0])
        && ["defun", "define-skill"].includes(values[0].symbol)) sources.set(values, text.slice(start, cursor));
      return values;
    }
    if (ch === '"') {
      let value = "";
      while (cursor < text.length) {
        const c = text[cursor++];
        if (c === '"') return value;
        // In a Lisp string \ escapes exactly the next character, not a C escape.
        value += c === "\\" ? text[cursor++] : c;
      }
      throw new Error("Unterminated Lisp string.");
    }
    const start = cursor - 1;
    while (cursor < text.length && !/[\s()'";]/u.test(text[cursor]!)) cursor++;
    const token = text.slice(start, cursor);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(token) && Number.isFinite(Number(token))) return Number(token);
    if (!/^(?:&[a-z-]{1,32}|[a-z0-9_+*/<=>$?!:.-]{1,96})$/iu.test(token)) throw new Error("Unsupported Lisp reader syntax.");
    return { symbol: token.toLowerCase() };
  };
  const forms: { form: Form; source: string }[] = [];
  skip();
  while (cursor < text.length) {
    const start = cursor;
    const form = read(0);
    forms.push({ form, source: text.slice(start, cursor) });
    skip();
  }
  if (!forms.length && !allowEmpty) throw new Error("A Lisp snippet needs a form.");
  return forms;
}

function quote(form: Form): JsonValue {
  if (Array.isArray(form)) return form.map(quote);
  return typeof form === "object" ? form.symbol : form;
}

// Structural substitution, like fork-version. Never rename a string literal
// or evaluate a worker's reply as code.
export function printForm(form: Form, rival?: string, name?: string): string {
  if (Array.isArray(form)) return "(" + form.map((item) => printForm(item, rival, name)).join(" ") + ")";
  if (typeof form === "string") return '"' + form.replace(/["\\]/gu, "\\$&") + '"';
  if (typeof form === "number") {
    if (/e/iu.test(String(form))) throw new Error("Cannot round-trip exponent notation.");
    return String(form);
  }
  return form.symbol === rival ? name! : form.symbol;
}

function numeric(value: JsonValue): number {
  if (typeof value !== "number") throw new Error("Expected a number.");
  return value;
}

function arity(args: unknown[], required: number, optional = 0) {
  if (args.length < required || args.length > required + optional) throw new Error("Incorrect argument count.");
}

const SPECIAL = new Set(["quote", "let", "let*", "loop", "flet", "labels", "function", "lambda", "mapcar", "reduce", "funcall", "apply", "if", "cond", "when", "unless", "and", "or", "progn", "defun", "define-skill", "define-memory", "definition-text", "help", "index", "$"]);
const BUILTINS = new Set(["+", "-", "*", "/", "=", "<", ">", "<=", ">=", "equal", "not", "list", "length", "car", "cdr", "nth", "first", "rest", "1+", "1-",
  "floor", "getf", "eq", "stringp", "integerp", "minusp", "symbolp", "symbol-name", "listp", "consp", "cddr", "third", "string=", "error", "ppcre:scan"]);
const VERBS = new Set([...CELL_VERBS, "commands", "command", "define-cell", "generations", "generation-source", "restore-plan", "restore-generation", "held-definitions", "revert", "read-file", "write-file", "edit", "list-files", "search-text", "recall-log", "recall-entry", "tool", "fork", "sh"]);
export const truthy = (v: JsonValue) => v !== false && v !== null && !(Array.isArray(v) && !v.length);

function primitive(name: string, args: JsonValue[]): JsonValue {
  if (name === "error") throw new Error(String(args[0]).replace("~s", () => JSON.stringify(args[1] ?? null)));
  if (name === "eq" || name === "string=") { arity(args, 2); return args[0] === args[1]; }
  if (name === "stringp" || name === "symbolp") { arity(args, 1); return typeof args[0] === "string"; }
  if (name === "symbol-name") { arity(args, 1); return String(args[0]).toUpperCase(); }
  if (name === "integerp") { arity(args, 1); return Number.isSafeInteger(args[0]); }
  if (name === "minusp") { arity(args, 1); return numeric(args[0]!) < 0; }
  if (name === "listp") { arity(args, 1); return args[0] === null || Array.isArray(args[0]); }
  if (name === "consp") { arity(args, 1); return Array.isArray(args[0]) && args[0].length > 0; }
  if (name === "ppcre:scan") {
    arity(args, 2);
    // No arbitrary regular expressions. Only the anchored upstream cell-name grammar.
    if (args[0] !== "^[a-z0-9]+(?:-[a-z0-9]+)*$") throw new Error("Unsupported scan pattern.");
    return typeof args[1] === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(args[1]);
  }
  if (name === "list") return args;
  if (name === "getf") {
    arity(args, 2, 1);
    const [row, key, missing = null] = args;
    if (typeof key !== "string") throw new Error("Expected a property name.");
    if (row === null) return missing;
    if (Array.isArray(row)) {
      if (row.length % 2) throw new Error("Expected property/value pairs.");
      for (let i = 0; i < row.length; i += 2) if (row[i] === key) return row[i + 1]!;
      return missing;
    }
    if (typeof row !== "object") throw new Error("Expected a property list or result row.");
    const field = key.replace(/^:/u, "");
    if (!Object.hasOwn(row, field)) return missing;
    const value = row[field]!;
    // Browser rows print as ordinary JSON; the upstream plist exposes
    // statuses and verdicts as keywords, for (eq :found (getf ...)).
    if ((field === "status" || field === "verdict") && typeof value === "string") return ":" + value;
    return value;
  }
  if (name === "equal") { arity(args, 2); return JSON.stringify(args[0]) === JSON.stringify(args[1]); }
  if (name === "not") { arity(args, 1); return !truthy(args[0]!); }
  if (["car", "first", "cdr", "rest", "length", "nth", "cddr", "third"].includes(name)) {
    arity(args, name === "nth" ? 2 : 1);
    const seq = args.at(-1) ?? [];
    if (name === "length" && typeof seq === "string") return seq.length;
    if (!Array.isArray(seq)) throw new Error("Expected a list.");
    if (name === "cddr") return seq.slice(2);
    if (name === "third") return seq[2] ?? null;
    if (name === "length") return seq.length;
    if (name === "cdr" || name === "rest") return seq.slice(1);
    return seq[name === "nth" ? numeric(args[0]!) : 0] ?? null;
  }
  const numbers = args.map(numeric);
  const [a, b] = numbers;
  if (name === "floor") { arity(args, 1, 1); return Math.floor(a / (b ?? 1)); }
  if (name === "+") return numbers.reduce((x, y) => x + y, 0);
  if (name === "*") return numbers.reduce((x, y) => x * y, 1);
  if (name === "1+" || name === "1-") { arity(args, 1); return name === "1+" ? a + 1 : a - 1; }
  if (name === "-" || name === "/") {
    if (!numbers.length) throw new Error("Expected a number.");
    if (numbers.length === 1) return name === "-" ? -a : 1 / a;
    return numbers.reduce((x, y) => name === "-" ? x - y : x / y);
  }
  arity(args, 2);
  switch (name) {
    case "=": return a === b;
    case ">": return a > b;
    case "<": return a < b;
    case ">=": return a >= b;
    case "<=": return a <= b;
    default: throw new Error("Unsupported Lisp primitive.");
  }
}

function definition(form: Form, source: string): [string, FunctionCell] {
  if (!Array.isArray(form) || !["defun", "define-skill"].includes(symbol(form[0])) || !Array.isArray(form[2]) || form.length < 4) {
    throw new Error("Expected (defun name (parameters...) body...).");
  }
  const name = symbol(form[1]);
  if (BUILTINS.has(name) || SPECIAL.has(name) || VERBS.has(name) || !/^(?:fork-[1-4]\/)?[a-z][a-z0-9-]*$/u.test(name)) {
    throw new Error("Choose a new helper name; built-in verbs cannot be replaced.");
  }
  const params = form[2];
  return [name, { params, shape: lambdaList(params), body: form.slice(3), source }];
}

const kernel = new Map(kernelForms.map((source) => {
  const snippets = readForms(source);
  arity(snippets, 1);
  return definition(snippets[0]!.form, source);
}));

/** Run a pinned upstream predicate, with data bound lexically and no host access. */
export async function kernelCall(name: string, argument: JsonValue, signal: AbortSignal, ...extra: JsonValue[]) {
  if (!kernel.has(name)) throw new Error("Unknown kernel form.");
  const bindings = new Map([argument, ...extra].map((value, i) => ["arg" + i, value] as const));
  const result = await new BrowserLayer().run("(" + name + " " + [...bindings.keys()].join(" ") + ")", {}, async () => {
    throw new Error("A kernel predicate cannot invoke a host effect.");
  }, signal, bindings);
  if (result.isError) throw new Error(result.content);
  return result.value;
}

// organism/cell-dsl.lisp: stage registrations together, then install or
// retire the complete set with its source. Loading never evaluates a form.
function compileCell(sources: string[], owner: string): CellCode<FunctionCell> {
  const code: CellCode<FunctionCell> = { functions: new Map(), commands: new Map(), help: new Map(), hooks: [] };
  let clauses: Form[] | undefined;
  for (const source of sources) for (const { form, source: text } of readForms(source, true)) {
    if (Array.isArray(form) && symbol(form[0]) === "define-cell") {
      if (clauses || symbol(form[1]) !== owner) throw new Error("Expected one define-cell matching " + owner + ".");
      clauses = form.slice(2);
      continue;
    }
    const [key, fn] = definition(form, text);
    if (code.functions.has(key)) throw new Error("Duplicate cell definition: " + key);
    code.functions.set(key, fn);
  }
  if (code.functions.size + (clauses?.length ?? 0) > MAX_DEFINITIONS) throw new Error("Too many definitions in one cell.");
  if (!clauses) return code;
  let section = false;
  const sym = (symbol: string) => ({ symbol });
  const lambda = (form: Form | undefined) => {
    if (!Array.isArray(form) || symbol(form[0]) !== "lambda") throw new Error("Expected a lambda.");
    return definition([sym("defun"), sym("anonymous"), ...form.slice(1)], "")[1];
  };
  for (const clause of clauses) {
    if (!Array.isArray(clause)) throw new Error("Expected a define-cell clause.");
    const [kind, key, value, ...options] = clause;
    switch (symbol(kind)) {
      case ":section":
        if (section || clause.length !== 2 || !Array.isArray(key) || !key.length || key.some(k => typeof k !== "string" || !k)) {
          throw new Error("Expected one (:section (\"path\")) without native settings.");
        }
        section = true;
        break;
      case ":help": {
        const topic = symbol(key);
        if (!/^:[a-z][a-z0-9-]*$/u.test(topic) || [":keep", ":fork", ":generations"].includes(topic) || code.help.has(topic)
          || typeof value !== "string" || options.length !== 1 || typeof options[0] !== "string") throw new Error("Invalid or duplicate help topic.");
        code.help.set(topic, { summary: value, text: options[0] });
        break;
      }
      case ":command": {
        if (typeof key !== "string" || !/^[a-z][a-z0-9-]*$/u.test(key) || code.commands.has(key)) throw new Error("Invalid or duplicate command.");
        let description = "";
        for (let i = 0; i < options.length; i += 2) {
          const opt = symbol(options[i]), text = options[i + 1];
          if (![":description", ":argument-hint"].includes(opt) || typeof text !== "string") throw new Error("Unsupported command option.");
          if (opt === ":description") description = text;
        }
        let fn: FunctionCell | string;
        if (Array.isArray(value) && symbol(value[0]) === "function" && value.length === 2) {
          const target = symbol(value[1]);
          if (code.functions.has(target)) fn = target;
          else if (target === "identity") fn = lambda([sym("lambda"), [sym("x")], sym("x")]);
          else throw new Error("Command must name a function in this cell.");
        } else fn = lambda(value);
        code.commands.set(key, { fn, description });
        break;
      }
      case ":hook": {
        if (!Array.isArray(key) || key.length !== 2 || symbol(key[0]) !== "quote" || options.length) throw new Error("Expected a quoted function name.");
        const target = symbol(key[1]), original = code.functions.get(target);
        const hook = lambda(value);
        const params = hook.params.slice(1);
        const shape = lambdaList(params);
        if (!original || !hook.shape.required.length || code.hooks.includes(target) || !takesEveryCall(shape, original.shape)) {
          throw new Error("Hook one function in this cell, taking next and its arguments.");
        }
        // NEXT is lexical, not a global alias or a string the host can call.
        const next = [hook.params[0]!, original.params, ...original.body];
        definition([sym("defun"), ...next], "");
        code.functions.set(target, { source: original.source, params, shape,
          body: [[sym("flet"), [next], ...hook.body]] });
        code.hooks.push(target);
        break;
      }
      default: throw new Error("Unsupported define-cell clause: " + symbol(kind));
    }
  }
  if (!section) throw new Error("define-cell requires a :section.");
  return code;
}

/** Install syntax only. Never execute a saved form at load time. */
export class BrowserLayer {
  private readonly inherited = new Set<string>();
  private readonly layer = new Map<string, FunctionCell>();
  private readonly trial = new Map<string, FunctionCell>();
  private readonly held = new Map<string, FunctionCell>();
  readonly cells = new MadeCells<FunctionCell>(
    compileCell,
    (name) => this.layer.has(name) || kernel.has(name),
    () => this.trial.clear(),
  );

  restore(source: string): void {
    const snippets = readForms(source);
    arity(snippets, 1);
    this.keep(snippets[0]!.form, source, this.layer);
  }

  private lookup(name: string) {
    return kernel.get(name) ?? this.held.get(name) ?? this.trial.get(name) ?? this.layer.get(name) ?? this.cells.lookup(name);
  }

  names() { return [...new Set([...kernel.keys(), ...this.layer.keys(), ...this.cells.definitions().keys(), ...this.trial.keys()])]; }

  protectInherited() { for (const name of this.names()) this.inherited.add(name); }

  keptSources() { return new Map([...this.layer].map(([name, fn]) => [name, fn.source])); }

  keepable(name: string) {
    const standing = this.layer.get(name);
    if (this.inherited.size || !standing || this.trial.has(name) || name.includes("/")) {
      throw new Error(":keep requires a plain kept layer function outside a cell.");
    }
    if (this.held.has(name)) throw new Error(name + " is held. Revert it first.");
    return standing;
  }

  version(name: string, rival: string, source: string) {
    const forms = readForms(source);
    arity(forms, 1);
    const form = forms[0]!.form;
    if (!Array.isArray(form) || symbol(form[0]) !== "defun" || symbol(form[1]) !== rival) throw new Error("Expected a rival defun.");
    const visit = (part: Form): void => {
      if (Array.isArray(part)) return part.forEach(visit);
      if (typeof part === "object" && (VERBS.has(part.symbol) || ["define-memory", "define-skill", "index", "help"].includes(part.symbol))) {
        throw new Error("Rival code cannot invoke host verbs.");
      }
    };
    visit(form);
    const renamed = printForm(form, rival, name);
    const fn = definition(readForms(renamed)[0]!.form, renamed)[1];
    if (!takesEveryCall(fn.shape, this.keepable(name).shape)) throw new Error("Incompatible arguments: does not take every existing call.");
    return fn;
  }

  heldSources() { return [...this.held.values()].map((fn) => fn.source); }

  hold(name: string, fn: FunctionCell) {
    if (this.heldSources().reduce((n, source) => n + source.length, fn.source.length) > MAX_LAYER_CHARS) {
      throw new Error("Held definitions exceed the layer budget.");
    }
    this.held.set(name, fn);
  }

  restoreHeld(sources: JsonValue[]) {
    this.held.clear();
    for (const source of sources) {
      if (typeof source !== "string") throw new Error("Invalid held definition.");
      const form = readForms(source)[0]!.form;
      const [name] = definition(form, source);
      this.hold(name, this.version(name, name, source));
    }
  }

  snapshot() {
    return {
      nodecodeDefinitions: [...this.layer.values()].map((fn) => fn.source),
      nodecodeCellSources: this.cells.snapshot(),
      nodecodeCurrentCell: this.cells.current,
      nodecodeHeld: this.heldSources(),
    };
  }

  private keep(form: Form, source: string, target: Map<string, FunctionCell>, trial = target === this.trial) {
    const [name, cell] = definition(form, source);
    if (kernel.has(name)) throw new Error("A kernel definition cannot be replaced.");
    if (this.held.has(name)) throw new Error(name + " is held. Revert it first.");
    if (this.inherited.has(name)) throw new Error("A fork cannot replace an inherited definition: " + name);
    if (!trial && this.cells.owns(name)) throw new Error(name + " belongs to a cell. Edit its source file.");
    let size = source.length;
    for (const [key, current] of target) if (key !== name) size += current.source.length;
    if (size > MAX_LAYER_CHARS || (!target.has(name) && target.size >= MAX_DEFINITIONS)) {
      throw new Error("The conversation's bounded Lisp layer is full.");
    }
    target.set(name, cell);
    return name;
  }

  private recent: JsonValue[][] = [];

  async run(text: string | Probe, literals: Record<string, JsonValue>, verb: Verb, signal: AbortSignal,
    bindings: Bindings = new Map(), claimNames?: (names: string[]) => void) {
    const checking = typeof text !== "string";
    const sources = new WeakMap<Form[], string>();
    const snippets = checking ? [{ form: text.check }] : readForms(text, false, sources);
    const kept: string[] = [];
    const values: JsonValue[] = [];
    let steps = 0;
    let insideHold = 0;
    let serving: FunctionCell | undefined;
    let remaining = MAX_VALUE_CHARS * 4;
    const evaluate = async (form: Form, env: Bindings, depth: number): Promise<JsonValue> => {
      signal.throwIfAborted();
      if (++steps > MAX_STEPS || depth > MAX_DEPTH) throw new Error("Lisp execution budget exceeded.");
      const value = await interpret(form, env, depth);
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite arithmetic result.");
      // Charge every reference before a parent can duplicate it in a list.
      const size = JSON.stringify(value).length;
      remaining -= size;
      if (size > MAX_VALUE_CHARS || remaining < 0) throw new Error("Lisp value budget exceeded.");
      return value;
    };
    const interpret = async (form: Form, env: Bindings, depth: number): Promise<JsonValue> => {
      if (typeof form !== "object") return form;
      if (!Array.isArray(form)) {
        const name = form.symbol;
        if (name === "nil") return null;
        if (name === "t") return true;
        if (name.startsWith(":")) return name;
        if (env.has(name)) return env.get(name)!;
        if (/^[*]{1,3}$/u.test(name)) return this.recent[name.length - 1]?.at(-1) ?? null;
        if (/^[/]{1,3}$/u.test(name)) return this.recent[name.length - 1] ?? null;
        throw new Error("Unbound symbol: " + name);
      }
      if (!form.length) return null;
      const name = symbol(form[0]);
      const tail = form.slice(1);
      if (insideHold && (VERBS.has(name) || ["help", "index", "define-skill", "define-memory"].includes(name))) {
        throw new Error("Held code cannot invoke host verbs.");
      }
      if (name === "restore-generation" && (depth || snippets.length !== 1 || snippets[0]?.form !== form)) {
        throw new Error("Run restore-generation as the only form of an eval.");
      }
      const next = (item: Form) => evaluate(item, env, depth + 1);
      if (name === "quote") { arity(tail, 1); return quote(tail[0]!); }
      if (name === "and" || name === "or") {
        let result: JsonValue = name === "and" ? true : null;
        for (const item of tail) {
          result = await next(item);
          if (truthy(result) === (name === "or")) break;
        }
        return result;
      }
      if (name === "cond") {
        for (const clause of tail) {
          if (!Array.isArray(clause) || !clause.length) throw new Error("Expected a cond clause.");
          const test = await next(clause[0]!);
          if (truthy(test)) return clause.length > 1 ? body(clause.slice(1), env, depth) : test;
        }
        return null;
      }
      if (name === "when" || name === "unless") {
        if (!tail.length) throw new Error("Expected a test.");
        return truthy(await next(tail[0]!)) === (name === "when") ? body(tail.slice(1), env, depth) : null;
      }
      if (name === "if") {
        arity(tail, 2, 1);
        return truthy(await next(tail[0]!)) ? next(tail[1]!) : tail.length > 2 ? next(tail[2]!) : null;
      }
      if (name === "let" || name === "let*") {
        const bindings = tail[0];
        if (!Array.isArray(bindings)) throw new Error("Expected bindings in let.");
        const scope = childScope(env);
        for (const pair of bindings) {
          if (!Array.isArray(pair)) throw new Error("Expected (name value) in let.");
          arity(pair, 2);
          scope.set(symbol(pair[0]), await evaluate(pair[1]!, name === "let*" ? scope : env, depth + 1));
        }
        return body(tail.slice(1), scope, depth);
      }
      if (name === "progn") return body(tail, env, depth);
      if (name === "flet" || name === "labels") {
        if (!Array.isArray(tail[0])) throw new Error("Expected local function definitions.");
        const scope = childScope(env);
        scope.functions = new Map(env.functions);
        const names = new Set<string>();
        for (const local of tail[0]) {
          if (!Array.isArray(local)) throw new Error("Expected a local function.");
          const [key, fn] = definition([{ symbol: "defun" }, ...local], "");
          if (kernel.has(key) || names.has(key)) throw new Error("Invalid local function: " + key);
          names.add(key);
          // LABELS sees its own group; FLET sees only the outer scope.
          scope.functions.set(key, { ...fn, closure: name === "labels" ? scope : env });
        }
        return body(tail.slice(1), scope, depth);
      }
      if (["funcall", "apply", "mapcar", "reduce"].includes(name)) {
        const designator = typeof tail[0] === "object" && !Array.isArray(tail[0]) && env.functions?.has(tail[0].symbol)
          ? [{ symbol: "function" }, tail[0]] : tail[0];
        if (!Array.isArray(designator)) throw new Error("Expected #'name or a lambda.");
        const head = symbol(designator[0]);
        const target = head === "lambda" ? designator : (head === "function" || head === "quote") && designator.length === 2
          ? designator[1] : undefined;
        const lambda = Array.isArray(target) && symbol(target[0]) === "lambda"
          ? definition([{ symbol: "defun" }, { symbol: "anonymous" }, ...target.slice(1)], "")[1] : undefined;
        if (!lambda && SPECIAL.has(symbol(target))) throw new Error("A special form is not a callable function.");
        const invoke = (values: JsonValue[]) => {
          const scope = childScope(env);
          if (lambda) return invokeCell(lambda, values, scope, depth);
          // Bind data, never splice it as source. Re-enter the same evaluator
          // so host calls, checks, recursion and fuel retain their fences.
          const refs = values.map((value, i) => {
            const key = "arg" + i;
            scope.set(key, value);
            return { symbol: key };
          });
          return evaluate([target!, ...refs], scope, depth + 1);
        };
        const values: JsonValue[] = [];
        for (const arg of tail.slice(1)) values.push(await next(arg));
        const list = (v: JsonValue | undefined) => {
          if (v === null) return [];
          if (!Array.isArray(v)) throw new Error("Expected a list.");
          return v;
        };
        if (name === "funcall") return invoke(values);
        if (name === "apply") {
          const final = list(values.pop());
          return invoke(values.concat(final));
        }
        if (name === "mapcar") {
          if (!values.length) throw new Error("Mapcar needs a list.");
          const inputs = values.map(list);
          const length = Math.min(...inputs.map((input) => input.length));
          const results: JsonValue[] = [];
          for (let i = 0; i < length; i++) results.push(await invoke(inputs.map((input) => input[i]!)));
          return results;
        }
        const items = list(values[0]);
        if (values.length !== 1 && !(values.length === 3 && values[1] === ":initial-value")) {
          throw new Error("Reduce accepts a list and optional :initial-value.");
        }
        if (values.length === 1 && !items.length) return invoke([]);
        let value: JsonValue = values.length === 1 ? items[0]! : values[2]!;
        for (let i = values.length === 1 ? 1 : 0; i < items.length; i++) value = await invoke([value, items[i]!]);
        return value;
      }
      if (name === "function" || name === "lambda") throw new Error("A local function must be used in a call.");
      if (name === "loop") {
        const scope = childScope(env);
        const values: JsonValue[] = [];
        if (symbol(tail[0]) !== "for" || symbol(tail.at(-2)) !== "collect") throw new Error("Expected loop for … collect …");
        const variable = symbol(tail[1]);
        const collect = async (value: JsonValue) => {
          scope.set(variable, value);
          values.push(await evaluate(tail.at(-1)!, scope, depth + 1));
        };
        if (tail.length === 6 && symbol(tail[2]) === "in") {
          const items = await next(tail[3]!) ?? [];
          if (!Array.isArray(items)) throw new Error("Expected a list after in.");
          for (const item of items) await collect(item);
        } else if (tail.length === 8 && symbol(tail[2]) === "from" && symbol(tail[4]) === "to") {
          const start = numeric(await next(tail[3]!));
          const end = numeric(await next(tail[5]!));
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error("Expected integer loop bounds.");
          for (let i = start; i <= end; i++) await collect(i);
        } else throw new Error("Expected loop for … in … or from … to … collect …");
        return values;
      }
      if (name === "defun" || (name === "define-skill" && Array.isArray(tail[1]))) {
        throw new Error("Function definitions must be top-level forms.");
      }
      if (name === "define-memory" || name === "define-skill") {
        if (depth !== 0) throw new Error("Knowledge definitions must be top-level forms.");
        tail[0] = symbol(tail[0]);
      }
      const args: JsonValue[] = [];
      let check: Form | undefined;
      let during: Form | undefined;
      for (const item of tail) {
        const option = args.at(-1);
        if (name === "fork" && (option === ":check" || option === ":during")) {
          // Preserve the parsed syntax: normal quotation would collapse
          // strings and symbols. Never evaluate a check in the live layer.
          if ((option === ":check" ? check : during) !== undefined) throw new Error("Duplicate " + option + " option.");
          const syntax = typeof item === "object" && !Array.isArray(item) && item.symbol === "t" ? item
            : Array.isArray(item) && item.length === 2 && symbol(item[0]) === "quote" && typeof item[1] === "object" ? item[1] : undefined;
          if (!syntax) throw new Error("Expected one quoted Lisp " + option + " form, not a shell command.");
          if (option === ":check") check = syntax;
          else during = syntax;
          args.push(null);
        } else args.push(await next(item));
      }
      if (name === "$") {
        arity(args, 1);
        const key = args[0];
        if (typeof key !== "string" || !Object.hasOwn(literals, key) || typeof literals[key] !== "string") {
          throw new Error("Missing named literal in strings.");
        }
        return literals[key]!;
      }
      if (name === "help" || name === "definition-text" || name === "index") {
        arity(args, 0, 1);
        const key = String(args[0] ?? "").toLowerCase();
        if (!key) return [...SPECIAL, ...BUILTINS, ...VERBS, ...this.names()].sort();
        if (name === "help" && key === ":keep") {
          return "(fork \"Fix twice\" :keep 'twice :check '(= (twice 21) 42) :during '(loop for i from 1 to 40 collect (twice i))) races real calls. Without :during a failing original yields to the first passer. (held-definitions), (revert 'twice).";
        }
        if (name === "help" && (key === ":fork" || key === ":generations")) {
          return "(generations :newest 10) lists kept code. (fork :from 1 :check '(= (twice 21) 42)) finds the passing/failing boundary. (generation-source 1 \"math\") reads saved cell text; use 'twice for a kept function. Preview (restore-plan 1) before (restore-generation 1). :loaded-only t leaves all files untouched.";
        }
        const cell = this.lookup(key);
        if (name === "definition-text") return cell?.source ?? null;
        if (cell) return cell.source;
        const topic = this.cells.topic(key);
        if (topic && name === "help") return topic.text;
      }
      if (BUILTINS.has(name)) return primitive(name, args);
      if (checking && VERBS.has(name) && !["cells", "current-cell", "cell-directory"].includes(name)) {
        return verb(name, args);
      }
      if (name === "held-definitions") {
        arity(args, 0);
        return [...this.held.keys()].map((name) => ({ name }));
      }
      if (name === "commands") { arity(args, 0); return this.cells.commands(); }
      if (name === "command") {
        const command = await this.cells.command(args.shift(), verb);
        return invokeCell(command, args, childScope(), depth);
      }
      if (name === "revert") {
        arity(args, 1);
        const key = String(args[0]).toLowerCase();
        if (this.inherited.size || !this.held.delete(key)) throw new Error("No revertible hold for " + key);
        return key;
      }
      if (name === "new-cell") await kernelCall("made-cell-name", args[0] ?? null, signal);
      if (CELL_VERBS.has(name) || name === "write-file" || name === "edit") return this.cells.call(name, args, verb);
      const local = env.functions?.get(name);
      const target = checking && text.target === name && !local;
      const cell = local ?? (target && serving ? serving : this.lookup(name));
      if (cell) {
        if (target && text.serve && !serving) {
          // One timed call, including its own recursion. No other layer sees
          // the substitution, even on a cancelled or broken invocation.
          return text.serve(async (fn = cell) => {
            serving = fn;
            try { return await invokeCell(fn, args, childScope(), depth); }
            finally { serving = undefined; }
          });
        }
        const scope = childScope(local?.closure);
        if (this.held.get(name) === cell) {
          insideHold++;
          try { return await invokeCell(cell, args, scope, depth); }
          finally { insideHold--; }
        }
        return invokeCell(cell, args, scope, depth);
      }
      if (VERBS.has(name) || SPECIAL.has(name)) return verb(name, args, check, during);
      throw new Error("Unknown Lisp verb: " + name + ". Use (help) to list supported forms.");
    };
    const invokeCell = async (fn: FunctionCell, args: JsonValue[], scope: Bindings, depth: number): Promise<JsonValue> => {
      await bindLambda(fn.shape, args, scope, form => evaluate(form, scope, depth + 1));
      return body(fn.body, scope, depth);
    };
    const body = async (forms: Form[], scope: Bindings, depth: number) => {
      let result: JsonValue = null;
      for (const item of forms) result = await evaluate(item, scope, depth + 1);
      return result;
    };

    // PROGN's top-level definitions are one escrow, even when an effect
    // precedes the conflicting name. Quoted data and lexical helpers do not
    // claim global names. Capture exact subform text for journal replay.
    function topLevel(form: Form, out: Form[]) {
      if (Array.isArray(form) && form.length > 1 && symbol(form[0]) === "progn") {
        for (const part of form.slice(1)) topLevel(part, out);
      } else out.push(form);
    }
    let error: string | undefined;
    for (const { form } of snippets) {
      try {
        signal.throwIfAborted();
        const parts: Form[] = [];
        if (checking) parts.push(form);
        else topLevel(form, parts);
        const acts = new Map<Form, string>();
        for (const part of parts) {
          if (!Array.isArray(part) || !sources.has(part)) continue;
          if (symbol(part[0]) === "defun" || !truthy(await kernelCall("knowledge-form-p", quote(part), signal))) {
            acts.set(part, sources.get(part)!);
          }
        }
        if (claimNames && acts.size) {
          const trial = this.cells.current !== null;
          const draft = new Map(trial ? this.trial : this.layer);
          claimNames([...acts].map(([part, source]) => this.keep(part, source, draft, trial)));
        }
        let value: JsonValue = null;
        for (const part of parts) {
          const source = acts.get(part);
          if (!source) {
            value = await evaluate(part, bindings, 0);
            continue;
          }
          const trial = this.cells.current !== null;
          const name = this.keep(part, source, trial ? this.trial : this.layer);
          if (this.inherited.size) value = name + " (fork: live here, not kept)";
          else if (trial) value = name + " (live trial, not kept; write the cell source to keep it)";
          else { value = name; kept.push(source); }
        }
        values.push(value);
      } catch (failure) {
        signal.throwIfAborted();
        error = "ERROR in form " + (values.length + 1) + " of " + snippets.length + ": "
          + (failure instanceof Error ? failure.message : String(failure));
        break;
      }
    }
    this.recent = [values, ...this.recent.slice(0, 2)];
    const lines = values.map((value, i) => {
      const printed = typeof value === "string" ? value : value === null ? "NIL" : JSON.stringify(value);
      return i === values.length - 1 ? printed : printed.split("\n", 1)[0]!.slice(0, 160);
    });
    if (error) lines.push(error);
    return { content: lines.join("\n"), value: values.at(-1) ?? null, kept, ...this.cells.receipts(), ...(error ? { isError: true } : {}) };
  }
}
