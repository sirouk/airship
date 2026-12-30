import { objectArguments, requiredString } from "./schema";
import type { JsonValue, Tool } from "../core/contracts";
import type { BrowserGitClient, GitDiffScope, GitMutationResult, GitRepositorySnapshot, GitWorktreeSnapshot } from "../git";
import { GitCapabilityError } from "../git/errors";
// Imported from the module rather than the barrel: the barrel re-exports the
// simulated memory adapter, and this tool bundle must not pull it in.
import { GIT_LIMITS } from "../git/validation";
import type { ToolRegistry } from "./registry";

const STRING_256_SCHEMA = Object.freeze({ type: "string", maxLength: 256 } as const);
const STRING_512_SCHEMA = Object.freeze({ type: "string", maxLength: 512 } as const);
const STRING_1024_SCHEMA = Object.freeze({ type: "string", maxLength: 1_024 } as const);
const STRING_4096_SCHEMA = Object.freeze({ type: "string", maxLength: 4_096 } as const);
const STRING_16384_SCHEMA = Object.freeze({ type: "string", maxLength: 16_384 } as const);
const BOOLEAN_SCHEMA = Object.freeze({ type: "boolean" } as const);

function gitAuthor(args: Record<string, JsonValue>): { name: string; email: string } {
  return {
    name: optionalString(args.authorName) ?? "Airship User",
    email: optionalString(args.authorEmail) ?? "airship@local.invalid",
  };
}

function treeSummary({ id, path, branch, head, version, status }: GitWorktreeSnapshot) {
  return { id, path, branch, head, version, changed: status.length };
}

function repoSummary(repository: GitRepositorySnapshot) {
  const { id, name, defaultBranch, version, remotes, branches, worktrees } = repository;
  return { id, name, defaultBranch, version, remotes,
    branches: branches.map(branch => branch.name), worktrees: worktrees.map(treeSummary) };
}

function mutationResult({ repository, worktree, changedPaths, commit }: GitMutationResult) {
  const { id, version, remotes } = repository;
  return jsonResult({ repository: { id, version, remotes }, worktree: worktree && treeSummary(worktree), changedPaths, commit });
}

// A listing already contains fresh worktree snapshots. Resolve omitted read
// targets without guessing a default branch or scanning the same tree again.
async function inspectTarget(client: BrowserGitClient, args: Record<string, JsonValue>, signal: AbortSignal) {
  const repositoryId = args.repositoryId === undefined ? undefined : requiredString(args.repositoryId, "repositoryId");
  const worktreeId = args.worktreeId === undefined ? undefined : requiredString(args.worktreeId, "worktreeId");
  if (repositoryId && (worktreeId || args.action === "tags")) return { repositoryId, worktreeId: worktreeId ?? "" };
  const repos = repositoryId ? [await client.getRepository(repositoryId, signal)] : await client.listRepositories(signal);
  const matches = repos.filter(repo => repo && (!worktreeId || repo.worktrees.some(tree => tree.id === worktreeId)));
  if (matches.length !== 1) throw new Error(matches.length
    ? "Multiple repositories match. Specify repositoryId from git_inspect repositories."
    : "No matching repository or worktree. Check git_inspect repositories.");
  const repository = matches[0]!;
  const trees = repository.worktrees.filter(tree => !worktreeId || tree.id === worktreeId);
  if (trees.length !== 1 && args.action !== "tags") throw new Error("Specify worktreeId from git_inspect repositories.");
  return { repositoryId: repository.id, worktreeId: trees[0]?.id ?? "", snapshot: trees[0] };
}

async function aggregateDiff(client: BrowserGitClient, repositoryId: string, tree: GitWorktreeSnapshot, scope: GitDiffScope, signal: AbortSignal) {
  const feature = client.capabilities.features.diff;
  if (!feature.available) throw new GitCapabilityError("diff", feature.reason!);
  const target = { repositoryId, worktreeId: tree.id };
  const files = [];
  let total = 0, untracked = 0, remaining = 32 * 1024;
  const encoder = new TextEncoder();
  // Don't read every blob up front. A single change can exhaust the budget.
  for (const entry of tree.status) {
    const delta = scope === "staged" ? entry.index : entry.worktree;
    if (!delta) continue;
    if (scope === "worktree" && delta.kind === "added") { untracked++; continue; }
    total++;
    if (files.length >= GIT_LIMITS.maxCommitPatchPaths || remaining <= 0) continue;
    const { path, patch, binary, truncated } = await client.diff({ ...target, path: entry.path, scope }, signal);
    const file = { path, ...delta, patch: patch.slice(0, remaining), binary, truncated: truncated || patch.length > remaining };
    let size = encoder.encode(JSON.stringify(file)).length;
    if (file.truncated || size > remaining) {
      // Keep complete files whenever possible. Even a very large first
      // file must give the caller a usable preview, not malformed JSON.
      if (files.length) { remaining = 0; continue; }
      file.truncated = true;
      while (size > remaining && file.patch.length) {
        file.patch = file.patch.slice(0, file.patch.length >> 1).replace(/[\uD800-\uDBFF]$/u, "");
        size = encoder.encode(JSON.stringify(file)).length;
      }
      remaining = 0;
    }
    files.push(file);
    remaining -= size;
  }
  if (files.length && (await client.status(target, signal)).version !== tree.version) {
    throw new Error("The worktree changed while reading the diff. Retry git_inspect diff.");
  }
  const omitted = total - files.length;
  return jsonResult({ ...target, version: tree.version, scope, total, omitted, untracked,
    truncated: omitted > 0 || files.some(file => file.truncated), files });
}

export function registerGitTools(registry: ToolRegistry, client: BrowserGitClient): void {
  const inspect: Tool = {
    definition: {
      name: "git_inspect",
      description: "Inspect the browser-owned Git adapter: capabilities, repositories, status, an exact staged/worktree diff, commit history, one commit's patch, tags, or stash entries.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["capabilities", "repositories", "status", "diff", "log", "show", "tags", "stash"] },
          repositoryId: STRING_256_SCHEMA,
          worktreeId: STRING_256_SCHEMA,
          path: STRING_4096_SCHEMA,
          scope: { type: "string", enum: ["staged", "worktree"] },
          revision: STRING_1024_SCHEMA,
          depth: { type: "integer", minimum: 1, maximum: GIT_LIMITS.maxLogDepth },
          follow: BOOLEAN_SCHEMA,
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    async execute(argumentsValue, context) {
      const args = objectArguments(argumentsValue);
      const action = requiredString(args.action, "action");
      if (action === "capabilities") {
        const { adapterId, storage, remote, features } = client.capabilities;
        const { transport, requiresCors, credentialPersistence, permittedOrigins } = remote;
        return jsonResult({ adapterId, storage: { backend: storage.backend, durable: storage.durable },
          remote: { transport, requiresCors, credentialPersistence, permittedOrigins },
          features: Object.fromEntries(Object.entries(features).map(([name, state]) =>
            [name, state.available || ["clone", "fetch", "push"].includes(name) ? { available: state.available } : state])),
        });
      }
      if (action === "repositories") return jsonResult((await client.listRepositories(context.signal)).map(repoSummary));
      const { repositoryId, worktreeId, snapshot } = await inspectTarget(client, args, context.signal);
      if (action === "tags") return jsonResult(await client.listTags(repositoryId, context.signal));
      const status = async () => snapshot && client.capabilities.features.status.available ? snapshot
        : client.status({ repositoryId, worktreeId }, context.signal);
      if (action === "status") {
        const tree = await status();
        return jsonResult({ repositoryId, ...treeSummary(tree), status: tree.status.map(({ path, index, worktree }) =>
          ({ path, index: index ?? undefined, worktree: worktree ?? undefined })) });
      }
      if (action === "stash") return jsonResult(await client.listStash({ repositoryId, worktreeId }, context.signal));
      if (action === "diff") {
        const scope = args.scope === undefined ? "worktree" : args.scope;
        if (scope !== "staged" && scope !== "worktree") throw new Error("scope must be staged or worktree.");
        if (args.path === undefined || args.path === ".") return aggregateDiff(client, repositoryId, await status(), scope, context.signal);
        const path = requiredString(args.path, "path");
        return jsonResult(await client.diff({ repositoryId, worktreeId, path, scope }, context.signal));
      }
      if (action === "log") {
        return jsonResult(await client.log({
          repositoryId,
          worktreeId,
          ...optionalStringProperty("ref", args.revision),
          ...(typeof args.depth === "number" ? { depth: args.depth } : {}),
          ...(optionalString(args.path) ? { path: optionalString(args.path), follow: args.follow === true } : {}),
        }, context.signal));
      }
      if (action === "show") {
        return jsonResult(await client.show({
          repositoryId,
          worktreeId,
          revision: args.revision === undefined ? "HEAD" : requiredString(args.revision, "revision"),
        }, context.signal));
      }
      throw new Error(`Unsupported Git inspection action: ${action}.`);
    },
  };

  const change: Tool = {
    definition: {
      name: "git_change",
      description: "Change the browser-owned Git worktree: stage, unstage, commit, branch, merge, stash, discard worktree changes, or reset the current branch.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["stage", "unstage", "commit", "create_branch", "switch_branch", "merge", "stash", "restore", "reset"],
          },
          repositoryId: STRING_256_SCHEMA,
          worktreeId: STRING_256_SCHEMA,
          expectedWorktreeVersion: STRING_256_SCHEMA,
          paths: { type: "array", items: STRING_4096_SCHEMA, maxItems: GIT_LIMITS.maxPathsPerRequest, uniqueItems: true },
          message: STRING_16384_SCHEMA,
          authorName: STRING_256_SCHEMA,
          authorEmail: STRING_512_SCHEMA,
          branch: STRING_1024_SCHEMA,
          startPoint: STRING_1024_SCHEMA,
          checkout: BOOLEAN_SCHEMA,
          /** Stage a path the repository's own ignore rules exclude. */
          force: BOOLEAN_SCHEMA,
          revision: STRING_1024_SCHEMA,
          fastForwardOnly: BOOLEAN_SCHEMA,
          mode: { type: "string", enum: ["soft", "mixed", "hard"] },
          source: { type: "string", enum: ["stage", "head"] },
          stashOp: { type: "string", enum: ["push", "apply", "pop", "drop", "clear"] },
          stashIndex: { type: "integer", minimum: 0, maximum: GIT_LIMITS.maxStashEntries - 1 },
        },
        required: ["action", "repositoryId", "worktreeId", "expectedWorktreeVersion"],
        additionalProperties: false,
      },
    },
    async execute(argumentsValue, context) {
      const args = objectArguments(argumentsValue);
      const action = requiredString(args.action, "action");
      const repositoryId = requiredString(args.repositoryId, "repositoryId");
      const worktreeId = requiredString(args.worktreeId, "worktreeId");
      const expectedWorktreeVersion = requiredString(args.expectedWorktreeVersion, "expectedWorktreeVersion");
      const author = gitAuthor(args);
      if (action === "stage" || action === "unstage") {
        const paths = stringArray(args.paths, "paths");
        const request = { repositoryId, worktreeId, expectedWorktreeVersion, paths };
        return mutationResult(action === "stage"
          ? await client.stage({ ...request, ...(args.force === true ? { force: true } : {}) }, context.signal)
          : await client.unstage(request, context.signal));
      }
      if (action === "merge") {
        return mutationResult(await client.merge({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          theirs: requiredString(args.branch, "branch"),
          fastForwardOnly: args.fastForwardOnly === true,
          ...optionalStringProperty("message", args.message),
          author,
        }, context.signal));
      }
      if (action === "stash") {
        return mutationResult(await client.stash({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          op: (optionalString(args.stashOp) ?? "push") as "push",
          ...optionalStringProperty("message", args.message),
          ...(typeof args.stashIndex === "number" ? { index: args.stashIndex } : {}),
          author,
        }, context.signal));
      }
      if (action === "restore") {
        return mutationResult(await client.restore({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          paths: stringArray(args.paths, "paths"),
          source: args.source === "head" ? "head" : "stage",
        }, context.signal));
      }
      if (action === "reset") {
        return mutationResult(await client.reset({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          mode: (optionalString(args.mode) ?? "mixed") as "mixed",
          ref: requiredString(args.revision, "revision"),
        }, context.signal));
      }
      if (action === "commit") {
        return mutationResult(await client.commit({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          message: requiredString(args.message, "message"),
          author,
        }, context.signal));
      }
      if (action === "create_branch") {
        return mutationResult(await client.createBranch({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          name: requiredString(args.branch, "branch"),
          ...optionalStringProperty("startPoint", args.startPoint),
          ...(typeof args.checkout === "boolean" ? { checkout: args.checkout } : {}),
        }, context.signal));
      }
      if (action === "switch_branch") {
        return mutationResult(await client.switchBranch({
          repositoryId,
          worktreeId,
          expectedWorktreeVersion,
          name: requiredString(args.branch, "branch"),
        }, context.signal));
      }
      throw new Error(`Unsupported Git change action: ${action}.`);
    },
  };

  const remote: Tool = {
    definition: {
      name: "git_remote",
      description: "Clone or fetch a real Git remote directly from this browser. Airship never inserts a proxy, and this build's separate Git remote policy limits which origins Smart HTTP can reach — read git_inspect capabilities.remote.permittedOrigins first.",
      effect: "network",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["clone", "fetch"] },
          repositoryId: STRING_256_SCHEMA,
          name: STRING_512_SCHEMA,
          remoteUrl: STRING_4096_SCHEMA,
          remoteName: STRING_256_SCHEMA,
          defaultBranch: STRING_1024_SCHEMA,
          destination: STRING_4096_SCHEMA,
          remote: STRING_256_SCHEMA,
          expectedRepositoryVersion: STRING_256_SCHEMA,
          prune: BOOLEAN_SCHEMA,
        },
        required: ["action", "repositoryId"],
        additionalProperties: false,
      },
    },
    async execute(argumentsValue, context) {
      const args = objectArguments(argumentsValue);
      const action = requiredString(args.action, "action");
      const repositoryId = requiredString(args.repositoryId, "repositoryId");
      if (action === "clone") {
        return mutationResult(await client.clone({
          repositoryId,
          name: requiredString(args.name, "name"),
          remoteUrl: requiredString(args.remoteUrl, "remoteUrl"),
          remoteName: optionalString(args.remoteName) ?? "origin",
          ...optionalStringProperty("defaultBranch", args.defaultBranch),
          destination: requiredString(args.destination, "destination"),
        }, context.signal));
      }
      if (action === "fetch") {
        return mutationResult(await client.fetch({
          repositoryId,
          remote: optionalString(args.remote) ?? "origin",
          expectedRepositoryVersion: requiredString(args.expectedRepositoryVersion, "expectedRepositoryVersion"),
          prune: args.prune === true,
        }, context.signal));
      }
      throw new Error(`Unsupported Git remote action: ${action}.`);
    },
  };

  // Attaching a remote or writing a tag changes .git/config and refs only; no
  // bytes leave the device, so it must not be declared as a network effect.
  const configure: Tool = {
    definition: {
      name: "git_configure",
      description: "Attach, repoint, or detach a repository's remotes, and create or delete tags. This writes .git/config and refs locally; it contacts no remote.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add_remote", "set_remote_url", "remove_remote", "create_tag", "delete_tag"] },
          repositoryId: STRING_256_SCHEMA,
          expectedRepositoryVersion: STRING_256_SCHEMA,
          name: STRING_512_SCHEMA,
          remoteUrl: STRING_4096_SCHEMA,
          revision: STRING_1024_SCHEMA,
          /** Present for an annotated tag object; absent creates a lightweight ref. */
          message: STRING_16384_SCHEMA,
          authorName: STRING_256_SCHEMA,
          authorEmail: STRING_512_SCHEMA,
        },
        required: ["action", "repositoryId", "expectedRepositoryVersion", "name"],
        additionalProperties: false,
      },
    },
    async execute(argumentsValue, context) {
      const args = objectArguments(argumentsValue);
      const action = requiredString(args.action, "action");
      const repositoryId = requiredString(args.repositoryId, "repositoryId");
      const name = requiredString(args.name, "name");
      const expectedRepositoryVersion = requiredString(args.expectedRepositoryVersion, "expectedRepositoryVersion");
      if (action === "add_remote" || action === "set_remote_url") {
        const request = { repositoryId, name, url: requiredString(args.remoteUrl, "remoteUrl"), expectedRepositoryVersion };
        return mutationResult(action === "add_remote"
          ? await client.addRemote(request, context.signal)
          : await client.setRemoteUrl(request, context.signal));
      }
      if (action === "remove_remote") {
        return mutationResult(await client.removeRemote({ repositoryId, name, expectedRepositoryVersion }, context.signal));
      }
      if (action === "delete_tag") {
        return mutationResult(await client.deleteTag({ repositoryId, name, expectedRepositoryVersion }, context.signal));
      }
      if (action === "create_tag") {
        const message = optionalString(args.message);
        return mutationResult(await client.createTag({
          repositoryId,
          name,
          ...optionalStringProperty("ref", args.revision),
          ...(message === undefined ? {} : {
            message,
            author: gitAuthor(args),
          }),
          expectedRepositoryVersion,
        }, context.signal));
      }
      throw new Error(`Unsupported Git configuration action: ${action}.`);
    },
  };

  registry.register(inspect);
  registry.register(change);
  registry.register(remote);
  registry.register(configure);
}

function jsonResult(value: unknown) {
  return { content: JSON.stringify(value) };
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalStringProperty(name: string, value: JsonValue | undefined): Record<string, string> {
  const text = optionalString(value);
  return text ? { [name]: text } : {};
}

function stringArray(value: JsonValue | undefined, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${name} must be a non-empty string array.`);
  }
  return value.map((item) => (item as string).trim());
}
