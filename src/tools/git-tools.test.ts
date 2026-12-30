import { describe, expect, it, vi } from "vitest";
import { ApprovalBroker } from "../approvals/broker";
import { createApprovalModePolicy } from "../approvals/modes";
import type { JsonValue } from "../core/contracts";
import { BrowserGitClient } from "../git/client";
import { GIT_LIMITS, gitRemoteConnectOrigins } from "../git/validation";
import { WorkspaceGitAdapter } from "../git/workspace-adapter";
import { MemoryWorkspace } from "../workspace/memory";
import { registerGitTools } from "./git-tools";
import { ToolRegistry } from "./registry";

const context = {
  sessionId: "session",
  turnId: "turn",
  operationId: "operation",
  signal: new AbortController().signal,
} as const;

async function fixture(
  files: Record<string, string> = { "README.md": "seeded\n" },
): Promise<{ registry: ToolRegistry; client: BrowserGitClient; workspace: MemoryWorkspace }> {
  const workspace = new MemoryWorkspace();
  const client = new BrowserGitClient(await WorkspaceGitAdapter.open(workspace, [{
    id: "airship-workspace",
    name: "Airship Workspace",
    worktreePath: "/workspace",
    files,
  }], { now: () => "2026-07-24T10:00:00.000Z" }));
  const registry = new ToolRegistry();
  registerGitTools(registry, client);
  return { registry, client, workspace };
}

function clone(registry: ToolRegistry, origin: string): Promise<unknown> {
  return run(registry, "git_remote", {
    action: "clone",
    repositoryId: "cloned",
    name: "Cloned",
    remoteUrl: `${origin}/owner/repo.git`,
    destination: "/workspace/cloned",
  });
}

async function run(registry: ToolRegistry, name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = registry.get(name);
  if (!tool) throw new Error(`${name} was not registered.`);
  return JSON.parse((await tool.execute(args as never, context)).content);
}

describe("agent-facing Git tools", () => {
  it("approves restore, stage and commit across private checkpoints but rejects concurrent edits", async () => {
    const paths = ["README.md", "docs/architecture.md"];
    const { registry, workspace } = await fixture(Object.fromEntries(paths.map(path => [path, "base\n"])));
    const broker = new ApprovalBroker();
    const policy = createApprovalModePolicy({ mode: "ask-first", broker });
    const terminal = "/workspace/.airship/terminal/sessions.v1.json";
    let id = 0;
    async function approved(name: string, args: Record<string, JsonValue>, concurrentEdit = false) {
      const operation = { ...context, operationId: String(++id) };
      const review = registry.review(name, args, operation, policy);
      if (name === "git_change") {
        await vi.waitFor(() => expect(broker.snapshot().pending).toHaveLength(1), { interval: 5 });
        const pending = broker.snapshot().pending[0]!;
        expect(pending).toMatchObject({ toolName: name, effect: "write", displayArguments: { action: args.action } });
        await workspace.write(terminal, JSON.stringify({ id }));
        await workspace.write("/workspace/.airship/tasks.json", JSON.stringify({ id }));
        if (concurrentEdit) await workspace.write("/workspace/README.md", "keep me\n");
        expect(broker.decide(pending.id, "allow")).toBe(true);
      }
      await expect(review).resolves.toBe("allow");
      return JSON.parse((await registry.executeApproved(name, args, operation)).content);
    }
    const status = () => approved("git_inspect", { action: "status" });
    const change = async (action: string, concurrentEdit = false) => {
      const tree = await status();
      return approved("git_change", { action, repositoryId: tree.repositoryId, worktreeId: tree.id,
        expectedWorktreeVersion: tree.version, ...(action === "commit" ? { message: "Save both" } : { paths }) }, concurrentEdit);
    };
    for (const path of paths) await workspace.write("/workspace/" + path, "discard\n");
    expect(await change("restore")).toMatchObject({ worktree: { id: "main", changed: 0 } });
    expect(await status()).toMatchObject({ status: [] });
    for (const path of paths) {
      expect((await workspace.read("/workspace/" + path))?.content).toBe("base\n");
      await workspace.write("/workspace/" + path, "commit\n");
    }
    expect(await change("stage")).toMatchObject({ worktree: { changed: 2 } });
    expect(await change("commit")).toMatchObject({ commit: expect.any(String), worktree: { changed: 0 } });
    expect(await status()).toMatchObject({ status: [] });
    expect(await approved("git_inspect", { action: "show" })).toMatchObject({
      files: paths.map(path => ({ path, patch: expect.stringContaining("+commit") })),
    });
    for (const path of paths) await workspace.write("/workspace/" + path, "local\n");
    await expect(change("restore", true)).rejects.toMatchObject({ code: "version-conflict" });
    expect((await workspace.read("/workspace/README.md"))?.content).toBe("keep me\n");
    expect((await workspace.read("/workspace/docs/architecture.md"))?.content).toBe("local\n");
    expect((await workspace.read(terminal))?.content).toBe(JSON.stringify({ id }));
  });

  it("defaults to the sole tree, separates staged and unstaged hunks, and omits untracked contents", async () => {
    const { registry, workspace } = await fixture({ "README.md": "original\n", "old.txt": "obsolete\n" });
    const inspect = (action: string, args = {}) => run(registry, "git_inspect", { action, ...args });
    expect(await inspect("diff")).toMatchObject({ scope: "worktree", files: [], total: 0, truncated: false });
    await workspace.write("/workspace/README.md", "staged\n");
    await workspace.write("/workspace/new.txt", "added\n");
    const status = await inspect("status") as { version: string };
    expect(status).toMatchObject({ repositoryId: "airship-workspace", id: "main", version: expect.any(String) });
    const mutation = await run(registry, "git_change", { action: "stage", repositoryId: "airship-workspace",
      worktreeId: "main", expectedWorktreeVersion: status.version, paths: ["README.md", "new.txt"] });
    expect(mutation).toMatchObject({ worktree: { version: expect.any(String) }, repository: { version: expect.any(String) } });
    expect(JSON.stringify(mutation)).not.toContain("capabilities");
    await workspace.write("/workspace/README.md", "unstaged\n");
    await workspace.remove("/workspace/old.txt");
    await workspace.write("/workspace/notes.txt", "untracked text\n");
    const unstaged = await inspect("diff", { repositoryId: "airship-workspace" });
    expect(unstaged).toMatchObject({ scope: "worktree", total: 2, untracked: 1, files: [
      { path: "README.md", patch: expect.stringContaining("-staged\n+unstaged") },
      { path: "old.txt", patch: expect.stringContaining("-obsolete") },
    ] });
    expect(JSON.stringify(unstaged)).not.toContain("untracked text");
    expect(await inspect("diff", { scope: "staged", worktreeId: "main" })).toMatchObject({
      total: 2, scope: "staged", files: [
        { path: "README.md", patch: expect.stringContaining("-original\n+staged") },
        { path: "new.txt", patch: expect.stringContaining("+added") },
      ],
    });
    expect(await inspect("diff", { path: "notes.txt" })).toMatchObject({
      path: "notes.txt", patch: expect.stringContaining("+untracked text"), truncated: false,
    });
    await expect(inspect("diff", { path: "../bad" })).rejects.toThrow(/parent segments/u);
    await expect(run(registry, "git_change", { action: "stage", paths: ["README.md"], expectedWorktreeVersion: status.version }))
      .rejects.toThrow("repositoryId");
    await expect(run(registry, "git_change", { action: "stage", paths: ["README.md"], repositoryId: "airship-workspace",
      worktreeId: "main", expectedWorktreeVersion: status.version })).rejects.toThrow(/changed|stale/u);
  });

  it("keeps listing and status separate, and asks for IDs rather than guessing across worktrees", async () => {
    const { registry, workspace, client } = await fixture();
    const current = (await client.listRepositories())[0]!;
    const owner = { repositoryId: current.id, worktreeId: current.worktrees[0]!.id };
    const branch = await client.createBranch({ ...owner, name: "audit", expectedWorktreeVersion: current.worktrees[0]!.version });
    await client.createWorktree({ repositoryId: current.id, worktreeId: "audit", path: "/workspace/audit",
      branch: "audit", expectedRepositoryVersion: branch.repository.version });
    await workspace.write("/workspace/README.md", "local\n");
    const list = await run(registry, "git_inspect", { action: "repositories" }) as Array<{ worktrees: unknown[] }>;
    expect(list[0]!.worktrees).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(/capabilities|README\.md|Git egress policy/u);
    await expect(run(registry, "git_inspect", { action: "diff" })).rejects.toThrow(/worktreeId/u);
    expect(await run(registry, "git_inspect", { action: "status", worktreeId: "audit" })).toMatchObject({ branch: "audit", status: [] });
    expect(await run(registry, "git_inspect", { action: "tags" })).toEqual([]);
    expect(await run(registry, "git_inspect", { action: "show", ...owner })).toMatchObject({ commit: { oid: current.worktrees[0]!.head } });
  });

  it("only infers an unambiguous repository and skips discovery for exact targets", async () => {
    const client = new BrowserGitClient(await WorkspaceGitAdapter.open(new MemoryWorkspace(),
      ["first", "second"].map(id => ({ id, name: id, worktreePath: "/workspace/" + id, files: { "f.txt": id } }))));
    const registry = new ToolRegistry();
    registerGitTools(registry, client);
    const inspect = (args = {}) => run(registry, "git_inspect", { action: "status", ...args });
    await expect(inspect()).rejects.toThrow("repositoryId");
    await expect(inspect({ worktreeId: "main" })).rejects.toThrow("repositoryId");
    await expect(inspect({ worktreeId: "unknown" })).rejects.toThrow("No matching");
    await expect(inspect({ repositoryId: "" })).rejects.toThrow("repositoryId");
    const list = vi.spyOn(client, "listRepositories");
    expect(await inspect({ repositoryId: "second" })).toMatchObject({ path: "/workspace/second", id: "main" });
    const get = vi.spyOn(client, "getRepository");
    expect(await inspect({ repositoryId: "first", worktreeId: "main" })).toMatchObject({ path: "/workspace/first" });
    expect(list).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses mixed-version diffs and respects cancellation between reads", async () => {
    const { registry, workspace, client } = await fixture({ a: "base", b: "base" });
    await workspace.write("/workspace/a", "first");
    await workspace.write("/workspace/b", "second");
    const read = client.diff.bind(client);
    const diff = vi.spyOn(client, "diff").mockImplementationOnce(async (request, signal) => {
      const first = await read(request, signal);
      await workspace.write("/workspace/a", "newer");
      return first;
    });
    await expect(run(registry, "git_inspect", { action: "diff" })).rejects.toThrow("worktree changed");
    const controller = new AbortController();
    diff.mockImplementationOnce(async (request, signal) => {
      const first = await read(request, signal);
      controller.abort();
      return first;
    });
    await expect(registry.get("git_inspect")!.execute({ action: "diff" }, { ...context, signal: controller.signal }))
      .rejects.toThrow("aborted");
  });

  it("bounds aggregate patch work, reports omitted files, and leaves the exact single-path diff available", async () => {
    const seed = Object.fromEntries(Array.from({ length: 67 }, (_, index) => [index + ".txt", "seed\n"]));
    const { registry, workspace, client } = await fixture(seed);
    await Promise.all(Object.keys(seed).map(path => workspace.write("/workspace/" + path, "changed\n")));
    const diff = vi.spyOn(client, "diff");
    const many = await run(registry, "git_inspect", { action: "diff" }) as { files: unknown[] };
    expect(many).toMatchObject({ total: 67, truncated: true, omitted: 67 - many.files.length });
    expect(many.files.length).toBeGreaterThan(0);
    expect(diff.mock.calls.length).toBeLessThanOrEqual(64);
    diff.mockClear();
    const text = "🎈\\\"".repeat(30_000);
    await workspace.write("/workspace/0.txt", text);
    const huge = await run(registry, "git_inspect", { action: "diff" });
    expect(huge).toMatchObject({ truncated: true, files: [{ path: "0.txt", truncated: true }] });
    expect(new TextEncoder().encode(JSON.stringify(huge)).length).toBeLessThan(36 * 1024);
    expect(diff).toHaveBeenCalledTimes(1);
    expect(await run(registry, "git_inspect", { action: "diff", path: "0.txt" })).toMatchObject({ patch: expect.stringContaining(text) });
  });

  it("advertises a path bound the runtime actually accepts", async () => {
    // A schema comparison alone would pass against a runtime that refuses the
    // advertised count, so both edges of the advertised bound are exercised
    // through the tool the model actually calls.
    const files = Object.fromEntries(
      Array.from({ length: GIT_LIMITS.maxPathsPerOperation + 1 }, (_, index) => [`tracked/file-${String(index).padStart(4, "0")}.txt`, "seeded\n"]),
    );
    const { registry, client, workspace } = await fixture(files);
    const paths = Object.keys(files);
    const schema = registry.get("git_change")!.definition.inputSchema as {
      properties: { paths: { maxItems: number }; action: { enum: string[] } };
    };
    expect(schema.properties.paths.maxItems).toBe(GIT_LIMITS.maxPathsPerRequest);
    expect(schema.properties.paths.maxItems).toBeGreaterThan(GIT_LIMITS.maxPathsPerOperation);
    expect(schema.properties.action.enum).toEqual(expect.arrayContaining(["merge", "stash", "restore", "reset"]));

    for (const path of paths) {
      const absolute = `/workspace/${path}`;
      await workspace.write(absolute, "edited\n", { expectedRevision: (await workspace.read(absolute))!.revision });
    }
    const before = await client.status({ repositoryId: "airship-workspace", worktreeId: "main" }, context.signal);
    // Above the per-adapter-call bound and below the advertised request bound:
    // the runtime must chunk it rather than refuse it.
    const staged = await run(registry, "git_change", {
      action: "stage",
      repositoryId: "airship-workspace",
      worktreeId: "main",
      expectedWorktreeVersion: before.version,
      paths,
    }) as { changedPaths: string[] };
    expect(staged.changedPaths).toHaveLength(paths.length);

    // And the advertised ceiling is the ceiling the runtime enforces.
    const after = await client.status({ repositoryId: "airship-workspace", worktreeId: "main" }, context.signal);
    await expect(run(registry, "git_change", {
      action: "stage",
      repositoryId: "airship-workspace",
      worktreeId: "main",
      expectedWorktreeVersion: after.version,
      paths: Array.from({ length: GIT_LIMITS.maxPathsPerRequest + 1 }, (_, index) => `overflow/file-${index}.txt`),
    })).rejects.toThrow(`Select between 1 and ${GIT_LIMITS.maxPathsPerRequest} paths.`);
  }, 120_000);

  it("reads real history and tags through git_inspect", async () => {
    const { registry, client, workspace } = await fixture();
    await workspace.write("/workspace/README.md", "changed\n", {
      expectedRevision: (await workspace.read("/workspace/README.md"))!.revision,
    });
    const before = await client.status({ repositoryId: "airship-workspace", worktreeId: "main" }, context.signal);
    const staged = await client.stage({
      repositoryId: "airship-workspace",
      worktreeId: "main",
      paths: ["README.md"],
      expectedWorktreeVersion: before.version,
    }, context.signal);
    await client.commit({
      repositoryId: "airship-workspace",
      worktreeId: "main",
      message: "Agent commit",
      author: { name: "Airship Test", email: "airship@example.test" },
      expectedWorktreeVersion: staged.worktree!.version,
    }, context.signal);

    const log = await run(registry, "git_inspect", { action: "log", repositoryId: "airship-workspace", worktreeId: "main", depth: 1 }) as Array<{ message: string }>;
    expect(log).toHaveLength(1);
    expect(log[0]!.message.trim()).toBe("Agent commit");

    const show = await run(registry, "git_inspect", {
      action: "show",
      repositoryId: "airship-workspace",
      worktreeId: "main",
      revision: "main",
    }) as { files: Array<{ path: string; patch: string }> };
    expect(show.files[0]!.patch).toContain("+changed");

    expect(await run(registry, "git_inspect", { action: "tags", repositoryId: "airship-workspace" })).toEqual([]);
    expect(await run(registry, "git_inspect", { action: "stash", repositoryId: "airship-workspace", worktreeId: "main" })).toEqual([]);
  });

  it("discards a worktree edit through git_change and attaches a remote through git_remote", async () => {
    const { registry, client, workspace } = await fixture();
    await workspace.write("/workspace/README.md", "scratch\n", {
      expectedRevision: (await workspace.read("/workspace/README.md"))!.revision,
    });
    const dirty = await client.status({ repositoryId: "airship-workspace", worktreeId: "main" }, context.signal);
    await run(registry, "git_change", {
      action: "restore",
      repositoryId: "airship-workspace",
      worktreeId: "main",
      expectedWorktreeVersion: dirty.version,
      paths: ["README.md"],
    });
    expect((await workspace.read("/workspace/README.md"))?.content).toBe("seeded\n");

    const repository = (await client.listRepositories(context.signal))[0]!;
    const attached = await run(registry, "git_configure", {
      action: "add_remote",
      repositoryId: "airship-workspace",
      name: "origin",
      remoteUrl: "https://git.example.test/repository.git",
      expectedRepositoryVersion: repository.version,
    }) as { repository: { remotes: Array<{ name: string; url: string }> } };
    expect(attached.repository.remotes).toEqual([
      { name: "origin", url: "https://git.example.test/repository.git", transport: "direct-git-http" },
    ]);
    // Attaching a remote sends nothing, so it must not be declared as network.
    expect(registry.get("git_configure")!.definition.effect).toBe("write");
    expect(registry.get("git_remote")!.definition.effect).toBe("network");
  });

  it("tells the model which origins the page policy can reach at all, and refuses the rest", async () => {
    const { registry, client } = await fixture();
    const capabilities = await run(registry, "git_inspect", { action: "capabilities" }) as {
      remote: { permittedOrigins: string[]; requiresCors: boolean; transport: string };
      features: Record<string, { available: boolean }>;
    };
    // `not.toContain` on an empty list passes for free, so the report is pinned
    // to the same function the adapter refuses with, and the refusal itself is
    // exercised: the advertised list and the enforced list cannot drift.
    expect(capabilities.remote.permittedOrigins).toEqual([...gitRemoteConnectOrigins()]);
    expect(capabilities.remote).toMatchObject({ requiresCors: true, transport: "direct-git-http" });
    expect(JSON.stringify(capabilities)).not.toMatch(/"detail"|Git egress policy/u);
    expect(client.capabilities.remote.detail).toContain("Git egress policy");
    expect(registry.get("git_remote")!.definition.description).toContain("permittedOrigins");

    // This host has no document origin, so nothing is reachable. Claiming the
    // capability would be an unmeetable promise: it reports unavailable, and a
    // clone fails on that refusal rather than on a network error.
    expect(capabilities.remote.permittedOrigins).toEqual([]);
    expect(capabilities.features.clone).toMatchObject({ available: false });
    expect(client.capabilities.features.clone.reason).toContain("no origin at all");
    await expect(clone(registry, "https://github.com")).rejects.toThrow(/clone is unavailable/u);

    // Given a page origin, the same code reaches the Git policy gate: the page's own
    // origin is permitted, and github.com is refused by name before any request.
    vi.stubGlobal("location", { origin: "https://git.example.test" });
    try {
      const scoped = await fixture();
      const granted = await run(scoped.registry, "git_inspect", { action: "capabilities" }) as typeof capabilities;
      expect(granted.remote.permittedOrigins).toEqual(["https://git.example.test"]);
      expect(granted.features.clone).toMatchObject({ available: true });
      expect(JSON.stringify(granted).length).toBeLessThan(1_024);
      expect(JSON.stringify(granted)).not.toContain("Git egress policy");
      // The refusal clause names the refused hosts from the allowlist itself.
      expect(scoped.client.capabilities.features.clone.reason).toContain("github.com and gitlab.com included");
      expect(scoped.client.capabilities.remote.detail).toContain("github.com and gitlab.com are not among them");

      await expect(clone(scoped.registry, "https://github.com"))
        .rejects.toThrow(/Git remote policy blocks a direct Git clone to https:\/\/github\.com/u);
      // The permitted origin gets past the policy gate and fails on transport,
      // which is what proves the gate is origin-specific and not a blanket no.
      await expect(clone(scoped.registry, "https://git.example.test"))
        .rejects.not.toThrow(/Git remote policy blocks a direct Git clone/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
