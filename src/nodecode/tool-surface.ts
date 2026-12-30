import { approvalProvenance } from "../approvals/modes";
import type { ApprovalPolicy, JsonValue, ToolContext, ToolDefinition, ToolExecutionResult } from "../core/contracts";
import { randomUuid } from "../core/id";
import type { EventJournal } from "../core/journal";
import { ToolRegistry } from "../tools/registry";
import { objectArguments, requiredString } from "../tools/schema";
import type { WorkspacePort } from "../workspace/contracts";
import { MAX_HOST_CALLS } from "./cells";
import { checkGenerations, generations, generationSource, history, restoreLayer, restorePlan } from "./generations";
import { BrowserLayer, MAX_FORM, printForm } from "./lisp";
import { race, type Rival } from "./race";
import { keywords, recall, record } from "./recall";

type Surface = { workspace: WorkspacePort; airship: ToolRegistry };
type Host = {
  journal: EventJournal;
  approvalPolicy: ApprovalPolicy;
  claimNames?: (names: string[]) => void;
  rival?: Rival;
  fork: (args: JsonValue, context: ToolContext, snapshot: JsonValue, rivals?: Rival[]) => Promise<ToolExecutionResult>;
};

// Nodecode's provider verb and literal channel. The reader implements a
// finite dialect, not SBCL, and never exposes a JavaScript object namespace.
const evaluate: ToolDefinition = {
  name: "eval",
  effect: "execute",
  description: "Evaluate bounded Nodecode Lisp. Try (help), (index \"topic\"), (recall-log :match \"topic\"), (defun twice (x) (* 2 x)), (edit path ($ \"old\") ($ \"new\")). (new-cell \"math\") enters a cell. Write definitions to /workspace/nodecode/cells/math/math.lisp with write-file to keep them; eval definitions there are trials. (cells), (leave-cell), (enter-cell \"math\"). Supply named text in strings. Effects are reviewed separately. No native Lisp, OS or background jobs.",
  inputSchema: {
    type: "object",
    properties: {
      form: { type: "string", minLength: 1, maxLength: MAX_FORM },
      strings: { type: "object", maxProperties: 16, additionalProperties: { type: "string", maxLength: MAX_FORM } },
    },
    required: ["form"],
    additionalProperties: false,
  },
};

const fork: ToolDefinition = {
  name: "fork",
  effect: "execute",
  description: "Run 1–4 bounded independent assignments in parallel, each in a journaled child conversation. Uses the same provider and model; returns answers or errors, not just a dispatch notice. Children cannot fork.",
  inputSchema: {
    type: "object",
    properties: {
      tasks: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 8192 } },
      seconds: { type: "integer", minimum: 1, maximum: 900 },
      from: { type: ["integer", "string"], maximum: -1, minLength: 1, description: "Earlier turn: -N turns back or the turn ID." },
    },
    required: ["tasks"],
    additionalProperties: false,
  },
};

export function nodecodeToolDefinitions(input: Surface): ToolDefinition[] {
  return [...input.airship.definitions(), structuredClone(evaluate), structuredClone(fork)]
    .sort((a, b) => a.name.localeCompare(b.name));
}

function action(name: string, args: JsonValue[]): [string, JsonValue] {
  const [a, b, c] = args;
  const count = (required: number) => {
    if (args.length !== required) throw new Error(name + " expects " + required + " arguments.");
  };
  switch (name) {
    case "read-file": count(1); return ["read_file", { path: a }];
    case "write-file": count(2); return ["write_file", { path: a, content: b }];
    case "edit": count(3); return ["replace_text", { path: a, oldText: b, newText: c }];
    case "list-files": count(args.length ? 1 : 0); return ["list_files", args.length ? { path: a } : {}];
    case "search-text": count(1); return ["search_text", { query: a }];
    case "sh": count(1); return ["execute_shell", { script: a, writeBack: false }];
    case "index": count(1); return ["search_memory", { query: a }];
    case "help": count(1); return ["recall_memory", { query: a }];
    case "define-skill":
    case "define-memory": {
      const options = keywords(args.slice(2));
      if (typeof a !== "string" || typeof b !== "string" || Object.keys(options).some((key) => key !== "type")) {
        throw new Error("Expected a name, sentence and optional :type.");
      }
      const kind = options.type ?? (name === "define-skill" ? ":skill" : ":reference");
      if (typeof kind !== "string" || ![":skill", ":reference", ":feedback", ":user", ":lesson", ":project"].includes(kind)) {
        throw new Error("Unsupported knowledge type.");
      }
      return ["update_memory", { action: "remember", content: b, source: "nodecode:" + a + kind }];
    }
    case "tool": {
      if (typeof a !== "string" || a === "eval") throw new Error("Expected a non-recursive tool name.");
      return [a, keywords(args.slice(1))];
    }
    default: throw new Error("Unsupported browser verb: " + name);
  }
}

/** A Lisp operation is not the provider call. Its ticket, parameters and
 * result stay distinct, and a grant to evaluate never grants an inner write. */
async function dispatch(host: Host, registry: ToolRegistry, outer: ToolContext, tool: string, args: JsonValue) {
  const context = { ...outer, operationId: "nodecode:" + randomUuid() };
  const { sessionId, turnId, operationId, signal } = context;
  const note = async (phase: string, details: Record<string, JsonValue>) => {
    await host.journal.append(sessionId, [{
      type: "nodecode.operation", operationId, turnId,
      payload: { parent: outer.operationId, name: tool, phase, ...details },
    }]);
  };
  signal.throwIfAborted();
  const decision = await registry.review(tool, args, context, host.approvalPolicy);
  await note(decision, { arguments: args, approval: approvalProvenance(host.approvalPolicy, context) ?? null });
  if (decision !== "allow") throw new Error("Permission denied for " + tool + ".");
  let result;
  try {
    result = await registry.executeApproved(tool, args, context);
  } catch (error) {
    await note("failed", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  await note(result.isError ? "failed" : "completed", { metadata: result.metadata ?? null });
  // A joined worker failure is data for the calling Lisp form, not a
  // reason to lose a successful sibling. The operation still records failure.
  if (result.isError && !(tool === "fork" && Array.isArray(record(result.metadata)?.children))) throw new Error(result.content);
  return result;
}

export function createNodecodeTools(input: Surface, host: Host) {
  const registry = new ToolRegistry();
  for (const { name } of input.airship.definitions()) registry.register(input.airship.get(name)!);
  const runtime = input.airship.getContextRuntime();
  const context = input.airship.getTurnContextProvider();
  const environment = input.airship.getLiveEnvironmentProvider();
  const plan = input.airship.getTaskPlanProvider();
  if (runtime) registry.attachContextRuntime(runtime);
  if (context) registry.attachTurnContextProvider(context);
  if (environment) registry.attachLiveEnvironmentProvider(environment);
  if (plan) registry.attachTaskPlanProvider(plan);
  let layer: BrowserLayer | undefined;
  let collecting: Rival[] | undefined;
  async function restore(context: ToolContext) {
    return layer ??= restoreLayer(await host.journal.readEvents(context.sessionId, 0, context.signal));
  }
  registry.register({
    definition: fork,
    async execute(value, context) {
      return host.fork(value, context, (await restore(context)).snapshot(), collecting);
    },
  });
  registry.register({
    definition: evaluate,
    async execute(value, outer): Promise<ToolExecutionResult> {
      const args = objectArguments(value);
      const form = requiredString(args.form, "form");
      const active = await restore(outer);
      const priorHeld = active.heldSources();
      const priorRival = host.rival && active.keptSources().get(host.rival.name);
      let calls = 0;
      let saved: ReturnType<typeof history> | undefined;
      const sealed = async () => saved ??= history(await host.journal.readEvents(outer.sessionId, 0, outer.signal));
      let checkpoint: { number: number; layer: BrowserLayer } | undefined;
      const saveCell = async (values: JsonValue[]) => {
        const [path, content, prior] = values;
        let expectedRevision: JsonValue = null;
        if (prior !== null) {
          const current = await dispatch(host, registry, outer, "read_file", { path });
          const revision = record(current.metadata)?.revision;
          if (typeof revision !== "string" || prior !== current.content) {
            throw new Error("Cell source changed in the workspace. Review and load-source before writing.");
          }
          expectedRevision = revision;
        }
        return (await dispatch(host, registry, outer, "write_file", { path, content, expectedRevision })).content;
      };
      const result = await active.run(form, record(args.strings) ?? {}, async (name, values, check, during): Promise<JsonValue> => {
        if (host.rival) throw new Error("Rivals cannot invoke host operations.");
        if (++calls > MAX_HOST_CALLS) throw new Error("Lisp snippet exceeded 32 host calls.");
        if (name === "recall-log" || name === "recall-entry") {
          return recall(await host.journal.readEvents(outer.sessionId, 0, outer.signal), name, values);
        }
        if (name === "generations") return generations((await sealed()).versions, values);
        if (name === "generation-source") return generationSource((await sealed()).versions, values);
        if (name === "restore-plan" || name === "restore-generation") {
          const { plan, prepare, write } = restorePlan(await sealed(), active, values);
          if (name === "restore-plan") return plan;
          if (plan.refusal) throw new Error(plan.refusal);
          const candidate = prepare();
          if (write) await saveCell(write);
          checkpoint = { number: plan.generation, layer: candidate };
          return plan;
        }
        if (name === "fork") {
          const first = values.findIndex((v) => typeof v === "string" && v.startsWith(":"));
          const tasks = first < 0 ? values : values.slice(0, first);
          const options = keywords(values.slice(tasks.length));
          if (Object.keys(options).some((key) => !["seconds", "from", "check", "keep", "during"].includes(key))) {
            throw new Error("Expected :seconds, :from, :check, :keep or :during.");
          }
          if (Object.keys(options).length * 2 !== values.length - tasks.length) throw new Error("Duplicate fork option.");
          const { keep, from, seconds } = options;
          const back = Array.isArray(from) || (typeof from === "number" && from > 0);
          if (during && keep === undefined) throw new Error(":during needs a :keep race.");
          if (back && !check) throw new Error("A generation range must be judged by a :check.");
          if (keep === undefined && !back) {
            if (check) throw new Error(":check judges a generation range. Give :from G or :from '(old new).");
            return JSON.parse((await dispatch(host, registry, outer, "fork", { tasks, ...options })).content) as JsonValue;
          }
          if (!tasks.length && seconds !== undefined) throw new Error(":seconds applies to worker tasks only.");
          if (keep !== undefined && ((!tasks.length && !back) || typeof keep !== "string" || !check || active.cells.current)) {
            throw new Error(":keep needs tasks or a generation range, a kept defun outside a cell and :check.");
          }
          const key = typeof keep === "string" ? keep.toLowerCase() : undefined;
          const standing = key === undefined ? undefined : active.keepable(key);
          const bisect = back ? await checkGenerations(await sealed(), from, check!, outer.signal) : undefined;
          const rivals: Rival[] = [];
          const assignments = tasks.map((task, i) => {
            if (typeof task !== "string" || !task.trim()) throw new Error("Expected a nonempty fork task.");
            const prefix = task + (bisect ? "\n\n[Generation check] " + bisect.says : "");
            if (!standing) return prefix;
            const rival = "fork-" + (i + 1) + "/" + key;
            rivals.push({ name: rival });
            return prefix + "\n\n[Isolated check] Use eval only. Define one pure (defun " + rival
              + " " + printForm(standing.params) + " ...). Tested as " + key + ": " + printForm(check!);
          });
          const report: Record<string, JsonValue> = {};
          if (bisect) report.bisect = bisect;
          if (tasks.length) {
            const params = { tasks: assignments, ...(seconds !== undefined ? { seconds } : {}), ...(!back && from !== undefined ? { from } : {}) };
            collecting = standing ? rivals : undefined;
            try {
              report.forks = JSON.parse((await dispatch(host, registry, outer, "fork", params)).content) as JsonValue;
            } finally { collecting = undefined; }
          }
          if (key !== undefined) {
            if (bisect?.verdict === "found") {
              const source = (await sealed()).versions[bisect.good! - 1]!.definitions.get(key);
              const label = "generation " + bisect.good;
              if (source) rivals.push({ name: key, source, label, session: label + "'s layer" });
            }
            report.race = await race(active, key, rivals, check!, outer.signal, during);
          }
          return report;
        }
        if (name === "save-cell") return saveCell(values);
        const [tool, params] = action(name, values);
        return (await dispatch(host, registry, outer, tool, params)).content;
      }, outer.signal, undefined, host.claimNames);
      if (host.rival) {
        if (result.isError) host.rival.blocked = true;
        if (!priorRival || host.rival.source) host.rival.source = active.keptSources().get(host.rival.name);
      }
      if (checkpoint && !result.isError) {
        layer = checkpoint.layer;
        return {
          content: result.content,
          metadata: { ...layer.snapshot(), nodecodeRestoredGeneration: checkpoint.number, hostCalls: calls },
        };
      }
      return {
        content: result.content,
        ...(result.isError ? { isError: true } : {}),
        metadata: {
          nodecodeDefinitions: result.kept, hostCalls: calls, nodecodeCells: result.nodecodeCells,
          ...(JSON.stringify(priorHeld) !== JSON.stringify(active.heldSources()) ? { nodecodeHeld: active.heldSources() } : {}),
          nodecodeCellSources: result.nodecodeCellSources, nodecodeCurrentCell: result.nodecodeCurrentCell,
        },
      };
    },
  });
  return registry;
}
