import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import type { WorkspaceEntry } from "../../workspace/contracts";

export type SourceReference = Readonly<{ path: string; line: number }>;
export const ChatSources = createContext<{
  entries: ReadonlyMap<string, WorkspaceEntry>;
  show(target: SourceReference): void;
} | null>(null);

/** Resolve only exact files in this profile's presentation snapshot. No URL
 * parsing, basename guesses, filesystem reads or model-controlled labels. */
export function sourceReference(text: string, entries: ReadonlyMap<string, WorkspaceEntry>): SourceReference | undefined {
  if (!text || text.length > 1024 || /[\u0000-\u001f\\]/u.test(text)) return;
  const path = text.startsWith("/") ? text : "/workspace/" + text.replace(/^\.\//u, "");
  if (entries.has(path)) return { path, line: 1 };
  const match = /^(.+?)(?:#L|:)([1-9]\d{0,6})(?::\d+)?$/u.exec(path);
  if (match && entries.has(match[1]!)) return { path: match[1]!, line: Number(match[2]) };
}

export function WorkspaceReference({ text, children }: { text: string; children?: ComponentChildren }) {
  const context = useContext(ChatSources);
  const target = context && sourceReference(text, context.entries);
  return target ? (
    <button type="button" class="source-reference" title="Preview saved workspace file"
      onClick={() => context.show(target)} aria-label={`Preview ${text} in workspace`}>
      {text}
    </button>
  ) : <>{children}</>;
}
