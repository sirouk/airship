/**
 * Anchored, joined workers (src/organism/fork.lisp). Unlike a UI fork this
 * anchor can be the parent's *open* eval: close only unfinished calls in the
 * child seed with an interrupted notice. Never write replies into the parent.
 */
import { materializeMessages } from "../core/agent";
import type { JsonValue, ToolContext } from "../core/contracts";
import {
  canonicalForkContextSeed, FORK_CONTEXT_EVENT_TYPE, prepareForkContext, sealForkContextSeed, verifyForkContextSeed,
} from "../core/fork-context";
import type { DurableEvent, EventJournal, SessionRecord } from "../core/journal";
import { kernelCall } from "./lisp";
import { restoreLayer } from "./generations";
import { record } from "./recall";

/** fork-ran. Join only operations with a recorded outcome, never an
 * unapproved request, an argument map, a tool result or a reasoning event. */
export function forkRan(events: readonly DurableEvent[]): Record<string, JsonValue> {
  const notes = new Map<string, string>();
  const ran: string[] = [];
  let omitted = 0;
  for (const event of events) {
    const id = event.operationId;
    if (!id) continue;
    if (event.type === "tool.requested") {
      const call = record(record(event.payload)?.call);
      if (typeof call?.name !== "string") continue;
      const form = call.name === "eval" ? record(call.arguments)?.form : undefined;
      const note = typeof form === "string" ? form.trim().split(/[\r\n]/u, 1)[0]!.trim() : "";
      notes.set(id, note ? note.length > 120 ? note.slice(0, 119) + "…" : note : call.name);
    } else if (event.type === "tool.resulted" || event.type === "tool.failed") {
      const note = notes.get(id);
      if (!note) continue;
      if (ran.length < 32) ran.push(note);
      else omitted++;
    }
  }
  return omitted ? { ran, ranOmitted: omitted } : { ran };
}

export async function forkAnchor(
  journal: EventJournal,
  parent: SessionRecord,
  context: ToolContext,
  from: JsonValue | undefined,
  live: JsonValue,
) {
  const events = await journal.readEvents(parent.id, 0, context.signal);
  if (events.some((event) => event.type === "nodecode.fork")) throw new Error("A fork cannot fork.");
  const requests = events.filter((event) => event.type === "turn.requested");
  if (requests.at(-1)?.turnId !== context.turnId || events.at(-1)?.digest !== parent.headDigest) {
    throw new Error("Parent head changed before the fork anchor.");
  }
  if (from !== undefined && !await kernelCall("fork-turn-from-p", from, context.signal)) {
    throw new Error("Expected an earlier turn: -N turns back or a turn id.");
  }
  const earlier = requests.slice(0, -1);
  const target = from === undefined ? requests.at(-1)
    : typeof from === "number" && Number.isInteger(from) && from < 0 ? earlier.at(from)
    : earlier.find((request) => request.turnId === from);
  if (!target) throw new Error("No such earlier turn in this conversation.");
  const end = from === undefined ? events.length - 1
    : events.findIndex((event) => event.turnId === target.turnId && event.type === "turn.completed");
  if (end < 0) throw new Error("Earlier forks require a completed turn.");
  const boundary = events[end]!;
  const prefix = events.slice(0, end + 1);
  const inherited = canonicalForkContextSeed(prefix.find((event) => event.type === FORK_CONTEXT_EVENT_TYPE)?.payload);
  if (parent.manifest.lineage && (!inherited || !await verifyForkContextSeed(inherited))) {
    throw new Error("Invalid parent fork seed.");
  }
  const messages = materializeMessages(prefix, {
    injectLatestContext: false,
    forkContextScope: { sessionId: parent.id, lineage: parent.manifest.lineage },
    verifiedForkContextDigest: inherited?.contextDigest,
  });
  if (from === undefined) {
    const open = messages.map((message) => message.role).lastIndexOf("assistant");
    const answered = new Set(messages.slice(open + 1).map((message) => message.toolCallId));
    for (const call of messages[open]?.toolCalls ?? []) {
      if (!answered.has(call.id)) messages.push({
        role: "tool", toolCallId: call.id, content: "[Interrupted here: the parent is waiting for this fork. Do not rerun.]",
      });
    }
    messages.push({ role: "assistant", content: "[Fork boundary: the parent continues independently.]" });
  }
  const prepared = prepareForkContext(messages);
  const snapshot = from === undefined ? live : restoreLayer(prefix).snapshot();
  return {
    lineage: {
      version: 1 as const, kind: "fork" as const, sourceSessionId: parent.id,
      sourceHeadSequence: boundary.sequence, sourceHeadDigest: boundary.digest,
    },
    async seed(destination: Readonly<SessionRecord>) {
      const seed = await sealForkContextSeed({
        forkSessionId: destination.id, sourceSessionId: parent.id,
        sourceHeadSequence: parent.headSequence, sourceHeadDigest: parent.headDigest,
        sourceBoundarySequence: boundary.sequence, sourceBoundaryDigest: boundary.digest,
      }, prepared);
      return [
        { type: FORK_CONTEXT_EVENT_TYPE, payload: seed as unknown as JsonValue },
        { type: "nodecode.fork", payload: { anchor: target.turnId!, snapshot } },
      ];
    },
  };
}
