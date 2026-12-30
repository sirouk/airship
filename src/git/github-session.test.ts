import { afterEach, describe, expect, it, vi } from "vitest";
import { importGithubRepository } from "../tools/repository-import";
import { MemoryWorkspace } from "../workspace/memory";
import { connectGitHub } from "./github-session";

const client = "Iv1.airshiptest";
const device = {
  user_code: "TEST-ONLY", device_code: "a".repeat(40), verification_uri: "https://github.com/login/device",
  expires_in: 900, interval: 5,
};
const granted = { access_token: "ghu_fixtureonly", token_type: "bearer", scope: "" };
const repository = { id: 88, full_name: "sample/private", private: true, default_branch: "main" };
const bridge = (...replies: object[]) => ({ fetch: vi.fn(async () => Response.json(replies.shift())) });

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("GitHub App read-only sessions", () => {
  it("backs off, enumerates allowed repositories and imports pinned private blobs only via the API", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const onCode = vi.fn();
    const companion = bridge(device, { error: "authorization_pending" }, { error: "slow_down" }, granted);
    const api = vi.fn(async (input: string, init: RequestInit) => {
      expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", cache: "no-store" });
      const url = new URL(input);
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + granted.access_token);
      switch (url.pathname) {
        case "/user": return Response.json({ login: "fixture" });
        case "/user/installations": return Response.json({ total_count: 1, installations: [{ id: 9, permissions: { contents: "read", metadata: "read" } }] });
        case "/user/installations/9/repositories": return Response.json({ total_count: 1, repositories: [repository] });
        case "/repos/sample/private": return Response.json(repository);
        case "/repos/sample/private/commits/main": return Response.json({ sha: "1".repeat(40) });
        case "/repos/sample/private/git/trees/" + "1".repeat(40):
          return Response.json({ truncated: false, tree: [{ path: "README", type: "blob", sha: "b".repeat(40), size: 3 }] });
        case "/repos/sample/private/git/blobs/" + "b".repeat(40):
          expect(new Headers(init.headers).get("accept")).toBe("application/vnd.github.raw+json");
          return new Response("Hi!");
        default: throw new Error("Unexpected GitHub request");
      }
    });
    vi.stubGlobal("fetch", api);
    const signingIn = connectGitHub(client, onCode, ctrl.signal, companion);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(companion.fetch).toHaveBeenCalledTimes(3);
    expect(onCode).toHaveBeenCalledWith(device.user_code);
    expect(api).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const session = await signingIn;
    expect(onCode).toHaveBeenLastCalledWith();
    expect(session.login).toBe("fixture");
    expect(JSON.stringify(session)).not.toContain("ghu_");
    expect(api).toHaveBeenCalledTimes(3);
    const selected = session.repositories[0]!;
    await expect(selected.fetch("https://api.github.com/repos/other/repo", { method: "GET" })).rejects.toThrow();
    await expect(selected.fetch("https://raw.githubusercontent.com/sample/private", { method: "GET" })).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(3);
    const workspace = new MemoryWorkspace();
    const request = { repository: selected.fullName, fetch: selected.fetch, workspace, signal: ctrl.signal };
    await expect(importGithubRepository({ ...request, githubRepositoryId: 99 })).rejects.toThrow("repository changed");
    expect(await workspace.list("sources/private")).toEqual([]);
    const receipt = await importGithubRepository({ ...request, githubRepositoryId: selected.id });
    expect(receipt.filesWritten).toBe(1);
    expect((await workspace.read("sources/private/README"))?.content).toBe("Hi!");
    expect((await workspace.read("sources/private/.airship-import.json"))?.content).not.toContain("ghu_");
    session.close();
    await expect(selected.fetch("https://api.github.com/repos/sample/private", { method: "GET" })).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(8);
  });

  it("cancels before polling and accepts no credentials after cancellation", async () => {
    const ctrl = new AbortController();
    const companion = bridge(device, granted);
    await expect(connectGitHub(client, () => ctrl.abort(), ctrl.signal, companion)).rejects.toThrow();
    expect(companion.fetch).toHaveBeenCalledTimes(1);
  });

  it("stops on denial without contacting the repository API", async () => {
    vi.useFakeTimers();
    const api = vi.fn();
    vi.stubGlobal("fetch", api);
    const companion = bridge(device, { error: "access_denied" });
    const rejected = expect(connectGitHub(client, vi.fn(), new AbortController().signal, companion)).rejects.toThrow("declined");
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(api).not.toHaveBeenCalled();
  });
});
