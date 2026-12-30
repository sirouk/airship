export type ContextAction = Readonly<{
  label: string;
  run(): unknown;
  disabled?: boolean;
  danger?: boolean;
}>;

type Actions = () => readonly ContextAction[];
type Trigger = (x: number, y: number) => void;
type Target = { actions?: Actions; trigger?: Trigger; key: unknown };
const targets = new WeakMap<Element, Target>();

export function bindContextActions(node: HTMLElement | null, actions: Actions, key: unknown = actions): void {
  if (node) targets.set(node, { actions, key });
}

export function bindContextTrigger(node: HTMLElement | null, trigger: Trigger, key: unknown = trigger): void {
  if (node) targets.set(node, { trigger, key });
}

export function contextActions(actions: Actions, key?: unknown) {
  let previous: HTMLElement | null;
  return { ref(node: HTMLElement | null) {
    if (previous) targets.delete(previous);
    bindContextActions(node, actions, key);
    previous = node;
  } };
}

let epoch = 0;
let held: PointerEvent | undefined;
let timer: number;
let swallow = false;

function cancelHold() {
  clearTimeout(timer);
  held = undefined;
}

function target(hit: EventTarget | null) {
  if (!(hit instanceof Element) || hit.closest("a,input,textarea,select,[contenteditable],[role=textbox],[inert],[role=menu]")) return;
  let node: Element | null = hit;
  while (node && !targets.has(node)) {
    if (node.matches("button,summary,label")) return;
    node = node.parentElement;
  }
  if (node instanceof HTMLElement && node.isConnected) return node;
}

function open(event: MouseEvent | KeyboardEvent) {
  cancelHold();
  if (event.defaultPrevented || !window.getSelection()?.isCollapsed) return;
  if (swallow && event.type === "contextmenu") return event.preventDefault();
  const owner = target(event.target);
  if (!owner) return;
  const binding = targets.get(owner)!;
  if (binding.actions && !binding.actions().length) return;
  event.preventDefault();
  const rect = owner.getBoundingClientRect();
  const x = "clientX" in event ? event.clientX : rect.left;
  const y = "clientY" in event ? event.clientY : rect.bottom;
  if ("pointerType" in event && event.pointerType === "touch") swallow = true;
  if (binding.trigger) return binding.trigger(x, y);
  const current = ++epoch;
  const route = location.hash;
  const resolve = () => {
    const latest = targets.get(owner);
    return owner.isConnected && !owner.closest("[inert]") && location.hash === route && latest?.key === binding.key
      ? latest?.actions?.() : undefined;
  };
  void import("./context-menu").then(({ showMenu }) => {
    if (current === epoch) showMenu(owner, resolve, x, y);
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("contextmenu", open);
  document.addEventListener("keydown", (e) => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) open(e);
    else if (e.key === "Escape") epoch++;
  });
  document.addEventListener("pointerdown", (e) => {
    epoch++;
    swallow = false;
    cancelHold();
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    const owner = target(e.target);
    if (!owner) return;
    const key = targets.get(owner)!.key;
    held = e;
    timer = window.setTimeout(() => {
      if (target(e.target) === owner && targets.get(owner)?.key === key) open(e);
    }, 480);
  }, true);
  document.addEventListener("pointermove", (e) => {
    if (held && Math.hypot(held.clientX - e.clientX, held.clientY - e.clientY) > 9) cancelHold();
  }, true);
  for (const name of ["pointerup", "pointercancel", "scroll"]) document.addEventListener(name, cancelHold, true);
  function suppressRelease(e: MouseEvent) {
    // A clamped menu can cover the original contact at touchend. The synthetic
    // click then targets a menu item, not its owner. A real new tap resets this.
    if (swallow && e.detail) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    if (e.type === "click") swallow = false;
  }
  document.addEventListener("mousedown", suppressRelease, true);
  document.addEventListener("click", suppressRelease, true);
}
