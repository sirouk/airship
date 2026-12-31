import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { runTerminalGitCommand } from "../git/terminal-commands";
import type { TerminalViewProps } from "./terminal-view";

type Props = Pick<TerminalViewProps, "workspace" | "git" | "reviewGit" | "onWorkspaceChanged"> & {
  initialCwd: string;
  ephemeral: boolean;
  detail: string;
  onUse(): void;
  onReturn: (() => void) | undefined;
};

/** A command surface over the actual workspace, independent of the Node PTY. */
export function WorkspaceShell(props: Props) {
  const [cwd, setCwd] = useState(props.initialCwd);
  const [line, setLine] = useState("");
  const [log, setLog] = useState("");
  const [busy, setBusy] = useState(false);
  const job = useRef<AbortController>();
  const input = useRef<HTMLInputElement>(null);
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const history = useRef<string[]>([]);
  const cursor = useRef(0);
  const append = (text: string) => setLog(previous => (previous + text).slice(-262144));
  // Reveal the command line on short screens without opening the keyboard.
  useLayoutEffect(() => {
    input.current?.form?.scrollIntoView({ block: "nearest" });
  }, []);
  useLayoutEffect(() => () => job.current?.abort(), []);
  useLayoutEffect(() => {
    if (output.current && follow.current) output.current.scrollTop = output.current.scrollHeight;
  }, [log]);

  async function submit() {
    if (!line.trim() || job.current) return;
    props.onUse();
    const command = line;
    setLine("");
    follow.current = true;
    history.current = [...history.current.slice(-99), command];
    cursor.current = history.current.length;
    if (command.trim() === "clear") return setLog("");
    const controller = new AbortController();
    job.current = controller;
    const { signal } = controller;
    setBusy(true);
    append(cwd + " $ " + command + "\n");
    try {
      let changed = false;
      if (/^git(?:\s|$)/u.test(command.trim())) {
        const result = await runTerminalGitCommand({
          client: props.git, review: props.reviewGit, command: command.trim(), signal, cwd,
        });
        append(result.output + "\n");
        changed = result.changed;
      } else {
        const { executeAirshipShellRequest } = await import("../execution/shell/pack");
        signal.throwIfAborted();
        const result = await executeAirshipShellRequest({
          runtime: "airship-sh", code: command, workspace: props.workspace, workspaceRoot: "/workspace",
          writeBack: true, signal, timeoutMs: 30_000, onOutput: chunk => append(chunk.text),
        }, cwd);
        if (result.exitCode) append("Exit " + result.exitCode + " · changes not saved\n");
        else if (!result.workspace?.refusalReason) setCwd(result.cwd);
        if (result.workspace?.refusalReason) append(result.workspace.refusalReason + "\n");
        changed = Boolean(result.workspace?.adopted);
      }
      if (changed) await props.onWorkspaceChanged?.();
    } catch (error) {
      append((signal.aborted ? "Interrupted" : error instanceof Error ? error.message : "Command failed") + "\n");
    } finally {
      job.current = undefined;
      setBusy(false);
    }
  }

  return <section class="workspace-sh" aria-label="Workspace shell">
    <div>
      <span>{props.ephemeral ? "Workspace edits clear on reload." : "Successful edits go to the workspace."} No npm in sh.</span>
      {props.onReturn ? <button type="button" disabled={busy || !!line} onClick={props.onReturn}>Switch to Node</button>
        : <details><summary>Node status</summary>{props.detail}</details>}
    </div>
    <pre ref={output} role="log" onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    }}>{log}</pre>
    <form onSubmit={event => { event.preventDefault(); void submit(); input.current?.focus(); }}>
      <label htmlFor="workspace-sh-input" title={cwd}>{cwd} $</label>
      <input ref={input} id="workspace-sh-input" aria-label="Workspace command" value={line} spellcheck={false}
        onFocus={event => event.currentTarget.scrollIntoView({ block: "nearest" })}
        autoComplete="off" autoCapitalize="off" autocorrect="off" enterKeyHint="go" placeholder="ls"
        onInput={event => { props.onUse(); setLine(event.currentTarget.value); }}
        onKeyDown={event => {
          if (event.isComposing) return;
          if (event.ctrlKey && event.key === "c" && !window.getSelection()?.toString()) job.current?.abort();
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          cursor.current = Math.max(0, Math.min(history.current.length, cursor.current + (event.key === "ArrowUp" ? -1 : 1)));
          setLine(history.current[cursor.current] ?? "");
        }} />
      {busy ? <button type="button" onClick={() => job.current?.abort()}>Stop</button>
        : <button type="submit" disabled={!line.trim()}>Run</button>}
    </form>
  </section>;
}
