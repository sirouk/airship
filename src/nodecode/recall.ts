/**
 * Nodecode src/session/recall.lisp on a single Airship journal. Never return
 * private reasoning, request metadata, live environment or another session.
 */
import type { JsonValue } from "../core/contracts";
import type { DurableEvent } from "../core/journal";

export function record(value: JsonValue | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function conversationRow(event: DurableEvent) {
  const payload = record(event.payload);
  let text: JsonValue | undefined;
  let role: string;
  switch (event.type) {
    case "turn.requested": role = "user"; text = payload?.content; break;
    case "assistant.completed": role = "assistant"; text = record(payload?.message)?.content; break;
    case "tool.requested": {
      const call = record(payload?.call);
      if (!call) return;
      role = String(call.name);
      text = JSON.stringify(call.arguments);
      break;
    }
    case "tool.resulted":
    case "tool.denied":
    case "tool.failed":
      role = String(payload?.name);
      text = payload?.content;
      break;
    default: return;
  }
  if (typeof text !== "string") return;
  return { seq: event.sequence, at: event.recordedAt, kind: event.type, role, text };
}

export function keywords(args: JsonValue[]) {
  if (args.length % 2) throw new Error("Expected keyword/value pairs.");
  const entries: [string, JsonValue][] = [];
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (typeof key !== "string" || !/^:[a-z][a-z0-9_-]*$/u.test(key)) throw new Error("Expected :keyword.");
    entries.push([key.slice(1), args[i + 1]!]);
  }
  return Object.fromEntries(entries);
}

function integer(value: JsonValue, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error("Expected an integer between 1 and " + max + ".");
  }
  return value;
}

export function recall(events: readonly DurableEvent[], name: string, args: JsonValue[]): JsonValue {
  if (name === "recall-entry") {
    if (args.length !== 1) throw new Error("Expected (recall-entry seq).");
    const seq = integer(args[0]!);
    const event = events.find((entry) => entry.sequence === seq);
    return event ? conversationRow(event) ?? null : null;
  }
  const opts = keywords(args);
  if (Object.keys(opts).some((key) => !["before", "after", "limit", "clip", "match"].includes(key))) {
    throw new Error("Recall is conversation-local. Supported keywords: :match :before :after :limit :clip.");
  }
  const before = integer(opts.before ?? Number.MAX_SAFE_INTEGER);
  const after = opts.after === undefined ? 0 : integer(opts.after);
  const limit = integer(opts.limit ?? 20, 100);
  const clip = integer(opts.clip ?? 200, 1024);
  const match = String(opts.match ?? "").toLowerCase();
  let matched = 0;
  const rows: JsonValue[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.sequence >= before || event.sequence <= after) continue;
    const row = conversationRow(event);
    if (!row || (match && !row.text.toLowerCase().includes(match))) continue;
    matched++;
    if (rows.length >= limit) continue;
    const clipped = row.text.length > clip ? row.text.slice(0, clip - 1) + "…" : row.text;
    rows.push({ ...row, text: clipped.replace(/[\r\n\t]/gu, " ") });
  }
  if (matched > limit) rows.push({ matched, showing: limit });
  return rows.reverse();
}
