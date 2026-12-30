/**
 * One ranker for explicit profile memory, shared by the automatic turn lane and
 * both agent-facing recall tools. Before this existed the same corpus was
 * searched three different ways, and the automatic lane divided relevance by the
 * length of the user's message, so a normal multi-sentence question recalled
 * nothing that a one-word question would have found.
 */

import { prepareBm25 } from "./bm25";
import type { ClientContextRuntime } from "./client-context-runtime";

/** Composite weights: lexical evidence dominates, recency only breaks ties. */
const LEXICAL_WEIGHT = 0.75;
const RECENCY_WEIGHT = 0.25;
const BIGRAM_BONUS = 0.2;
/** Exclusive. Equal to RECENCY_WEIGHT, so recency alone can never pass it. */
const DEFAULT_MINIMUM_SCORE = 0.25;
/** Matches the memory document's own record ceiling (src/tools/memory-tools.ts). */
const MAX_RANKED_RECORDS = 512;
const MAX_QUERY_TERMS = 64;
const MAX_DOCUMENT_TERMS = 4_096;
const TOKEN = /[\p{L}\p{N}_-]{2,}/gu;

export type RankableMemory = Readonly<{
  content: string;
  source: string;
  createdAt: string;
}>;

export type RankedMemory<T extends RankableMemory> = Readonly<{
  record: T;
  score: number;
  /** Position in the supplied corpus, so callers can keep stable references. */
  index: number;
}>;

/** Use the active local model only. Bootstrap hash collisions are not evidence. */
export async function rankScopedMemories<T extends RankableMemory>(
  records: readonly T[], query: string, signal?: AbortSignal,
  runtime?: Pick<ClientContextRuntime, "memorySimilarity">, limit?: number,
) {
  const corpus = records.slice(0, MAX_RANKED_RECORDS);
  const semantic = await runtime?.memorySimilarity?.(query, corpus.map((record) => record.content), signal);
  const ranked = rankProfileMemories(corpus, query, { limit, similarities: semantic?.scores });
  return { ranked, embedding: semantic?.embedding };
}

/**
 * Rank one bounded, already-scoped memory corpus. The score is
 * `0.75 * lexical + 0.25 * recency`, where lexical is BM25 normalized by the
 * best score any document could achieve for this query. Recency alone reaches
 * exactly the default gate for the newest record (0.25 * 1.0) and never exceeds
 * it, and the gate is exclusive, so a genuine no-match returns nothing rather
 * than injecting an irrelevant memory into every turn. The two numbers are
 * therefore coupled on purpose: raising RECENCY_WEIGHT above DEFAULT_MINIMUM_SCORE
 * would make recency alone sufficient to inject a memory.
 */
export function rankProfileMemories<T extends RankableMemory>(
  records: readonly T[],
  query: string,
  options: Readonly<{ limit?: number; minimumScore?: number; similarities?: readonly number[] }> = {},
): readonly RankedMemory<T>[] {
  const corpus = records.slice(0, MAX_RANKED_RECORDS);
  const minimumScore = options.minimumScore ?? DEFAULT_MINIMUM_SCORE;
  const limit = options.limit !== undefined
    ? Math.max(0, Math.min(Math.floor(options.limit), MAX_RANKED_RECORDS))
    : corpus.length;
  if (!corpus.length || limit === 0) return Object.freeze([]);

  const queryTerms = uniqueTokens(query).slice(0, MAX_QUERY_TERMS);
  const queryBigrams = bigrams(tokenize(query).slice(0, MAX_QUERY_TERMS));
  const documents = corpus.map((record) => tokenize(`${record.content}\n${record.source}`).slice(0, MAX_DOCUMENT_TERMS));

  // The BM25 itself lives in `bm25.ts` and is shared with the workspace/source
  // index, which used to rank with a set-overlap coefficient carrying no inverse
  // document frequency at all. This file is where that ranker was written and
  // where its tests still live; it is no longer where it is kept.
  const ranker = prepareBm25(documents, queryTerms);

  const ranked = corpus.map((record, index) => {
    const score = ranker.score(index);
    const adjacency = queryBigrams.length ? bigramOverlap(documents[index]!, queryBigrams) : 0;
    const lexical = Math.min(1, score + BIGRAM_BONUS * adjacency);
    const dense = options.similarities?.[index] ?? 0;
    // Preserve exact keyword matches; corroboration can raise a semantic hit.
    const relevance = Math.max(lexical, 0.72 * dense + 0.28 * lexical);
    const recency = (index + 1) / corpus.length;
    return Object.freeze({
      record,
      index,
      score: Math.min(1, LEXICAL_WEIGHT * relevance + RECENCY_WEIGHT * recency),
    });
  });

  return Object.freeze(ranked
    .filter((candidate) => candidate.score > minimumScore)
    .sort((left, right) =>
      right.score - left.score || right.record.createdAt.localeCompare(left.record.createdAt))
    .slice(0, limit));
}

export function tokenize(value: string): string[] {
  return value.toLocaleLowerCase().match(TOKEN) ?? [];
}


function uniqueTokens(value: string): string[] {
  return [...new Set(tokenize(value))];
}


function bigrams(terms: readonly string[]): string[] {
  const pairs: string[] = [];
  for (let index = 1; index < terms.length; index += 1) pairs.push(`${terms[index - 1]} ${terms[index]}`);
  return [...new Set(pairs)];
}

/** Fraction of adjacent query term pairs that also occur adjacently in the record. */
function bigramOverlap(terms: readonly string[], queryBigrams: readonly string[]): number {
  if (!queryBigrams.length) return 0;
  const present = new Set(bigrams(terms));
  return queryBigrams.filter((pair) => present.has(pair)).length / queryBigrams.length;
}
