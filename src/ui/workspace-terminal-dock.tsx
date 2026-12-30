import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { BrowserGitClient } from "../git/client";
import type { TerminalGitReview } from "../git/terminal-commands";
import type { WorkspacePort } from "../workspace/contracts";
import { Icon } from "./icons";
import {
  TERMINAL_DOCK_RESIZE_STEP,
  readTerminalDockState,
  terminalDockFitsPanel,
  terminalDockHeight,
  terminalDockMaximum,
  terminalDockMinimum,
  terminalDockStorageKey,
  terminalOpenRequestForAuthority,
  updateTerminalDockState,
  type TerminalDockState,
  type TerminalOpenRequest,
} from "./terminal-dock-state";
import type { TerminalDurability } from "./terminal-view";
import "./workspace-terminal-dock.css";

type TerminalComponent = typeof import("./terminal-view").TerminalView;

export type WorkspaceTerminalDockProps = Readonly<{
  workspace: WorkspacePort;
  workspaceIdentity: string;
  profileId: string;
  profileName?: string;
  threadId?: string;
  git: BrowserGitClient;
  reviewGit: TerminalGitReview;
  durability: TerminalDurability;
  openRequest?: TerminalOpenRequest;
  onOpenRequestHandled?(requestId: string): void;
  onWorkspaceChanged?(): void | Promise<void>;
  onOpenFullView(): void;
  workspaceRoot?: string;
}>;

/** Keyed wrapper prevents one profile's transient dock layout flashing in another cockpit. */
export function WorkspaceTerminalDock(props: WorkspaceTerminalDockProps) {
  const scope = terminalDockStorageKey(props.workspaceIdentity, props.profileId);
  return <ProfileScopedWorkspaceTerminalDock key={scope} {...props} />;
}

function ProfileScopedWorkspaceTerminalDock(props: WorkspaceTerminalDockProps) {
  const root = useRef<HTMLElement>(null);
  const scopedOpenRequest = terminalOpenRequestForAuthority(props.openRequest, props.workspaceIdentity, props.profileId);
  const [TerminalSurface, setTerminalSurface] = useState<TerminalComponent>();
  const [loadError, setLoadError] = useState<string>();
  const [panel, setPanel] = useState<{ width: number; height: number }>();
  const [state, setState] = useState<TerminalDockState>(() => readTerminalDockState(
    browserSessionStorage(), props.workspaceIdentity, props.profileId,
  ));
  const returnTarget = useRef<HTMLElement>();
  const open = state.open && panel !== undefined;
  const focused = open && !terminalDockFitsPanel(panel.height, panel.width);
  const maximum = terminalDockMaximum(panel?.height);
  const minimum = terminalDockMinimum();
  // Clamp the rendered split, not the stored preference. A phone rotation,
  // keyboard or small browser window must not permanently resize a desktop.
  const height = terminalDockHeight(state.height, panel?.height);
  const commit = (patch: Partial<TerminalDockState>) => {
    setState(updateTerminalDockState(browserSessionStorage(), props.workspaceIdentity, props.profileId, patch));
  };
  const collapse = () => {
    commit({ open: false });
    const target = returnTarget.current;
    returnTarget.current = undefined;
    requestAnimationFrame(() => {
      if (!root.current || (document.activeElement !== document.body && !root.current.contains(document.activeElement))) return;
      if (target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true });
      else root.current.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    const dock = root.current;
    const host = dock?.parentElement;
    if (!dock || !host) return;
    const toggle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        || (event.key !== "`" && event.code !== "Backquote")) return;
      if (!(event.target instanceof HTMLElement) || event.target.closest('[role=dialog], [role=alertdialog], [role=menu]')) return;
      // Capture before xterm: this is a workbench command, never PTY input.
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (open && dock.contains(event.target)) { collapse(); return; }
      returnTarget.current = event.target;
      if (!open) commit({ open: true });
      // The lazy terminal takes focus on mount only if it still belongs here.
      (dock.querySelector<HTMLTextAreaElement>(".terminal-emulator textarea") ?? dock).focus({ preventScroll: true });
    };
    host.addEventListener("keydown", toggle, true);
    return () => host.removeEventListener("keydown", toggle, true);
  }, [open]);

  useEffect(() => {
    if (scopedOpenRequest) commit({ open: true });
    else if (props.openRequest) props.onOpenRequestHandled?.(props.openRequest.id);
  }, [props.openRequest?.id, scopedOpenRequest, props.onOpenRequestHandled]);

  useEffect(() => {
    // Both layouts defer xterm until someone opens the terminal.
    if (!open || TerminalSurface || loadError) return;
    let current = true;
    setLoadError(undefined);
    void import("./terminal-view").then((module) => {
      if (current) setTerminalSurface(() => module.TerminalView);
    }).catch(() => {
      if (current) setLoadError("The browser terminal could not be loaded. Existing manager-owned sessions were not closed.");
    });
    return () => { current = false; };
  }, [open, TerminalSurface, loadError]);

  useLayoutEffect(() => {
    const parent = root.current?.parentElement;
    if (!parent) return;
    const measure = () => setPanel({ width: parent.clientWidth, height: parent.clientHeight });
    // Restore a split on arrival, never a pane covering the requested file.
    // Later resizes preserve the actual open session in either presentation.
    if (!terminalDockFitsPanel(parent.clientHeight, parent.clientWidth)) {
      setState((current) => current.open ? { ...current, open: false } : current);
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const resize = (value: number) => commit({ height: terminalDockHeight(value, panel?.height) });
  const handleResizeKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp") { event.preventDefault(); resize(height + TERMINAL_DOCK_RESIZE_STEP); }
    else if (event.key === "ArrowDown") { event.preventDefault(); resize(height - TERMINAL_DOCK_RESIZE_STEP); }
    else if (event.key === "Home") { event.preventDefault(); resize(minimum); }
    else if (event.key === "End") { event.preventDefault(); resize(maximum); }
  };

  return <section
    ref={root}
    class="workspace-terminal-dock"
    data-open={open ? "true" : "false"}
    data-focused={focused ? "true" : "false"}
    tabIndex={-1}
    style={{ "--terminal-dock-height": `${String(height)}px` }}
    aria-label="Workspace terminal dock"
  >
    {open && !focused ? <div
      class="workspace-terminal-dock__resize"
      role="separator"
      aria-label="Terminal dock height"
      aria-orientation="horizontal"
      aria-valuenow={height}
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      tabIndex={0}
      title="Drag, or use Up and Down arrows, to resize the terminal dock"
      onKeyDown={handleResizeKey}
      onDblClick={() => resize(320)}
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const parent = root.current?.parentElement?.getBoundingClientRect();
        if (parent) resize(parent.bottom - event.clientY);
      }}
      onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
    /> : null}

    {open ? TerminalSurface ? <TerminalSurface
      workspace={props.workspace}
      workspaceIdentity={props.workspaceIdentity}
      profileId={props.profileId}
      {...(props.profileName ? { profileName: props.profileName } : {})}
      {...(props.threadId ? { threadId: props.threadId } : {})}
      git={props.git}
      reviewGit={props.reviewGit}
      durability={props.durability}
      {...(scopedOpenRequest ? { openRequest: scopedOpenRequest } : {})}
      {...(props.onOpenRequestHandled ? { onOpenRequestHandled: props.onOpenRequestHandled } : {})}
      {...(props.onWorkspaceChanged ? { onWorkspaceChanged: props.onWorkspaceChanged } : {})}
      workspaceRoot={props.workspaceRoot ?? "/workspace"}
      variant="dock"
      dockFocused={focused}
      onCollapse={collapse}
      onOpenFullView={props.onOpenFullView}
    /> : <div class="workspace-terminal-dock__loading" role={loadError ? "alert" : "status"}>
      <Icon name="terminal" size={17} />
      <span>{loadError ?? "Loading the profile terminal…"}</span>
      {loadError ? <button type="button" onClick={() => { setLoadError(undefined); setTerminalSurface(undefined); }}>Retry</button> : null}
      <button type="button" onClick={props.onOpenFullView}>Open full Terminal view</button>
      <button type="button" onClick={collapse}>{focused ? "Back to workspace" : "Collapse terminal dock"}</button>
    </div> : <div class="workspace-terminal-dock__collapsed">
      <button type="button" aria-expanded="false" aria-keyshortcuts="Control+`" title="Toggle terminal (Ctrl + `)" onClick={() => commit({ open: true })}>
        <Icon name="terminal" size={16} />
        <strong>Terminal</strong>
        <span>WebContainer jsh</span>
        <small>Open terminal <kbd>Ctrl `</kbd></small>
      </button>
      <button type="button" onClick={props.onOpenFullView} aria-label="Open full Terminal view">↗ <span>Full view</span></button>
    </div>}
  </section>;
}

function browserSessionStorage(): Storage | undefined {
  try { return typeof sessionStorage === "undefined" ? undefined : sessionStorage; }
  catch { return undefined; }
}
