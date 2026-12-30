/**
 * Nodecode browser driver. The provider/tool recursion in engine/turn.lisp
 * runs through Airship's journal loop, not the Prime runtime or a host service.
 */
import { runJournalLoop, type RunTurnOptions, type TurnResult } from "../core/agent";
import type { ApprovalPolicy, JsonValue } from "../core/contracts";
import { effectiveSessionContextPolicy, effectiveSessionModel } from "../core/journal";
import { createSessionManifest } from "../core/session-manifest";
import { objectArguments } from "../tools/schema";
import { maxForks, seconds as defaultSeconds } from "./upstream.json";
import { kernelCall } from "./lisp";
import { forkAnchor, forkRan } from "./fork";
import type { Rival } from "./race";
import { createNodecodeTools, nodecodeToolDefinitions } from "./tool-surface";

export function runNodecodeTurn(options: RunTurnOptions): Promise<TurnResult> {
  return run(options);
}

async function run(options: RunTurnOptions, siblings?: Map<string, string>, rival?: Rival): Promise<TurnResult> {
  const child = siblings !== undefined;
  const { journal, workspace } = options;
  // The worker can propose Lisp, not perform direct provider operations.
  // Approval of the outer fork never grants even a single inner eval.
  const approvalPolicy: ApprovalPolicy = rival ? {
    async review(tool, args, ctx) {
      const decision = tool.name === "eval" ? await options.approvalPolicy.review(tool, args, ctx) : "deny";
      if (decision !== "allow") rival.blocked = true;
      return decision;
    },
    takeProvenance: (ctx) => options.approvalPolicy.takeProvenance?.(ctx),
  } : options.approvalPolicy;
  if (!workspace) throw new Error("Nodecode requires the conversation's workspace.");
  const input = { workspace, airship: options.tools };
  let remaining = child ? 0 : maxForks;
  const tools = createNodecodeTools(input, {
    journal,
    approvalPolicy,
    rival,
    claimNames: siblings && ((names) => {
      // fork-fence: synchronous check then claim. A rejected compound form
      // must reserve nothing; a worker can refine its own previous definition.
      for (const name of names) {
        if (rival && name !== rival.name) throw new Error("Define only " + rival.name + ".");
        const owner = siblings.get(name);
        if (owner && owner !== options.sessionId) throw new Error(name + " is another fork's. The form was not evaluated.");
      }
      for (const name of names) siblings.set(name, options.sessionId);
    }),
    // Like organism/fork.lisp, await every result, preserve input order
    // and propagate cancellation. Never start a recursive fleet.
    async fork(value, context, snapshot, rivals) {
      const args = objectArguments(value);
      const tasks = args.tasks as string[];
      if (tasks.some((task) => !task.trim())) throw new Error("A fork task cannot be blank.");
      const seconds = Number(args.seconds ?? defaultSeconds);
      if (tasks.length > remaining) throw new Error(child ? "A fork cannot fork." : "This turn permits at most four forked tasks.");
      const parent = await journal.getSession(context.sessionId, context.signal);
      if (!parent) throw new Error("The parent session was not found.");
      const anchor = await forkAnchor(journal, parent, context, args.from, snapshot);
      remaining -= tasks.length;
      const pin = parent.manifest;
      const model = effectiveSessionModel(parent);
      const route = options.activeInferenceBinding ?? pin.inferenceBinding;
      // Scoped to this join, not to the Profile or a future call. Names
      // remain fenced even when one task finishes before the others.
      const owners = new Map<string, string>();
      const results = await Promise.allSettled(tasks.map(async (task, i): Promise<Record<string, JsonValue>> => {
        const manifest = await createSessionManifest({
          systemPrompt: pin.systemPrompt + "\n\n[fork " + (i + 1) + " of " + tasks.length + "]\nYou are a bounded worker. Do not fork or repeat interrupted calls. Others share your workspace; avoid overlapping edits. Define only your own names. Do not post, message or commit unless specifically authorized. Return findings, evidence and remaining limits.",
          providerId: route?.providerId ?? pin.providerId,
          model,
          ...(route ? { inferenceBinding: { ...route, modelId: model } } : {}),
          tools: nodecodeToolDefinitions(input),
          workspaceId: pin.workspaceId,
          profile: pin.profile,
          capabilityTier: pin.capabilityTier,
          securityPosture: options.transport.posture,
          contextPolicy: effectiveSessionContextPolicy(parent),
          turnContext: pin.turnContext,
        });
        manifest.lineage = { ...anchor.lineage, forkedAt: manifest.createdAt };
        context.signal.throwIfAborted();
        const session = await journal.createSession("fork " + (i + 1) + ": " + task.trim().slice(0, 64), manifest, anchor.seed);
        const timeout = AbortSignal.timeout(seconds * 1000);
        const signal = AbortSignal.any([context.signal, timeout]);
        const status = async (kind: string) =>
          String(await kernelCall("fork-turn-status", kind, context.signal)).slice(1);
        try {
          const result = await run({
            ...options, sessionId: session.id, content: task, images: undefined, voiceSessionId: undefined, signal, onSignal: undefined,
          }, owners, rivals?.[i]);
          if (rivals) {
            rivals[i]!.session = session.id;
            // Reader/schema failures can precede the evaluator's own result.
            // Never race an older successful draft from a failed proposal.
            if (result.events.some(e => e.type === "tool.failed" || e.type === "tool.denied")) rivals[i]!.blocked = true;
          }
          return {
            task, session: session.id, status: await status("turn.completed"), answer: result.content.slice(0, 12_000),
            truncated: result.content.length > 12_000, ...forkRan(result.events),
          };
        } catch (error) {
          const detail = (error instanceof Error ? error.message : String(error)).slice(0, 12_000);
          return {
            task, session: session.id, status: await status(timeout.aborted ? ":timeout" : signal.aborted ? "turn.cancelled" : "turn.failed"),
            answer: detail, error: detail, ...forkRan(await journal.readEvents(session.id, 0, context.signal)),
          };
        }
      }));
      context.signal.throwIfAborted();
      const rows: JsonValue[] = results.map((result, i): JsonValue => result.status === "fulfilled"
        ? result.value
        : { task: tasks[i], session: null, status: "failed", ran: [], answer: null,
          error: String(result.reason instanceof Error ? result.reason.message : result.reason).slice(0, 12_000) });
      return {
        content: JSON.stringify(rows),
        metadata: { children: rows.map((row) => (row as { session?: string }).session ?? null) },
        ...(results.some((result) => result.status === "rejected" || result.value.status !== "completed") ? { isError: true } : {}),
      };
    },
  });
  return runJournalLoop({ ...options, approvalPolicy, tools, maxSteps: options.maxSteps ?? 32 }, "nodecode");
}
