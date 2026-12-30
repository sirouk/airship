export const TERMINAL_DOCK_STORAGE_PREFIX = "airship.terminal.dock.v1";
export const TERMINAL_DOCK_DEFAULT_HEIGHT = 320;
/** A deliberate resize can go lower than the default two-pane admission threshold. */
export const TERMINAL_DOCK_MIN_HEIGHT = 220;
export const TERMINAL_DOCK_OPEN_HEIGHT = 280;
/** Reserve the document tabs, revision and Save row before splitting the workbench. */
export const TERMINAL_DOCK_EDITOR_FLOOR = 156;
export const TERMINAL_DOCK_RESIZE_STEP = 24;

export type TerminalDockState = Readonly<{
  open: boolean;
  height: number;
  selectedSessionId?: string;
}>;

export type TerminalOpenRequest = Readonly<{
  id: string;
  cwd: string;
  name?: string;
  /** The cockpit that issued the request; it may never be replayed in another Profile. */
  profileId: string;
  /** The workspace authority that resolved the CWD. */
  workspaceIdentity: string;
}>;

const DEFAULT_STATE: TerminalDockState = Object.freeze({
  open: false,
  height: TERMINAL_DOCK_DEFAULT_HEIGHT,
});

/**
 * One collision-free browser-session key for a workspace/profile cockpit.
 * Length-prefixing keeps adversarial identifiers such as `a.bc` and `a.b/c`
 * from ever aliasing one another without leaking those identifiers into CSS.
 */
export function terminalDockStorageKey(workspaceIdentity: string, profileId: string): string {
  return `${TERMINAL_DOCK_STORAGE_PREFIX}.${storageSegment(workspaceIdentity, "Workspace identity")}.${storageSegment(profileId, "Profile ID")}`;
}

/** Fail closed when an async CWD request outlives the Profile/workspace that issued it. */
export function terminalOpenRequestForAuthority(
  request: TerminalOpenRequest | undefined,
  workspaceIdentity: string,
  profileId: string,
): TerminalOpenRequest | undefined {
  return request?.workspaceIdentity === workspaceIdentity && request.profileId === profileId
    ? request
    : undefined;
}

export function readTerminalDockState(
  storage: Pick<Storage, "getItem"> | undefined,
  workspaceIdentity: string,
  profileId: string,
  availableHeight?: number,
): TerminalDockState {
  if (!storage) return clampTerminalDockState(DEFAULT_STATE, availableHeight);
  try {
    const value = JSON.parse(storage.getItem(terminalDockStorageKey(workspaceIdentity, profileId)) ?? "{}") as Record<string, unknown>;
    const selectedSessionId = boundedSessionId(value.selectedSessionId);
    return clampTerminalDockState(Object.freeze({
      open: value.open === true,
      height: typeof value.height === "number" ? value.height : TERMINAL_DOCK_DEFAULT_HEIGHT,
      ...(selectedSessionId ? { selectedSessionId } : {}),
    }), availableHeight);
  } catch {
    return clampTerminalDockState(DEFAULT_STATE, availableHeight);
  }
}

/** Merge one surface update so the dock and full route cannot erase each other's selection/layout. */
export function updateTerminalDockState(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined,
  workspaceIdentity: string,
  profileId: string,
  patch: Partial<TerminalDockState>,
  availableHeight?: number,
): TerminalDockState {
  const current = readTerminalDockState(storage, workspaceIdentity, profileId, availableHeight);
  const next = clampTerminalDockState(Object.freeze({ ...current, ...patch }), availableHeight);
  try {
    storage?.setItem(terminalDockStorageKey(workspaceIdentity, profileId), JSON.stringify(next));
  } catch { /* Browser-session UI state is optional; terminal authority is the workspace manager. */ }
  return next;
}

/**
 * A short split clips either the Save row or the terminal output. Phone
 * layouts also need a horizontal session strip and touch keys. In either
 * case show one pane inside the workbench, keeping the editor mounted.
 */
export function terminalDockFitsPanel(availableHeight?: number, availableWidth?: number): boolean {
  if (isMeasuredPanel(availableWidth) && availableWidth <= 760) return false;
  return !isMeasuredPanel(availableHeight)
    || Math.floor(availableHeight) - TERMINAL_DOCK_EDITOR_FLOOR >= TERMINAL_DOCK_OPEN_HEIGHT;
}

/** A split never consumes the editor's floor. Pane mode has no resize handle. */
export function terminalDockMaximum(availableHeight?: number): number {
  return isMeasuredPanel(availableHeight)
    ? Math.max(TERMINAL_DOCK_MIN_HEIGHT, Math.floor(availableHeight) - TERMINAL_DOCK_EDITOR_FLOOR)
    : 720;
}

/**
 * The shortest the dock may be made, which no panel lowers any more.
 *
 * It took an `availableHeight` and returned `min(220, maximum)` so that the
 * separator could not report an `aria-valuemin` above its own `aria-valuemax`
 * on a panel too small for both surfaces. That range is now impossible to
 * state: every panel that renders a separator at all is one where the maximum
 * is at least 220, so the invariant holds by construction rather than by a
 * second clamp that could drift out of step with the first.
 */
export function terminalDockMinimum(): number {
  return TERMINAL_DOCK_MIN_HEIGHT;
}

export function terminalDockHeight(height: number, availableHeight?: number): number {
  const finite = Number.isFinite(height) ? height : TERMINAL_DOCK_DEFAULT_HEIGHT;
  return Math.min(terminalDockMaximum(availableHeight), Math.max(TERMINAL_DOCK_MIN_HEIGHT, Math.round(finite)));
}

function clampTerminalDockState(state: TerminalDockState, availableHeight?: number): TerminalDockState {
  return Object.freeze({
    open: state.open,
    // There is no honest upper bound without a measured parent. The 720px
    // fallback answered that absence with a guess, and every selection-driven
    // update — which travels with no height argument — round-tripped a dock
    // taller than 720px back down to the guess. Use the stored height here;
    // the dock re-clamps against the real parent before it renders anything.
    height: availableHeight === undefined ? storedTerminalDockHeight(state.height) : terminalDockHeight(state.height, availableHeight),
    ...(boundedSessionId(state.selectedSessionId) ? { selectedSessionId: state.selectedSessionId } : {}),
  });
}

/** Round-trip storage without an upper bound; the measured clamp is `terminalDockHeight`. */
function storedTerminalDockHeight(height: number): number {
  return Number.isFinite(height) ? Math.max(TERMINAL_DOCK_MIN_HEIGHT, Math.round(height)) : TERMINAL_DOCK_DEFAULT_HEIGHT;
}

function isMeasuredPanel(availableHeight?: number): availableHeight is number {
  return typeof availableHeight === "number" && Number.isFinite(availableHeight);
}

function storageSegment(value: string, label: string): string {
  if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} is invalid for terminal dock state.`);
  return `${String([...value].length)}-${[...value].map((point) => point.codePointAt(0)!.toString(16)).join("-")}`;
}

function boundedSessionId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : undefined;
}
