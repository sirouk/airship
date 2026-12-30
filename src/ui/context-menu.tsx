import { render } from "preact";
import type { ContextAction } from "./context-actions";
import "./context-menu.css";

let dismiss: (() => void) | undefined;

export function showMenu(
  owner: HTMLElement,
  resolve: () => readonly ContextAction[] | undefined,
  x: number,
  y: number,
) {
  dismiss?.();
  const actions = resolve();
  if (!actions?.length) return;
  const root = document.createElement("div");
  const parent = owner.closest("dialog[open]") ?? document.body;
  parent.appendChild(root);
  const events = new AbortController();
  const watch = new MutationObserver(() => {
    if (!owner.isConnected || owner.closest("[inert]")) close();
  });
  function close(restore = false) {
    if (events.signal.aborted) return;
    dismiss = undefined;
    watch.disconnect();
    events.abort();
    render(null, root);
    root.remove();
    if (restore && owner.isConnected) {
      if (owner.tabIndex < 0 && !owner.hasAttribute("tabindex")) owner.tabIndex = -1;
      owner.focus({ preventScroll: true });
    }
  }
  function choose(index: number) {
    const action = resolve()?.[index];
    close(Boolean(action));
    if (action && !action.disabled && !actions?.[index]?.disabled && action.label === actions?.[index]?.label) action.run();
  }
  dismiss = () => close();
  render(
    <div class="context-actions" role="menu" aria-label="Actions">
      {actions.map((action, index) => (
        <button type="button" role="menuitem" tabIndex={-1}
          aria-disabled={action.disabled || undefined} class={action.danger ? "danger" : undefined}
          onClick={() => choose(index)}>{action.label}</button>
      ))}
    </div>, root,
  );
  const panel = root.firstElementChild as HTMLElement;
  const buttons = Array.from(panel.querySelectorAll("button"));
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? innerWidth;
  const height = viewport?.height ?? innerHeight;
  panel.style.maxWidth = `${width - 16}px`;
  panel.style.maxHeight = `${height - 16}px`;
  panel.style.left = `${Math.max(left + 8, Math.min(x, left + width - panel.offsetWidth - 8))}px`;
  panel.style.top = `${Math.max(top + 8, Math.min(y, top + height - panel.offsetHeight - 8))}px`;
  const opts = { signal: events.signal, capture: true };
  const outside = (e: Event) => { if (!panel.contains(e.target as Node)) close(); };
  document.addEventListener("pointerdown", outside, opts);
  document.addEventListener("focusin", outside, opts);
  // WebKit can deliver the scroll from keyboard focus *after* Shift+F10.
  // Keep the menu at its still-current anchor, but close on actual movement.
  const anchor = owner.getBoundingClientRect();
  document.addEventListener("scroll", (event) => {
    if (panel.contains(event.target as Node)) return;
    const now = owner.getBoundingClientRect();
    if (event.target === owner || now.left !== anchor.left || now.top !== anchor.top) close();
  }, opts);
  window.addEventListener("resize", dismiss, opts);
  window.addEventListener("hashchange", dismiss, opts);
  // Capturing blur would also dismiss when focus moves *into* the menu.
  window.addEventListener("blur", dismiss, { signal: events.signal });
  viewport?.addEventListener("resize", dismiss, opts);
  window.addEventListener("keydown", (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = i;
    switch (e.key) {
      case "Escape": close(true); break;
      case "Tab": close(true); return;
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      case "ArrowDown": next++; break;
      case "ArrowUp": next--; break;
      default: return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (root.isConnected) buttons[(next + buttons.length) % buttons.length]?.focus();
  }, opts);
  watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["inert"] });
  buttons[0]!.focus({ preventScroll: true });
}
