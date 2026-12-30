import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { RefObject } from "preact";

export type EditorSearchMode = "find" | "line";

/** Match the live textarea exactly. Regex escaping keeps the UI literal and
 * preserves original UTF-16 offsets even for characters that change case length. */
export function bufferMatches(text: string, query: string) {
  if (!query) return [];
  const literal = query.replace(/[.*+?^$}{()|[\]\\]/gu, "\\$&");
  return Array.from(text.matchAll(new RegExp(literal, "giu")), (match) => match.index!);
}

export function bufferLineOffset(text: string, input: string) {
  if (!/^[1-9]\d*$/u.test(input)) return;
  const line = Number(input);
  if (line > text.length + 1) return;
  let offset = 0;
  for (let current = 1; current < line; current++) {
    const newline = text.indexOf("\n", offset);
    if (newline < 0) return;
    offset = newline + 1;
  }
  return offset;
}

/** Match the painted text nodes across syntax spans, including wrapped rows. */
function paintedRange(layer: HTMLElement, start: number, end: number) {
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let cursor = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = cursor + node.textContent!.length;
    if (cursor <= start && start <= next) range.setStart(node, start - cursor);
    if (end <= next) {
      range.setEnd(node, end - cursor);
      return range;
    }
    cursor = next;
  }
}

export function revealEditorRange(editor: HTMLTextAreaElement, layer: HTMLElement, start: number, end: number) {
  editor.setSelectionRange(start, end);
  const range = paintedRange(layer, start, end);
  const target = range?.getBoundingClientRect();
  const box = editor.getBoundingClientRect();
  if (target?.height) {
    if (target.top < box.top || target.bottom > box.bottom) editor.scrollTop += target.top - box.top - box.height / 3;
    if (target.left < box.left || target.right > box.right) editor.scrollLeft += target.left - box.left - box.width / 4;
  } else if (start === editor.value.length) editor.scrollTop = editor.scrollHeight;
  return range;
}

export function EditorFind(props: Readonly<{
  editor: RefObject<HTMLTextAreaElement>;
  layer: RefObject<HTMLPreElement>;
  draft: string;
  mode: EditorSearchMode;
  close(): void;
  switchMode(mode: EditorSearchMode): void;
}>) {
  const input = useRef<HTMLInputElement>(null);
  const line = props.mode === "line";
  const [query, setQuery] = useState(() => {
    const editor = props.editor.current;
    if (!editor || line) return "";
    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    return selected.length <= 512 && !selected.includes("\n") ? selected : "";
  });
  const [position, setPosition] = useState(0);
  const text = useMemo(() => props.draft.replace(/\r\n?/gu, "\n"), [props.draft]);
  const matches = useMemo(() => line ? [] : bufferMatches(text, query), [text, line, query]);
  const current = position < matches.length ? position : 0;
  const start = line ? bufferLineOffset(text, query) : matches[current];
  const end = start === undefined ? undefined : start + (line ? 0 : query.length);
  const step = (distance: number) => {
    if (matches.length) setPosition((current + distance + matches.length) % matches.length);
  };
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [props.mode]);
  useLayoutEffect(() => {
    const editor = props.editor.current;
    const layer = props.layer.current;
    if (!editor || !layer || start === undefined || end === undefined) return;
    const range = revealEditorRange(editor, layer, start, end);
    if (range && !line && typeof Highlight !== "undefined" && CSS.highlights) {
      const mark = new Highlight(range);
      CSS.highlights.set("airship-buffer-match", mark);
      return () => {
        if (CSS.highlights.get("airship-buffer-match") === mark) CSS.highlights.delete("airship-buffer-match");
      };
    }
  }, [start, end, text, line]);
  const title = line ? "Go to line" : "Find in file";
  const other = line ? "find" : "line";
  return <div class="editor-find" role="search" aria-label="Buffer navigation" onKeyDown={(event) => {
    if (event.isComposing) return;
    const key = event.key.toLowerCase();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.close();
    } else if ((event.metaKey || event.ctrlKey) && (key === "f" || key === "g")) {
      event.preventDefault();
      const next = key === "f" ? "find" : "line";
      if (next === props.mode) input.current?.select();
      else props.switchMode(next);
    } else if (event.target === input.current && event.key === "Enter") {
      event.preventDefault();
      if (!line) step(event.shiftKey ? -1 : 1);
      else if (start !== undefined) props.close();
    }
  }}>
    <button type="button" onClick={() => props.switchMode(other)} title={line ? "Find in file" : "Go to line (Ctrl+G)"}
      aria-label={line ? "Find in file" : "Go to line"}>{line ? "Find" : "Line"}</button>
    <input ref={input} type="text" aria-label={title} placeholder={title} inputMode={line ? "numeric" : "text"}
      autoComplete="off" spellcheck={false} maxLength={line ? 8 : 512} value={query}
      onInput={(event) => { setQuery(event.currentTarget.value); setPosition(0); }} />
    <span role="status" aria-live="polite">{query && (line
      ? start === undefined ? "No line" : "Line " + query
      : matches.length ? (current + 1) + " / " + matches.length : "No match")}</span>
    {line ? <button type="button" disabled={start === undefined} onClick={props.close}>Go</button> : <>
      <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!matches.length} onClick={() => step(-1)}>↑</button>
      <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={!matches.length} onClick={() => step(1)}>↓</button>
    </>}
    <button type="button" aria-label="Close search" title="Close search (Esc)" onClick={props.close}>×</button>
  </div>;
}
