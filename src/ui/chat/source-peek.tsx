import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { isWorkspaceBinaryEnvelope } from "../../workspace/content-codec";
import type { WorkspaceFile } from "../../workspace/contracts";
import type { EditorLocation } from "../editor-location";
import { highlightSpans } from "./highlight";
import "./source-peek.css";

export function sourceExcerpt(file: WorkspaceFile, line: number) {
  if (isWorkspaceBinaryEnvelope(file.content)) return;
  const rows = file.content.split("\n");
  if (line > rows.length) return;
  const start = Math.max(0, line - 18);
  const offset = start ? rows.slice(0, start).join("\n").length + 1 : 0;
  const lines = rows.slice(start, line + 24);
  const matchOffset = line > start + 1 ? lines.slice(0, line - start - 1).join("\n").length + 1 : 0;
  const location: EditorLocation = {
    path: file.path, revision: file.revision, line, sourceOffset: offset,
    chunk: lines.join("\n"), matchOffset, length: rows[line - 1]!.length, kind: "passage",
  };
  return { lines, start, location };
}

function CodeLine({ lang, text }: { lang: string; text: string }) {
  const nodes = [];
  let cursor = 0;
  for (const span of highlightSpans(lang, text)) {
    nodes.push(text.slice(cursor, span.start), <span class={"tok-" + span.kind}>{text.slice(span.start, span.end)}</span>);
    cursor = span.end;
  }
  return <code>{nodes}{text.slice(cursor)}</code>;
}

export function SourcePeek({ file, line, close, open }: {
  file: WorkspaceFile;
  line: number;
  close(): void;
  open(location?: EditorLocation): void;
}) {
  const pane = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dialog = pane.current!;
    const narrow = matchMedia("(max-width: 980px)");
    const show = () => {
      if (dialog.open) dialog.close();
      if (narrow.matches) dialog.showModal();
      else dialog.show();
    };
    show();
    narrow.addEventListener("change", show);
    return () => {
      narrow.removeEventListener("change", show);
      dialog.close();
    };
  }, []);
  useLayoutEffect(() => {
    if (selected.current && scroll.current) {
      scroll.current.scrollTop = selected.current.offsetTop - scroll.current.clientHeight / 3;
    }
  }, [file, line]);
  const excerpt = useMemo(() => sourceExcerpt(file, line), [file, line]);
  const lang = file.path.split(".").at(-1) ?? "";
  return <dialog class="source-peek" ref={pane} aria-label="Workspace preview"
    onCancel={(event) => { event.preventDefault(); close(); }} onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
    <header>
      <strong>{file.path.replace(/^\/workspace\//u, "")}</strong>
      <button type="button" aria-label="Close preview" onClick={close}>×</button>
    </header>
    <div class="source-peek__body" ref={scroll} tabIndex={0} role="region" aria-label="Saved file excerpt">
      {excerpt ? excerpt.lines.map((text, index) => {
        const n = excerpt.start + index + 1;
        return <div class="source-peek__row" aria-current={n === line ? "location" : undefined}
          ref={n === line ? selected : undefined} key={n}>
          <span aria-hidden="true">{n}</span>
          <CodeLine text={text} lang={lang} />
        </div>;
      }) : <p>{isWorkspaceBinaryEnvelope(file.content)
        ? "Binary file · no text preview." : "Line outside the available preview."}</p>}
    </div>
    <footer><span>Saved excerpt{excerpt ? " · line " + line : ""}</span>
      <button type="button" class="primary" onClick={() => open(excerpt?.location)}>Open in editor</button>
    </footer>
  </dialog>;
}
