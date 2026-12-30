import { describe, expect, it } from "vitest";
import { chunkSpans, chunkText } from "../indexing/incremental-indexer";
import { hitLocation, resolveEditorLocation } from "./editor-location";

const path = "/workspace/src/code.ts";
const revision = "r1";

describe("Memory to editor passage anchors", () => {
  it("keeps logical lines and UTF-16 offsets across CRLF, leading space and overlapping repeated chunks", () => {
    const source = "\r\n\r\n  first\r\n" + "let repeated = true;\r\n".repeat(12) + "😀 quasarBeacon\r\n";
    const normalized = source.replaceAll("\r\n", "\n");
    const spans = chunkSpans(source, 52, 16);
    expect(spans.map((span) => span.text)).toEqual(chunkText(source, 52, 16));
    for (const span of spans) {
      expect(normalized.slice(span.sourceOffset, span.sourceOffset + span.text.length)).toBe(span.text);
      expect(normalized.slice(0, span.sourceOffset).split("\n")).toHaveLength(span.sourceLine);
    }
    const location = hitLocation({ path, revision, ...spans.at(-1)! }, "quasarBeacon")!;
    expect(location.line).toBe(16);
    const range = resolveEditorLocation(location, normalized, true)!;
    expect(normalized.slice(range.start, range.end)).toBe("quasarBeacon");
  });

  it("relocates a unique row in a newer draft and refuses an ambiguous or deleted match", () => {
    const row = "export const exact = 7;";
    const hit = { path, revision, sourceLine: 1, sourceOffset: 0, text: "intro\n" + row + "\nafter" };
    const location = hitLocation(hit, "exact")!;
    const edited = "new draft\nedited\n" + row + "\nnew ending";
    const range = resolveEditorLocation(location, edited, false)!;
    expect(range.line).toBe(3);
    expect(edited.slice(range.start, range.end)).toBe("exact");
    expect(resolveEditorLocation(location, edited + "\n" + row, false)).toBeUndefined();
    expect(resolveEditorLocation(location, "missing", false)).toBeUndefined();
  });

  it("distinguishes exact phrases, lexical fragments, and a passage with no word match", () => {
    const hit = { path, revision, sourceLine: 12, sourceOffset: 100, text: "fun(a.*)\nexport const slope = 7;" };
    expect(hitLocation(hit, "a.*")).toMatchObject({ line: 12, kind: "phrase", length: 3 });
    expect(hitLocation(hit, "Show slope")).toMatchObject({ line: 13, kind: "term" });
    expect(hitLocation(hit, "gradient")).toMatchObject({ line: 12, kind: "passage" });
    expect(hitLocation({ ...hit, sourceLine: undefined }, "gradient")).toBeUndefined();
  });
});
