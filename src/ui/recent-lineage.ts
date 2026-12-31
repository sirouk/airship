import type { SessionLibrary, SessionListItem } from "../sessions";
import type { ContextAction } from "./context-actions";

export type RailDeletion = {
  Dialog: typeof import("./sessions-route").ConversationDelete;
  item: SessionListItem;
  library: SessionLibrary;
};

type RecentActions = {
  changed(): void;
  remove(request: RailDeletion): void;
  error(error: unknown): void;
};

/*
 * The rail's Recent group, read as lineage rather than as a flat recency list.
 *
 * Every Edit & branch and every Retry produces a peer session, and the
 * shortcut ranked them by `updatedAt` alone — so three retries of one question
 * took three of the ten rows and pushed three unrelated conversations out of
 * the only navigation surface most people ever use. The manifest has carried
 * `lineage.sourceSessionId` since branching shipped, but it was only ever
 * walked upward to render one "Forked from" line; nothing grouped by it.
 *
 * Pure, and separated from the loader, because the claim being made here is
 * arithmetic about a set of rows — which lineage a session belongs to, which
 * member survives collapse, and how many members it stands for — and that is
 * checkable without a journal or a browser.
 */

/** The two fields collapse needs from a session list item. */
export type LineageRow = Readonly<{
  id: string;
  updatedAt: string;
  sourceSessionId?: string;
}>;

export type CollapsedLineageRow<T extends LineageRow> = Readonly<{
  item: T;
  /** How many candidates share this row's lineage root, this row included. */
  branchCount: number;
  /**
   * How many of them this collapse withdrew from the list. The row has to
   * state this number: a hidden branch that is not counted is a conversation
   * the shortcut silently lost, which is the defect collapsing would otherwise
   * trade the flooding for.
   */
  hiddenBranchCount: number;
}>;

/**
 * The furthest ancestor reachable from `id` inside `sourceById`.
 *
 * Bounded by the map's own size and by a visited set: a manifest is
 * user-influenced data, and a lineage cycle must degrade to "this session is
 * its own root" rather than hang the rail.
 */
export function lineageRootId(id: string, sourceById: ReadonlyMap<string, string | undefined>): string {
  const seen = new Set<string>([id]);
  let current = id;
  for (;;) {
    const parent = sourceById.get(current);
    // An unknown parent stops the walk here rather than inventing a root: a
    // branch whose source is outside the loaded page groups under itself,
    // which costs a row and never merges two unrelated lineages.
    if (!parent || !sourceById.has(parent)) return current;
    // A cycle has no topmost member, so the whole ring answers with one id
    // every entry point agrees on. Picking the walk's own stopping point
    // instead would give the ring's members two different roots and split a
    // malformed lineage back into the flood this exists to collapse.
    if (seen.has(parent)) return [...seen].sort()[0]!;
    seen.add(parent);
    current = parent;
  }
}

/**
 * One row per lineage, in the order the candidates were given.
 *
 * `pinned` ids always survive — the active conversation and every favorite,
 * because withdrawing the row a person is currently reading, or the one they
 * explicitly starred, is a worse defect than the flooding this fixes.
 */
export function collapseLineageBranches<T extends LineageRow>(
  candidates: readonly T[],
  sourceById: ReadonlyMap<string, string | undefined>,
  pinned: ReadonlySet<string> = new Set(),
): readonly CollapsedLineageRow<T>[] {
  const rootById = new Map<string, string>();
  const members = new Map<string, T[]>();
  for (const candidate of candidates) {
    const root = lineageRootId(candidate.id, sourceById);
    rootById.set(candidate.id, root);
    const group = members.get(root);
    if (group) group.push(candidate);
    else members.set(root, [candidate]);
  }
  const kept = new Set<string>();
  for (const [, group] of members) {
    for (const member of group) if (pinned.has(member.id)) kept.add(member.id);
    // The representative is the most recently updated member, resolved by id
    // so an identical timestamp never makes the shortcut order unstable.
    const representative = group.reduce((best, member) => {
      const delta = timestamp(member.updatedAt) - timestamp(best.updatedAt);
      return delta > 0 || (delta === 0 && member.id < best.id) ? member : best;
    });
    if (!group.some((member) => kept.has(member.id))) kept.add(representative.id);
  }
  return Object.freeze(candidates
    .filter((candidate) => kept.has(candidate.id))
    .map((candidate) => {
      const group = members.get(rootById.get(candidate.id)!) ?? [candidate];
      const shown = group.filter((member) => kept.has(member.id)).length;
      return Object.freeze({
        item: candidate,
        branchCount: group.length,
        hiddenBranchCount: group.length - shown,
      });
    }));
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type RecentConversation = Readonly<{
  id: string;
  profileId: string;
  title: string;
  preview: string;
  updatedAt: string;
  favorite: boolean;
  durableEventCount: number;
  running?: boolean;
  hiddenBranchCount: number;
  open(): void;
  actions(): ContextAction[];
  toggleFavorite(): void;
  moveFavorite(beforeSessionId?: string): void;
}>;

export type RecentConversationCacheEntry = Readonly<{
  preview: string;
  updatedAt: string;
}>;

export async function loadRecentConversations(
  library: SessionLibrary,
  open: (sessionId: string) => void,
  setFavorite: (sessionId: string, favorite: boolean) => void,
  moveFavorite: (sessionId: string, beforeSessionId?: string) => void,
  signal: AbortSignal,
  profileId: string,
  cache: Map<string, RecentConversationCacheEntry>,
  activeSessionId: string | undefined,
  actions: RecentActions,
): Promise<readonly RecentConversation[]> {
  const [page, pins] = await Promise.all([
    library.list({ sort: "updated-desc", limit: 200, profileId, archived: false }, signal),
    library.favorites(profileId, signal),
  ]);
  if (signal.aborted) return Object.freeze([]);
  // Archived pins have no row in this query. Don't page through the whole journal looking for them.
  const favorites = pins.filter(pin => !pin.archived);
  const favoriteOrder = new Map(favorites.map((favorite, index) => [favorite.sessionId, index]));
  const indexed = [...page.items];
  const indexedIds = new Set(indexed.map((item) => item.id));
  const missingFavorites = new Set(favorites.map((favorite) => favorite.sessionId).filter((id) => !indexedIds.has(id)));
  // The shortcut is bounded to ten rows, but an old favorite must not vanish
  // merely because more than one 200-item ledger page was created afterward.
  for (let offset = page.limit; missingFavorites.size > 0 && offset < page.total; offset += page.limit) {
    const next = await library.list({ sort: "updated-desc", limit: page.limit, offset, profileId, archived: false }, signal);
    if (signal.aborted) return Object.freeze([]);
    for (const item of next.items) {
      if (!missingFavorites.delete(item.id)) continue;
      indexed.push(item);
    }
  }
  const itemById = new Map(indexed.map((item) => [item.id, item] as const));
  // Every favorite stays in the shortcut, even after it falls outside the
  // ordinary recency window. Non-favorites fill the remaining ten-row budget;
  // if a profile has more than ten favorites the scrollable tree shows all of
  // them rather than silently dropping the oldest star.
  const favoriteItems = favorites.flatMap((favorite) => {
    const item = itemById.get(favorite.sessionId);
    return item ? [item] : [];
  });
  // One row per lineage, not one row per branch. Edit & branch and Retry both
  // produce peer sessions, so a question retried three times used to take four
  // of the ten rows and push four unrelated conversations out of the shortcut
  // entirely. The collapse happens *before* the ten-row budget is applied, so
  // the rows it frees go to those unrelated conversations rather than being
  // lost. The active conversation is pinned through it: withdrawing the row a
  // person is currently reading would be a worse defect than the flooding.
  const recentGroups = collapseLineageBranches(
    indexed
      .filter((item) => !favoriteOrder.has(item.id))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)),
    new Map(indexed.map((item) => [item.id, item.sourceSessionId] as const)),
    new Set(activeSessionId ? [activeSessionId] : []),
  ).slice(0, Math.max(0, 10 - favoriteItems.length));
  const branchCounts = new Map(recentGroups.map((group) => [group.item.id, group.hiddenBranchCount] as const));
  const selected = [...favoriteItems, ...recentGroups.map((group) => group.item)];
  const conversations = await Promise.all(selected.map(async (item) => recentConversationFor(
    item,
    library,
    open,
    signal,
    cache,
    favoriteOrder.has(item.id),
    setFavorite,
    moveFavorite,
    profileId,
    branchCounts.get(item.id) ?? 0,
    actions,
  )));
  if (signal.aborted) return Object.freeze([]);
  return Object.freeze(conversations);
}

async function recentConversationFor(
  item: SessionListItem,
  library: SessionLibrary,
  open: (sessionId: string) => void,
  signal: AbortSignal,
  cache: Map<string, RecentConversationCacheEntry>,
  favorite: boolean,
  setFavorite: (sessionId: string, favorite: boolean) => void,
  moveFavorite: (sessionId: string, beforeSessionId?: string) => void,
  profileId: string,
  hiddenBranchCount: number,
  actions: RecentActions,
): Promise<RecentConversation> {
  const cached = cache.get(item.id);
  let preview = item.localCommand ? `${item.localCommand} · Local activity`
    : cached?.updatedAt === item.updatedAt ? cached.preview : undefined;
  if (!preview) {
    preview = "No messages yet";
    try {
      const detail = await library.inspect(item.id, undefined, signal);
      const lastMessage = detail.transcript.messages.at(-1);
      const local = detail.transcript.localActivity;
      if (local && (!lastMessage || local.sequence > lastMessage.sequence)) {
        preview = `${local.command} · Local activity`;
      } else if (lastMessage) preview = conversationPreview(lastMessage.content, lastMessage.role);
    } catch (error) {
      if (signal.aborted) throw error;
      // The index should stay useful even if an old record cannot be materialized.
      preview = "Conversation ready";
    }
    cache.set(item.id, Object.freeze({ preview, updatedAt: item.updatedAt }));
  }
  return Object.freeze({
    id: item.id,
    profileId,
    title: item.title,
    preview,
    updatedAt: item.updatedAt,
    favorite,
    durableEventCount: item.headSequence,
    hiddenBranchCount,
    open: () => open(item.id),
    actions: () => [
      { label: "Open conversation", run: () => open(item.id) },
      { label: favorite ? "Unpin" : "Pin", run: () => setFavorite(item.id, !favorite) },
      { label: "Archive", run: () => library.setArchived(item.id, profileId, true, signal)
        .then(actions.changed, actions.error) },
      { label: "Delete…", danger: true, run: () => import("./sessions-route").then(({ ConversationDelete }) => {
        if (!signal.aborted) actions.remove({ Dialog: ConversationDelete, item, library });
      }, actions.error) },
    ],
    toggleFavorite: () => setFavorite(item.id, !favorite),
    moveFavorite: (beforeSessionId) => moveFavorite(item.id, beforeSessionId),
  });
}

function conversationPreview(value: string, role: "user" | "assistant"): string {
  const clean = value.replace(/\s+/gu, " ").trim();
  if (!clean) return role === "assistant" ? "Airship replied" : "You sent a message";
  const prefix = role === "assistant" ? "Airship: " : "You: ";
  const maximum = 72 - prefix.length;
  return `${prefix}${clean.length > maximum ? `${clean.slice(0, Math.max(1, maximum - 1))}…` : clean}`;
}
