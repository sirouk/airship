# Terminal engine architecture

Airship exposes two browser-owned shell surfaces. Neither is host Bash, SSH, or
access to the device filesystem.

## Universal agent shell

`airship-sh` is Airship's bounded POSIX-sh-compatible interpreter over the
selected `WorkspacePort`. It supplies pipelines, redirection, expansion,
control flow, workspace utilities, streaming output, exit codes, and explicit
budgets without downloading an external runtime. It does not claim GNU Bash
extensions or host process access.

In Terminal, **Use sh** opens this same engine while Node is starting. A failed
Node boot opens it automatically. Each command runs on a fresh snapshot and
only a successful exit can write files back, with revision checks. The command
panel keeps its directory, output and line history while mounted; variables,
empty directories and scratch files do not persist between commands. Use
standalone `git` commands for the same Browser Git review flow as the editor.
**Restart Node** retries the WebContainer. If the command panel is in use,
**Switch to Node** appears once the PTY is ready, without stealing input.

## Interactive Workspace Terminal

The optional Workspace Terminal uses one page-local StackBlitz WebContainer.
Each tab owns an interactive `jsh` PTY. The host projects the selected workspace
into the container and applies bounded, revision-checked writeback. Browser Git
remains a separate attributed sideband because the WebContainer projection does
not make `.git` its authority.

In Workspace or Editor, choose **Terminal** or press **Ctrl + backtick** to
focus the terminal. Use **Open terminal here** on a file or folder to start
in that directory. The editor stays mounted: wide layouts split below the
file, while phones and short windows give the terminal the work area. Use
**Back**, **Collapse** or the same shortcut in the terminal to return. This
does not stop the process or save the draft. The separate **Full view**
action navigates to the Terminal route. When you return on a small screen,
Workspace shows your files first; reopening Terminal selects the same tab.

WebContainer activation requires a supported browser, a secure cross-origin-
isolated page, runtime delivery from the declared provider, and applicable
provider terms. If activation fails, **Node status** shows the blocker.
A timeout ends that caller's wait, not the SDK's single boot operation. A
retry can join it or reuse a late success without reloading the workspace.

## Invariants

- Terminal processes never receive provider or Vault credentials.
- Workspace and control-plane paths remain separate.
- Output is bounded before it enters durable run records.
- Stop targets the selected process or tab, not unrelated conversations.
- Runtime identity and producing boundary are stated in tool results.
- Unsupported shell engines are absent rather than listed as placeholders.
