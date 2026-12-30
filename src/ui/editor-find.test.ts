import { describe, expect, it } from "vitest";
import { bufferLineOffset, bufferMatches } from "./editor-find";

describe("editor navigation", () => {
  it("searches literal text, not patterns, preserving UTF-16 offsets", () => {
    expect(bufferMatches("İab[1]. AB[1].", "ab[1].")).toEqual([1, 8]);
    expect(bufferMatches("😀aA", "a")).toEqual([2, 3]);
    expect(bufferMatches("**? [.*+?^$}{()|\\]", "[.*+?^$}{()|\\]")).toEqual([4]);
    expect(bufferMatches("aaa", "aa")).toEqual([0]);
    expect(bufferMatches("abc", "")).toEqual([]);
  });

  it("jumps to one-based logical lines including blank and trailing lines", () => {
    expect(bufferLineOffset("", "1")).toBe(0);
    expect(bufferLineOffset("😀\n\nx\n", "2")).toBe(3);
    expect(bufferLineOffset("😀\n\nx\n", "3")).toBe(4);
    expect(bufferLineOffset("😀\n\nx\n", "4")).toBe(6);
    for (const line of ["", "0", "-1", "2.3", "4", "1e2", "abc", "99999999"]) {
      expect(bufferLineOffset("a\nb\nc", line)).toBeUndefined();
    }
  });
});
