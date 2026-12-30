/** Ordinary browser Lisp lambda lists. The call-compatibility test follows
 * organism/provisional.lisp: call-shape, keywords-aligned-p, takes-every-call-p. */
import type { JsonValue } from "../core/contracts";
import type { Form } from "./lisp";

type Slot = { name: string; initial?: Form; supplied?: string; keyword?: string };
type Shape = {
  required: string[];
  optional: Slot[];
  rest?: string;
  keys?: Slot[];
  any?: boolean;
  aux: Slot[];
};

export function lambdaList(params: Form[]): Shape {
  const shape: Shape = { required: [], optional: [], aux: [] };
  const names = new Set<string>();
  const variable = (value?: Form) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || /^[:&]|^(nil|t)$/u.test(value.symbol)) {
      throw new Error("Expected a parameter name.");
    }
    if (names.has(value.symbol)) throw new Error("Duplicate parameter.");
    names.add(value.symbol);
    return value.symbol;
  };
  let mode = "required";
  for (let i = 0; i < params.length; i++) {
    const part = params[i]!;
    if (typeof part === "object" && !Array.isArray(part) && part.symbol.startsWith("&")) {
      const word = part.symbol;
      if (word === "&optional" && mode === "required") mode = "optional";
      else if (word === "&rest" && (mode === "required" || mode === "optional")) {
        shape.rest = variable(params[++i]);
        mode = "rest";
      } else if (word === "&key" && !shape.keys && mode !== "aux") {
        shape.keys = [];
        mode = "key";
      } else if (word === "&allow-other-keys" && mode === "key") {
        shape.any = true;
        mode = "done";
      } else if (word === "&aux" && mode !== "aux") mode = "aux";
      else throw new Error("Invalid lambda list at " + word);
    } else if (mode === "required") shape.required.push(variable(part));
    else {
      const items = Array.isArray(part) ? part : [part];
      if (items.length > (mode === "aux" ? 2 : 3) || mode === "rest" || mode === "done") throw new Error("Invalid lambda list.");
      const alias = mode === "key" && Array.isArray(items[0]) ? items[0] : undefined;
      const name = variable(alias ? alias[1] : items[0]);
      const slot: Slot = { name, initial: items[1], supplied: items[2] === undefined ? undefined : variable(items[2]) };
      if (mode === "key") {
        const key = alias?.[0];
        if (alias && (alias.length !== 2 || typeof key !== "object" || Array.isArray(key) || !key.symbol.startsWith(":"))) {
          throw new Error("Invalid keyword parameter.");
        }
        slot.keyword = key ? (key as { symbol: string }).symbol : ":" + name;
        if (shape.keys!.some(other => other.keyword === slot.keyword)) throw new Error("Duplicate keyword parameter.");
        shape.keys!.push(slot);
      } else (mode === "optional" ? shape.optional : shape.aux).push(slot);
    }
  }
  return shape;
}

export function takesEveryCall(next: Shape, old: Shape) {
  const start = next.required.length + next.optional.length;
  const before = old.required.length + old.optional.length;
  if (next.required.length > old.required.length) return false;
  if (!next.keys) return !!next.rest || (!old.keys && !old.rest && start >= before);
  if (next.any) {
    if (old.keys) return (before - start) % 2 === 0 && (before <= start || !old.optional.length);
    return !old.rest && (before <= start || (Math.max(old.required.length, start + 1) === before && (before - start) % 2 === 0));
  }
  if (!old.keys) return !old.rest && before <= start;
  return !old.any && start === before && old.keys.every(slot => next.keys!.some(item => slot.keyword === item.keyword));
}

export async function bindLambda(shape: Shape, args: JsonValue[], scope: Map<string, JsonValue>, evaluate: (form: Form) => Promise<JsonValue>) {
  const offset = shape.required.length + shape.optional.length;
  if (args.length < shape.required.length || (!shape.keys && !shape.rest && args.length > offset)) throw new Error("Incorrect argument count.");
  shape.required.forEach((name, index) => scope.set(name, args[index]!));
  if (!shape.optional.length && !shape.keys && !shape.rest && !shape.aux.length) return;
  const extra = args.slice(offset);
  const keywords = new Map<JsonValue, JsonValue>();
  if (shape.keys) {
    if (extra.length % 2) throw new Error("Expected keyword arguments in pairs.");
    for (let i = 0; i < extra.length; i += 2) {
      if (!keywords.has(extra[i]!)) keywords.set(extra[i]!, extra[i + 1]!);
    }
    const permit = keywords.get(":allow-other-keys");
    if (!shape.any && (permit == null || permit === false || (Array.isArray(permit) && !permit.length))) {
      const accepted = new Set([":allow-other-keys", ...shape.keys.map(slot => slot.keyword!)]);
      for (const key of keywords.keys()) if (typeof key !== "string" || !accepted.has(key)) throw new Error("Unknown keyword argument.");
    }
  }
  const bind = async (slot: Slot, value?: JsonValue) => {
    scope.set(slot.name, value !== undefined ? value : slot.initial !== undefined ? await evaluate(slot.initial) : null);
    if (slot.supplied) scope.set(slot.supplied, value !== undefined ? true : null);
  };
  let index = shape.required.length;
  for (const slot of shape.optional) await bind(slot, args[index++]);
  if (shape.rest) scope.set(shape.rest, extra.length ? extra : null);
  if (shape.keys) for (const slot of shape.keys) await bind(slot, keywords.get(slot.keyword!));
  for (const slot of shape.aux) await bind(slot);
}
