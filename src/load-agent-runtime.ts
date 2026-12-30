import { loadRetryableChunk } from "./ui/chunk-recovery";
import type { RunTurnOptions, TurnResult } from "./core/agent";

type AgentRuntime = typeof import("./core/agent");
type PrimeRuntimeModule = typeof import("./prime/runtime/runtime");

let agentRuntime: Promise<AgentRuntime> | undefined;
let primeRuntimePromise: Promise<PrimeRuntimeModule> | undefined;

export const NODECODE_SELECTION = "nodecode.session.runtime.selected";
export const DEFAULT_AGENT_RUNTIME = "nodecode";
export type AgentRuntimeKind = "airship-core" | "prime" | "nodecode";
export type { PrimeRuntimeKind as PrimeRuntimeKindAlias } from "./prime/runtime/runtime";

/**
 * Explicit Nodecode admission precedes any records from the shared kernel.
 * Historical Prime journals can predate selection markers altogether.
 */
export function sessionRuntimeKind(events: readonly { type: string }[]): AgentRuntimeKind | "unpinned" {
  for (const event of events) {
    if (event.type === NODECODE_SELECTION) return "nodecode";
    if (event.type.startsWith("prime.")) return "prime";
  }
  for (const event of events) {
    // turn-requested starts the airship-engine convention surface: the origin
    // of a journal populated only by airship turn protocol is airship-core.
    if (event.type.startsWith("turn.") || event.type.startsWith("inference.")) return "airship-core";
  }
  return "unpinned";
}

/** Journal ownership is permanent. Only a fresh conversation gets the new default. */
export async function runTurn(options: RunTurnOptions & { runtime?: AgentRuntimeKind }): Promise<TurnResult> {
  // The override is caller-owned authority. Snapshot it synchronously so it
  // cannot change while the journal read or lazy engine import is in flight.
  const callerRuntime = options.runtime;
  const turnOptions = { ...options };
  const events = await options.journal.readEvents(options.sessionId);
  const history = sessionRuntimeKind(events);
  const selection: AgentRuntimeKind = callerRuntime ?? (history === "unpinned" ? DEFAULT_AGENT_RUNTIME : history);

  if (callerRuntime !== undefined) {
    if (history !== "unpinned" && history !== callerRuntime && (history === "nodecode" || callerRuntime === "nodecode")) {
      throw new Error(`runtime selection mismatch: this session runs ${history}; fork the session to use the ${callerRuntime} runtime.`);
    }
    if (callerRuntime === "airship-core" && history === "prime") {
      throw new Error(`runtime selection mismatch: this session is prime-pinned by journal records; fork the session to use the airship-core runtime.`);
    }
    if (callerRuntime === "prime" && history === "airship-core") {
      throw new Error(`runtime selection mismatch: this session runs airship-core; fork the session to use the prime runtime.`);
    }
  }

  if (selection === "nodecode") {
    const engine = await loadRetryableChunk(
      "nodecode-browser",
      () => import("./nodecode/nodecode-browser"),
      "/src/nodecode/nodecode-browser.ts",
    );
    return engine.runNodecodeTurn(turnOptions);
  }
  if (selection === "prime") {
    if (!primeRuntimePromise) {
      const pending = loadRetryableChunk(
        "runtime",
        () => import("./prime/runtime/runtime"),
        "/src/prime/runtime/runtime.ts",
      );
      primeRuntimePromise = pending;
      void pending.catch(() => {
        if (primeRuntimePromise === pending) primeRuntimePromise = undefined;
      });
    }
    return (await primeRuntimePromise).runPrimeTurn({ ...turnOptions, runtime: selection });
  }
  if (!agentRuntime) {
    const pending = loadRetryableChunk(
      "agent",
      () => import("./core/agent"),
      "/src/core/agent.ts",
    );
    agentRuntime = pending;
    void pending.catch(() => {
      if (agentRuntime === pending) agentRuntime = undefined;
    });
  }
  return (await agentRuntime).runTurn(options);
}
