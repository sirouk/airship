import { deepFreeze } from "../core/freeze";
import type { JsonValue, SessionManifest, SessionProfileBinding } from "../core/contracts";
import {
  historicalInferenceBindingMayUpgrade,
  inferenceBindingsMatch,
} from "../core/inference-binding";
export { inferenceBindingsMatch } from "../core/inference-binding";
import { enforcedMemoryScope } from "../profiles/domain";
import { JournalConflictError, type DurableEvent, type EventJournal, type JournalHead, type SessionRecord } from "../core/journal";

export const PROFILE_ACTIVE_CONVERSATION_EVENT_TYPE = "profile.active-conversation.selected";

export type ProfileActiveConversationPointer = Readonly<{
  version: 1;
  profileId: string;
  sessionId: string;
  generation: number;
  previousEventId?: string;
  eventId: string;
  recordedAt: string;
  hostSessionId: string;
}>;

export type ProfileActiveConversationResolution = Readonly<{
  profileId: string;
  pointer?: ProfileActiveConversationPointer;
  session?: SessionRecord;
  state: "selected" | "missing-target" | "no-selection";
}>;

export type SelectProfileActiveConversationResult = Readonly<{
  pointer: ProfileActiveConversationPointer;
  session: SessionRecord;
  changed: boolean;
}>;

/** The ordinary Chat/session command boundary is the active Profile. */
export function profileOwnsSession(session: SessionRecord, profileId: string): boolean {
  assertProfileId(profileId);
  return session.manifest.profile?.profileId === profileId;
}

export function profileOwnedSessions(
  sessions: readonly SessionRecord[],
  profileId: string,
): readonly SessionRecord[] {
  assertProfileId(profileId);
  return Object.freeze(sessions.filter((session) => profileOwnsSession(session, profileId)));
}

export function requireProfileOwnedSession(
  session: SessionRecord,
  profileId: string,
  operation: "open" | "fork",
): SessionRecord {
  requireProfileOwnedManifest(session.manifest, profileId, operation);
  return session;
}

/**
 * The same fence, over the manifest the record only carries.
 *
 * A browser can hold a route authority with no conversation behind it — an
 * address still opening, a Vault just adopted — and the profile binding this
 * refuses on is a field of the manifest either way. One sentence, so a shell
 * that has a manifest and a shell that has a record cannot come to refuse in
 * two different vocabularies.
 */
export function requireProfileOwnedManifest(
  manifest: SessionManifest,
  profileId: string,
  operation: "open" | "fork",
): SessionManifest {
  assertProfileId(profileId);
  if (manifest.profile?.profileId !== profileId) {
    throw new Error(
      `The requested conversation belongs to another Profile. Switch Profiles before trying to ${operation} it.`,
    );
  }
  return manifest;
}

export class ProfileActiveConversationConflictError extends Error {
  constructor(message = "A newer active-conversation selection won before this profile switch committed.") {
    super(message);
    this.name = "ProfileActiveConversationConflictError";
  }
}

/**
 * Resolve the one durable active-conversation pointer owned by `profileId`.
 *
 * Pointer generations are Lamport-style counters. The highest generation
 * wins. Concurrent writers that observed the same generation converge by the
 * persisted event timestamp, then event ID and host session ID. A pointer can
 * never cross a profile boundary: both its host and target must belong to the
 * named profile. A missing/deleted target is reported rather than silently
 * manufacturing a replacement session.
 */
export async function resolveProfileActiveConversation(
  journal: EventJournal,
  profileId: string,
  signal?: AbortSignal,
): Promise<ProfileActiveConversationResolution> {
  assertProfileId(profileId);
  signal?.throwIfAborted();
  const sessions = await journal.listSessions(signal);
  signal?.throwIfAborted();
  const profileSessions = sessions.filter((session) => session.manifest.profile?.profileId === profileId);
  const pointers = (await Promise.all(profileSessions.map(async (session) => {
    const events = await journal.readEvents(session.id, 0, signal);
    signal?.throwIfAborted();
    return events.flatMap((event) => {
      if (event.type !== PROFILE_ACTIVE_CONVERSATION_EVENT_TYPE) return [];
      const pointer = profileActiveConversationPointer(event);
      return pointer?.profileId === profileId && pointer.hostSessionId === session.id ? [pointer] : [];
    });
  }))).flat().sort(comparePointersNewestFirst);
  const pointer = pointers[0];
  if (!pointer) return Object.freeze({ profileId, state: "no-selection" });
  const target = profileSessions.find((session) => session.id === pointer.sessionId);
  if (!target) return Object.freeze({ profileId, pointer, state: "missing-target" });
  return deepFreeze({ profileId, pointer, session: structuredClone(target), state: "selected" });
}

/**
 * Append a profile-local active-conversation choice to the selected session.
 * Page-memory journals keep this page-scoped; adopted encrypted journals make
 * the exact same event durable with their authority. The caller may fence the
 * target head after an audit so a concurrent turn cannot be presented from a
 * stale snapshot.
 *
 * A successful append commits this selection; it is not a profile-wide lease.
 * A concurrent selection hosted by another conversation may supersede it under
 * the resolver's deterministic generation/timestamp/identity order, just as a
 * later explicit selection can. Both durable choices remain valid history, so
 * a post-commit read must not relabel either successful append as a failed one.
 */
export async function selectProfileActiveConversation(
  journal: EventJournal,
  profileId: string,
  sessionId: string,
  options: Readonly<{
    expectedTargetHead?: JournalHead;
    signal?: AbortSignal;
  }> = {},
): Promise<SelectProfileActiveConversationResult> {
  assertProfileId(profileId);
  assertSessionId(sessionId);
  options.signal?.throwIfAborted();
  const target = await journal.getSession(sessionId, options.signal);
  if (!target) throw new Error(`Unknown session: ${sessionId}`);
  if (target.manifest.profile?.profileId !== profileId) {
    throw new Error("An active conversation can only be selected inside its owning profile.");
  }
  const selectionHead = options.expectedTargetHead ?? {
    sequence: target.headSequence,
    digest: target.headDigest,
    ...(target.headIncarnation ? { incarnation: target.headIncarnation } : {}),
  };
  if (
    target.headSequence !== selectionHead.sequence
    || target.headDigest !== selectionHead.digest
    || (selectionHead.incarnation !== undefined && target.headIncarnation !== selectionHead.incarnation)
  ) {
    throw new ProfileActiveConversationConflictError("The selected conversation changed after it was inspected.");
  }

  const before = await resolveProfileActiveConversation(journal, profileId, options.signal);
  if (before.state === "selected" && before.session?.id === sessionId) {
    const stableTarget = await journal.getSession(sessionId, options.signal);
    if (
      !stableTarget
      || stableTarget.headSequence !== selectionHead.sequence
      || stableTarget.headDigest !== selectionHead.digest
      || (selectionHead.incarnation !== undefined && stableTarget.headIncarnation !== selectionHead.incarnation)
    ) {
      throw new ProfileActiveConversationConflictError("The selected conversation changed after it was inspected.");
    }
    return deepFreeze({ pointer: before.pointer!, session: structuredClone(stableTarget), changed: false });
  }
  const generation = (before.pointer?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new ProfileActiveConversationConflictError("The active-conversation generation is exhausted.");
  }
  let committed: Awaited<ReturnType<EventJournal["appendAtHead"]>>;
  try {
    committed = await journal.appendAtHead(sessionId, selectionHead, [{
      type: PROFILE_ACTIVE_CONVERSATION_EVENT_TYPE,
      payload: {
        version: 1,
        profileId,
        sessionId,
        generation,
        ...(before.pointer ? { previousEventId: before.pointer.eventId } : {}),
      } as JsonValue,
    }], options.signal);
  } catch (error) {
    if (error instanceof JournalConflictError) {
      throw new ProfileActiveConversationConflictError("The selected conversation changed after it was inspected.");
    }
    throw error;
  }
  const event = committed.events[0]!;
  const selected: ProfileActiveConversationPointer = Object.freeze({
    version: 1,
    profileId,
    sessionId,
    generation,
    ...(before.pointer ? { previousEventId: before.pointer.eventId } : {}),
    eventId: event.eventId,
    recordedAt: event.recordedAt,
    hostSessionId: event.sessionId,
  });
  // The successful CAS above is the selection's linearization point. Everything
  // needed for the result came back with that commit, so cancellation or a
  // fallible confirmation read after it cannot turn success into an ambiguous
  // retry that appends the same human choice twice.
  return deepFreeze({ pointer: selected, session: structuredClone(committed.session), changed: true });
}

/**
 * Choose the exact durable pointer when it is resumable. Legacy authorities
 * without a pointer may use their page-local hint; a missing, deleted, or
 * incompatible pointer falls back to the newest compatible existing record.
 * This function is read-only and never manufactures a session.
 */
export async function resolveResumableProfileConversation(
  journal: EventJournal,
  profileId: string,
  expectedManifest: SessionManifest,
  preferredSessionId?: string,
  signal?: AbortSignal,
): Promise<SessionRecord | undefined> {
  return (await resumableProfileConversationCandidates(
    journal,
    profileId,
    expectedManifest,
    preferredSessionId,
    signal,
  ))[0];
}

/**
 * Every conversation this profile could resume, best first.
 *
 * The single-answer form above is this list's head, and it was the whole of
 * what adoption could see: when the newest conversation's transcript failed to
 * replay, the runtime had no second candidate and minted an empty conversation
 * instead — measured on a return after an interrupted approval, where a fully
 * resumable 14-event sibling sat in the same list while the person landed in a
 * brand-new "2 events" thread that mentioned none of it. Reopening is not
 * resuming; a caller that can try again needs the rest of the shelf.
 */
export async function resumableProfileConversationCandidates(
  journal: EventJournal,
  profileId: string,
  expectedManifest: SessionManifest,
  preferredSessionId?: string,
  signal?: AbortSignal,
): Promise<readonly SessionRecord[]> {
  const pointer = await resolveProfileActiveConversation(journal, profileId, signal);
  const owned = (await journal.listSessions(signal)).filter((session) =>
    session.manifest.profile?.profileId === profileId
  );
  signal?.throwIfAborted();
  /*
   * A conversation that was asked for by name is answered about, never
   * replaced.
   *
   * `preferredSessionId` used to be consulted *after* the compatibility filter
   * below had already discarded it, so a request for one conversation returned
   * a different one — and the caller then opened that other conversation under
   * the requested conversation's own address. Measured on a return the next
   * day: the address bar named the conversation the person asked for, an empty
   * conversation was on screen, and nothing said the request had not been
   * honoured. Whether the asked-for conversation can still run here is the
   * caller's question to answer, at that conversation, in its own words.
   */
  const requested = preferredSessionId
    ? owned.find((session) => session.id === preferredSessionId)
    : undefined;
  if (requested) return Object.freeze([requested]);
  const byRecency = owned
    .filter((session) => !session.archived && !importedConversation(session)
      && resumableProfileManifestMatches(session.manifest, expectedManifest))
    .sort((left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id.localeCompare(left.id)
    );
  // With nothing asked for by name, the durable pointer leads, then recency.
  const lead = pointer.state === "selected"
      && pointer.session
      && !pointer.session.archived
      && !importedConversation(pointer.session)
      && resumableProfileManifestMatches(pointer.session.manifest, expectedManifest)
    ? pointer.session
    : undefined;
  return Object.freeze(lead
    ? [lead, ...byRecency.filter((session) => session.id !== lead.id)]
    : byRecency);
}

/** Strict parser shared by pointer projection and focused protocol tests. */
export function profileActiveConversationPointer(
  event: DurableEvent,
): ProfileActiveConversationPointer | undefined {
  if (event.type !== PROFILE_ACTIVE_CONVERSATION_EVENT_TYPE || event.turnId || event.operationId) return undefined;
  const payload = plainRecord(event.payload);
  if (
    !payload
    || payload.version !== 1
    || !boundedIdentifier(payload.profileId)
    || !boundedIdentifier(payload.sessionId)
    || !Number.isSafeInteger(payload.generation)
    || (payload.generation as number) < 1
    || (payload.previousEventId !== undefined && !boundedIdentifier(payload.previousEventId))
  ) return undefined;
  return Object.freeze({
    version: 1,
    profileId: payload.profileId as string,
    sessionId: payload.sessionId as string,
    generation: payload.generation as number,
    ...(typeof payload.previousEventId === "string" ? { previousEventId: payload.previousEventId } : {}),
    eventId: event.eventId,
    recordedAt: event.recordedAt,
    hostSessionId: event.sessionId,
  });
}

/**
 * Whether a profile conversation can keep using its immutable session pins in
 * the current runtime.
 *
 * Browser probes and provider-directory observations are live turn context.
 * They may change the composed prompt used for a *new* session without making
 * an existing conversation incompatible: an existing conversation continues
 * with its own immutable `systemPrompt`. Stable profile, tool, inference,
 * workspace, security-posture, and context-policy pins must still match exactly.
 */
export function resumableProfileManifestMatches(
  actual: SessionManifest,
  expected: SessionManifest,
): boolean {
  return profileManifestResumeMismatches(actual, expected).length === 0;
}

/**
 * What a conversation that arrived in a bundle file is told instead.
 *
 * Deliberately *not* a manifest comparison. The prompt a resumed conversation
 * sends is its own pinned one — that is the immutability the comparison above
 * exists to preserve, and why it does not compare `systemPromptDigest`: live
 * browser and provider observations legitimately move the composed prompt for
 * a *new* session without making an existing one incompatible. That rule is
 * safe exactly while every pinned prompt was composed here. A file's was not,
 * and a verified digest chain cannot say otherwise, so the fence belongs on
 * where the record came from rather than on what it says.
 */
export const IMPORTED_CONVERSATION_REFUSAL =
  "This conversation arrived in a bundle file, so its pinned instructions were composed on another device and were"
  + " never agreed to here. It cannot take another turn. Every message is readable."
  + " Fork it to continue under this profile.";

/** True for a record this device took in from a file rather than composed. */
export function importedConversation(session: SessionRecord): boolean {
  return typeof session.importedAt === "string";
}

/**
 * A library fork may project only the journal-derived model and compression
 * policy at its selected boundary. Every live route, Profile, tool, prompt,
 * workspace, and protocol fact must still match the authority that requested
 * activation. Lineage/creation time are necessarily new and are audited by
 * the fork library itself.
 */
export function forkActivationManifestMatches(
  fork: SessionManifest,
  authority: SessionManifest,
): boolean {
  return fork.protocolVersion === authority.protocolVersion
    && fork.providerId === authority.providerId
    && fork.systemPromptDigest === authority.systemPromptDigest
    && fork.toolManifestDigest === authority.toolManifestDigest
    && fork.workspaceId === authority.workspaceId
    && fork.capabilityTier === authority.capabilityTier
    && fork.securityPosture === authority.securityPosture
    && (fork.turnContext ?? "disabled") === (authority.turnContext ?? "disabled")
    && profileBindingsMatch(fork.profile, authority.profile)
    && inferenceRouteExceptModelMatches(fork.inferenceBinding, authority.inferenceBinding)
    && (fork.inferenceBinding?.modelId ?? fork.model) === fork.model;
}

function inferenceRouteExceptModelMatches(
  actual: SessionManifest["inferenceBinding"],
  expected: SessionManifest["inferenceBinding"],
): boolean {
  if (!actual || !expected) return actual === expected;
  if (
    actual.version !== expected.version
    || actual.connectionId !== expected.connectionId
    || actual.connectionGeneration !== expected.connectionGeneration
    || actual.providerId !== expected.providerId
    || actual.providerLabel !== expected.providerLabel
    || actual.providerRevision !== expected.providerRevision
    || actual.authMethod !== expected.authMethod
    || actual.transportBoundary !== expected.transportBoundary
    || actual.boundAt !== expected.boundAt
  ) return false;
  return actual.version === 1 || (
    expected.version === 2
    && actual.transportId === expected.transportId
    && actual.protocol === expected.protocol
  );
}

/**
 * Why a saved conversation cannot continue on the route in front of it, in the
 * same frame the route resolved.
 *
 * The codes below are pure and synchronous, so this answer always was. The
 * resume path used to wait for a deferred describer chunk to say it — measured
 * at eight seconds on a cold return, during which the address bar named one
 * conversation, another was on screen, and the live region reported an audited
 * session resumed. Reading is not continuing: this sentence states that the
 * history is intact and readable, names the pins that moved, and offers the one
 * remedy that can work.
 */
export function profileManifestResumeRefusal(
  actual: SessionManifest,
  expected: SessionManifest,
): string {
  const mismatches = profileManifestResumeMismatches(actual, expected);
  return "You are reading a saved conversation. It cannot continue on this route."
    + (mismatches.length ? ` What no longer matches: ${mismatches.join(", ").replace(/-/gu, " ")}.` : "")
    + " Fork it to continue.";
}

/** Credential-free mismatch codes suitable for diagnostics and tests. */
export function profileManifestResumeMismatches(
  actual: SessionManifest,
  expected: SessionManifest,
): readonly string[] {
  const mismatches: string[] = [];
  const historicalBinding = actual.inferenceBinding?.version === 1;
  const historicalUpgrade = historicalInferenceBindingMayUpgrade(actual, expected.inferenceBinding);
  const inferenceBindingMatches = historicalBinding
    ? historicalUpgrade
    : inferenceBindingsMatch(actual.inferenceBinding, expected.inferenceBinding);
  const providerMatches = historicalBinding
    ? historicalUpgrade && actual.inferenceBinding?.providerId === expected.providerId
    : actual.providerId === expected.providerId;
  if (!providerMatches) mismatches.push("provider");
  if (actual.model !== expected.model) mismatches.push("model");
  if (actual.workspaceId !== expected.workspaceId) mismatches.push("workspace");
  if (!browserCapabilityTiersMatch(actual.capabilityTier, expected.capabilityTier)) mismatches.push("capability-tier");
  if (actual.securityPosture !== expected.securityPosture) mismatches.push("security-posture");
  if ((actual.turnContext ?? "disabled") !== (expected.turnContext ?? "disabled")) mismatches.push("turn-context");
  if (!contextPoliciesMatch(actual.contextPolicy, expected.contextPolicy)) mismatches.push("context-policy");
  if (actual.toolManifestDigest !== expected.toolManifestDigest) mismatches.push("tool-manifest");
  if (!inferenceBindingMatches) mismatches.push("inference-binding");
  if (!profileBindingsMatch(actual.profile, expected.profile)) mismatches.push("profile-binding");
  return Object.freeze(mismatches);
}

function profileBindingsMatch(
  actual: SessionProfileBinding | undefined,
  expected: SessionProfileBinding | undefined,
): boolean {
  if (!actual || !expected) return actual === expected;
  if (
    actual.version !== expected.version
    || actual.profileId !== expected.profileId
    || actual.skillSetDigest !== expected.skillSetDigest
  ) return false;
  /*
   * Deliberately not `profileRevision`, `themeId` or `themeDigest`.
   *
   * A revision digest moves for every edit a profile can receive, and two of
   * the things it covers — the interface theme and the profile's own name —
   * never reach a turn. Comparing them made a saved theme change equivalent to
   * a changed pin: measured on this build, one theme swap and "Save new
   * revision" left the profile reporting that it "had no compatible
   * conversation", minting an empty one while a finished conversation sat one
   * row away with "Fork to continue" as its only forward action. What a resumed
   * turn is actually governed by — profile identity, the resolved skill set,
   * and every boundary below — is compared here and still refuses.
   */
  if (actual.version === 1 || expected.version === 1) return actual.version === expected.version;
  return JSON.stringify(actual.workspaceBinding) === JSON.stringify(expected.workspaceBinding)
    /*
     * The boundary each pin enforces, not the word it stored.
     *
     * `workspace` was withdrawn as a memory scope: every reader narrows on the
     * pinned profile ID, so it always behaved as `profile`, and new pins resolve
     * it to that. Comparing the raw field therefore rejected every conversation
     * pinned before the withdrawal — the shipped Research profile pinned
     * `workspace` — against an identical revision, so selecting that profile
     * found no resumable conversation and silently started an empty one. Two
     * pins that enforce the same boundary are the same boundary.
     */
    && enforcedMemoryScope(actual.memoryScope) === enforcedMemoryScope(expected.memoryScope)
    && actual.approvalMode === expected.approvalMode;
}

function browserCapabilityTiersMatch(
  actual: SessionManifest["capabilityTier"],
  expected: SessionManifest["capabilityTier"],
): boolean {
  if (actual === expected) return true;
  const actualIsBrowser = actual === "web-baseline" || actual === "web-enhanced";
  const expectedIsBrowser = expected === "web-baseline" || expected === "web-enhanced";
  return actualIsBrowser && expectedIsBrowser;
}

function contextPoliciesMatch(
  actual: SessionManifest["contextPolicy"],
  expected: SessionManifest["contextPolicy"],
): boolean {
  if (!actual || !expected) return actual === expected;
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function comparePointersNewestFirst(
  left: ProfileActiveConversationPointer,
  right: ProfileActiveConversationPointer,
): number {
  return right.generation - left.generation
    || right.recordedAt.localeCompare(left.recordedAt)
    || right.eventId.localeCompare(left.eventId)
    || right.hostSessionId.localeCompare(left.hostSessionId);
}

function plainRecord(value: JsonValue): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function boundedIdentifier(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && !/[\u0000-\u001F\u007F]/u.test(value);
}

function assertProfileId(value: string): void {
  if (!boundedIdentifier(value)) throw new TypeError("Profile ID is invalid.");
}

function assertSessionId(value: string): void {
  if (!boundedIdentifier(value)) throw new TypeError("Session ID is invalid.");
}
