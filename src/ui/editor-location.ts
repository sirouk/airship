import type { ClientContextSearchHit } from "../indexing/client-context-engine";

export type EditorLocation = Readonly<{
  path: string;
  revision: string;
  line: number;
  sourceOffset: number;
  chunk: string;
  matchOffset: number;
  length: number;
  kind: "phrase" | "term" | "passage";
}>;

function countLineBreaks(text: string, end: number) {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1 && at < end; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/** Prefer the actual query; if the ranker matched separate words, point to
 * the most specific matching word. A vector/path match isn't a literal hit. */
export function hitLocation(
  hit: Pick<ClientContextSearchHit, "path" | "revision" | "text" | "sourceLine" | "sourceOffset">,
  query: string,
): EditorLocation | undefined {
  if (!hit.text || hit.sourceLine === undefined || hit.sourceOffset === undefined) return;
  const phrase = query.trim();
  const terms = [...new Set(phrase.match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])].sort((a, b) => b.length - a.length).slice(0, 64);
  let matchOffset = 0;
  let length = hit.text.split("\n", 1)[0]!.length;
  let kind: EditorLocation["kind"] = "passage";
  for (const literal of [phrase, ...terms]) {
    if (!literal || literal.length > hit.text.length) continue;
    const match = new RegExp(literal.replace(/[.*+?^$}{()|[\]\\]/gu, "\\$&"), "iu").exec(hit.text);
    if (!match) continue;
    matchOffset = match.index;
    length = match[0].length;
    kind = literal === phrase ? "phrase" : "term";
    break;
  }
  const line = hit.sourceLine + countLineBreaks(hit.text, matchOffset);
  return {
    path: hit.path, revision: hit.revision, sourceOffset: hit.sourceOffset, line,
    chunk: hit.text, matchOffset, length, kind,
  };
}

function uniqueOffset(text: string, part: string) {
  if (!part) return;
  const first = text.indexOf(part);
  if (first >= 0 && text.indexOf(part, first + 1) < 0) return first;
}

/** Never apply a stale numeric coordinate blindly. Re-anchor in an unsaved
 * draft or a newer revision only when the chunk or matching row is unique. */
export function resolveEditorLocation(location: EditorLocation, text: string, unchanged: boolean) {
  const { sourceOffset, chunk, matchOffset, length } = location;
  let base = unchanged && text.startsWith(chunk, sourceOffset) ? sourceOffset : uniqueOffset(text, chunk);
  if (base === undefined) {
    const rowStart = chunk.lastIndexOf("\n", matchOffset - 1) + 1;
    const rowEnd = chunk.indexOf("\n", matchOffset + length);
    const row = chunk.slice(rowStart, rowEnd < 0 ? undefined : rowEnd);
    const found = uniqueOffset(text, row);
    if (found === undefined) return;
    base = found - rowStart;
  }
  const start = base + matchOffset;
  return { start, end: start + length, line: 1 + countLineBreaks(text, start) };
}
