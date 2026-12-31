import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { managedProfileRevisions, type ProfileCatalog } from "../profiles/catalog";
import type { ProfileCatalogStore } from "../profiles/persistence";
import {
  enforcedMemoryScope, resolveProfileSilo, resolveProfileWebBodies, resolveProfileWebEgress,
  resolveSkillDecisions, type ProfileRevision, type ResolvedSkillDecision, type ThemeManifest,
} from "../profiles/domain";
import { parseReasoningVisibility } from "./chat/reasoning-visibility";
import { parsePresentationDensity } from "./density";
import { Icon } from "./icons";
import { MenuSelect } from "./menu-select";
import { contextActions } from "./context-actions";
import { approvalModeDescription, approvalModeLabel, useBeforeUnloadGuard, type PreferenceOverrides } from "./platform-shell";
import { PROFILE_BOUNDARY_NOTE, PROFILE_DRAFT_DISCARD_PROMPT, PROFILE_MEMORY_SCOPE_LABELS } from "./profiles-governance";
import { profileBadgeStyle, profileMonogram, profileThemeFor, ProfileThemeSwatch, themePresentationSummary } from "./profile-theme-swatch";
import { RouteHeader } from "./route-header";
import type { ProfileSwitchFailure } from "./skills-manager-view";
import "./profile-manager-view.css";

export type ProfileEditorDraft = {
  profileId: string;
  name: string;
  description: string;
  systemPrompt: string;
  themeId: string;
  workspaceBinding: "active-workspace" | "workspace-id";
  workspaceId: string;
  memoryScope: "session" | "profile" | "workspace";
  approvalMode: "ask-first" | "auto-approve" | "full-access";
  webEgress: "node-first" | "browser-only";
  webBodies: "any" | "text-only";
  reasoningVisibility: "collapsed" | "expanded";
  density: "minimal" | "balanced" | "instrumented";
};

export function ProfileManagerView({
  catalog,
  catalogDurability,
  activeProfileId,
  onActivate,
  onSave,
  onFork,
  onDelete,
  draftState,
  selectedProfileId,
  preferences,
  applyThemeWithPreferences,
}: {
  catalog: ProfileCatalog;
  catalogDurability: ProfileCatalogStore["durability"];
  activeProfileId: string;
  /**
   * Switches to this profile, and answers whether it actually became active.
   *
   * The outcome is the contract, not the absence of a rejection: the App-level
   * wrapper deliberately converts a refusal into the exact message this route
   * must render beside its initiating control.
   */
  onActivate: (profileId: string) => Promise<ProfileSwitchFailure>;
  onSave: (draft: ProfileEditorDraft) => Promise<ProfileRevision>;
  onFork: (profile: ProfileRevision) => Promise<ProfileRevision>;
  onDelete: (profileId: string, replacementProfileId?: string) => Promise<void>;
  draftState: { current: boolean };
  selectedProfileId?: string;
  /**
   * The user's global display preferences. A theme preview writes the same
   * `<html>` attributes these own, so this view has to be able to put them
   * back in the same call; it never changes them.
   */
  preferences: PreferenceOverrides;
  applyThemeWithPreferences(theme: ThemeManifest, preferences: PreferenceOverrides): void;
}) {
  const profiles = useMemo(() => managedProfileRevisions(catalog), [catalog]);
  // The parent keys this screen by scope. Catalog refreshes must not reselect
  // the initial profile over a card the user is already editing.
  const [selectedId, setSelectedId] = useState(selectedProfileId ?? activeProfileId);
  const selected = profiles.find((profile) => profile.profileId === selectedId) ?? profiles[0]!;
  const [draft, setDraft] = useState<ProfileEditorDraft>(() => profileDraftForEditor(selected));
  const themeChoice = catalog.themes.find((theme) => theme.themeId === draft.themeId);
  const [status, setStatus] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [previewThemeId, setPreviewThemeId] = useState<string>();
  const [replacementProfileId, setReplacementProfileId] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(profileDraftForEditor(selected));
  useBeforeUnloadGuard(dirty || busy);
  draftState.current = dirty;

  // A passive effect can overwrite the first input after a quick card switch.
  // Install the matching revision before the new selection becomes interactive.
  useLayoutEffect(() => {
    setDraft(profileDraftForEditor(selected));
    setReplacementProfileId("");
  }, [selected.revision]);

  useEffect(() => {
    if (!profiles.some((profile) => profile.profileId === selectedId)) setSelectedId(profiles[0]?.profileId ?? "");
  }, [catalog.archivedProfileIds, profiles, selectedId]);

  /*
   * The undo for a preview, and only for leaving the route.
   *
   * Keyed on `previewThemeId` this was not a cleanup at all: choosing a second
   * theme re-ran it, so the first preview was reverted to the saved theme the
   * instant the second was applied. It restores the *active* profile's theme
   * rather than the selected one — the selected profile is whatever row the
   * editor happens to be showing, which may not be the profile the rest of the
   * cockpit is running on. The inputs are read from a ref so the effect can
   * have an empty dependency list and still restore current values.
   */
  const previewRestore = useRef<Readonly<{
    previewing: boolean;
    theme?: ThemeManifest;
    preferences: PreferenceOverrides;
  }>>();
  previewRestore.current = {
    previewing: Boolean(previewThemeId),
    theme: catalog.themes.find((theme) => theme.themeId === (
      profiles.find((profile) => profile.profileId === activeProfileId)?.theme.themeId ?? selected.theme.themeId
    )),
    preferences,
  };
  useEffect(() => () => {
    const restore = previewRestore.current;
    if (restore?.previewing && restore.theme) applyThemeWithPreferences(restore.theme, restore.preferences);
  }, []);

  async function save() {
    setBusy(true);
    setStatus(undefined);
    try {
      const revision = await onSave(draft);
      setDraft(profileDraftForEditor(revision));
      setStatus(catalogDurability === "encrypted-vault"
        ? "Revision saved to the encrypted Vault. Existing sessions remain pinned."
        : "Revision saved in page memory. Existing sessions remain pinned.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function canLeaveDraft() {
    return !dirty || window.confirm(PROFILE_DRAFT_DISCARD_PROMPT);
  }

  function editProfile(id: string) {
    if (canLeaveDraft()) {
      setStatus(undefined);
      setSelectedId(id);
    }
  }

  async function fork(source = selected) {
    if (!canLeaveDraft()) return;
    setBusy(true);
    setStatus(undefined);
    try {
      const profile = await onFork(source);
      setSelectedId(profile.profileId);
      setDraft(profileDraftForEditor(profile));
      setStatus(catalogDurability === "encrypted-vault"
        ? "Independent profile fork saved to the encrypted Vault."
        : "Independent profile fork created in page memory.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function archive() {
    if (profiles.length <= 1) return;
    const isActive = selected.profileId === activeProfileId;
    if (isActive && !replacementProfileId) {
      setStatus("Choose the profile that should become active before removing this one from new work.");
      return;
    }
    if (!window.confirm(`Remove ${selected.name} from the profile manager? Existing conversations and receipts will remain pinned and inspectable.`)) return;
    setBusy(true);
    setStatus(undefined);
    try {
      await onDelete(selected.profileId, isActive ? replacementProfileId : undefined);
      const next = profiles.find((profile) => profile.profileId !== selected.profileId && profile.profileId === replacementProfileId)
        ?? profiles.find((profile) => profile.profileId !== selected.profileId);
      if (next) setSelectedId(next.profileId);
      setStatus("Removed from new work. Existing conversations remain inspectable and resumable through their pinned immutable profile revision.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  /*
   * Activation is the one profile mutation this editor used to fire and forget.
   * Every other outcome here lands in `status`; a `void onActivate(…)` left a
   * refused switch to be inferred from the route not changing. Same shape as
   * `save`/`fork`/`archive`, including `busy` — a switch in flight must not
   * accept a second one.
   *
   * A refusal carries the same exact message as the global runtime report. The
   * local alert is the authority on touch layouts where that global line is
   * hidden or truncated.
   */
  async function activate(id = selected.profileId) {
    setBusy(true);
    setStatus(undefined);
    try {
      const failure = await onActivate(id);
      if (failure) setStatus(failure);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="work-view">
      <div class="management-layout">
        <div class="profile-catalog panel">
          <div class="panel-heading">
            <strong>Choose an agent</strong>
            <RouteHeader routeId="profiles" title="Profiles" titleVisible={false} eyebrow="Agents" density="tool" description="Each profile has its own conversations, instructions, and theme. Fork one to create a new agent." />
            <button class="small-button" type="button" onClick={() => void fork()} disabled={busy}><Icon name="plus" size={14} /> Fork</button>
          </div>
          <div class="profile-card-list">
            {profiles.map((profile) => (
              <button key={profile.profileId} class={profile.profileId === selected.profileId ? "profile-card active" : "profile-card"} type="button"
                aria-pressed={profile.profileId === selected.profileId}
                onClick={() => editProfile(profile.profileId)}
                {...contextActions(() => [
                  { label: "Edit profile", run: () => editProfile(profile.profileId), disabled: busy },
                  { label: "Switch to this profile", run: () => activate(profile.profileId), disabled: busy || dirty || profile.profileId === activeProfileId },
                  { label: "Fork profile", run: () => fork(profile), disabled: busy },
                ], profile.revision)}>
                <span class="profile-monogram" style={profileBadgeStyle(profileThemeFor(catalog, profile.profileId))}>{profileMonogram(profile.name)}</span>
                {/* The catalog clamps a long name to three lines so one profile
                    cannot set the height of the whole row; the title is how the
                    rest of it is recovered without selecting the card. */}
                <span><strong title={profile.name}>{profile.name}</strong><small>{profile.description}</small></span>
                {profile.profileId === activeProfileId ? <em>active</em> : null}
              </button>
            ))}
          </div>
        </div>
        <div class="profile-editor panel">
          <div class="panel-heading"><strong>Editing {selected.name}</strong><small>{dirty ? "Unsaved changes" : catalogDurability === "encrypted-vault" ? "Encrypted Vault" : "Page memory"}</small></div>
          <div class="profile-form">
            <div class="profile-form-row">
              <label><span>Name</span><input value={draft.name} maxLength={120} onInput={(event) => setDraft({ ...draft, name: event.currentTarget.value })} /></label>
              <label><span>Role</span><input value={draft.description} maxLength={4096} onInput={(event) => setDraft({ ...draft, description: event.currentTarget.value })} /></label>
            </div>
            {/*
             * Instructions speak before they are opened.
             *
             * A closed disclosure with a character count answered "how long"
             * and concealed "what" — the profile's whole personality hid behind
             * one tap. The prompt previews through a fade and expands the same
             * disclosure on click, so the read happens in place; the editor
             * still lives one tap away inside the panel the summary names.
             */}
            <details class="profile-editor-disclosure">
              <summary>
                <span>System instructions</span>
                <small>{draft.systemPrompt.length.toLocaleString()} characters</small>
                {/* Two clamped lines with an ellipsis: enough of the prompt to
                    recognise the personality, never enough to mistake this for
                    the editor. The disclosure it previews folds away the moment
                    it opens (`.profile-editor-disclosure[open]` hides it). */}
                <span class="profile-prompt-preview" aria-hidden="true">{draft.systemPrompt.trim() || "No instructions set"}</span>
              </summary>
              <label><span>Prompt</span><textarea rows={7} value={draft.systemPrompt} onInput={(event) => setDraft({ ...draft, systemPrompt: event.currentTarget.value })} /></label>
            </details>
            <details class="profile-editor-disclosure">
              <summary><span>Interface theme</span><small>{themeChoice ? <><ProfileThemeSwatch theme={themeChoice} />{themeChoice.name}</> : "Selected theme"}</small></summary>
              <div class="theme-manager">
                <div><span class="field-label">Theme library</span><small>Choose a theme to preview it.</small></div>
                <div class="theme-options">
                {catalog.themes.map((theme) => (
                  <button
                    key={theme.themeId}
                    class={draft.themeId === theme.themeId ? "theme-option active" : "theme-option"}
                    type="button"
                    aria-pressed={draft.themeId === theme.themeId}
                    onClick={() => { setDraft({ ...draft, themeId: theme.themeId }); setPreviewThemeId(theme.themeId); applyThemeWithPreferences(theme, preferences); }}
                  >
                    <ProfileThemeSwatch theme={theme} />
                    {/* The presentation line, because the manifest's typography
                        and layout are render inputs again: the option has to
                        name the difference activation will produce, not only
                        the colours the swatch already shows. */}
                    <span><strong>{theme.name}</strong><small>{theme.description}</small><small>{themePresentationSummary(theme)}</small></span>
                  </button>
                ))}
                </div>
              </div>
            </details>
            <details class="profile-editor-disclosure" open>
              <summary><span>Profile boundaries</span><small>{PROFILE_MEMORY_SCOPE_LABELS[enforcedMemoryScope(draft.memoryScope)]} · {approvalModeLabel(draft.approvalMode)}</small></summary>
              <div class="profile-boundary-grid">
                <label><span>Workspace</span><MenuSelect ariaLabel="Profile workspace binding" value={draft.workspaceBinding} options={[
                  { value: "active-workspace", label: "Current workspace", description: "Follow the workspace chosen by this runtime" },
                  { value: "workspace-id", label: "Exact workspace", description: "Only start on one pinned workspace ID" },
                ]} onChange={(workspaceBinding) => setDraft({ ...draft, workspaceBinding: workspaceBinding as ProfileEditorDraft["workspaceBinding"] })} /></label>
                {/* Two values, because there were only ever two boundaries.
                    "Shared workspace" named a widening no reader implements —
                    every memory read narrows on the pinned profile ID — so
                    offering it sold a silo change that never happened. The
                    draft arrives through `enforcedMemoryScope`, which reads a
                    stored `workspace` as the `profile` it always behaved as, so
                    an existing profile still selects a real option. */}
                <label><span>Memory priority</span><MenuSelect ariaLabel="Profile memory scope" value={draft.memoryScope} options={[
                  { value: "session", label: "This conversation" },
                  { value: "profile", label: "This profile" },
                ]} onChange={(memoryScope) => setDraft({ ...draft, memoryScope: memoryScope as ProfileEditorDraft["memoryScope"] })} /></label>
                <label><span>Action approvals</span><MenuSelect ariaLabel="Profile approval policy" value={draft.approvalMode} options={[
                  { value: "ask-first", label: "Ask First", description: approvalModeDescription("ask-first") },
                  { value: "auto-approve", label: "Auto Approve", description: approvalModeDescription("auto-approve") },
                  { value: "full-access", label: "Full Access", description: approvalModeDescription("full-access") },
                ]} onChange={(approvalMode) => setDraft({ ...draft, approvalMode: approvalMode as ProfileEditorDraft["approvalMode"] })} /></label>
                <label><span>Web requests</span><MenuSelect ariaLabel="Profile web egress" value={draft.webEgress} options={[
                  { value: "node-first", label: "Client Node first", description: "Use the shipped Node http/https relay, then browser-direct as fallback" },
                  { value: "browser-only", label: "Browser only", description: "Opt out of Node egress; cross-origin reads remain subject to CORS" },
                ]} onChange={(webEgress) => setDraft({ ...draft, webEgress: webEgress as ProfileEditorDraft["webEgress"] })} /></label>
                {/*
                  What a fetch is allowed to bring back. Wide open is the
                  default and the point: the agent asked for the address, so
                  the agent judges the answer. The narrow setting is here for a
                  profile that wants nothing but text crossing the boundary.
                */}
                <label><span>Web responses</span><MenuSelect ariaLabel="Profile web bodies" value={draft.webBodies} options={[
                  { value: "any", label: "Any format", description: "Text arrives as text; anything else is saved to the workspace for the agent to handle" },
                  { value: "text-only", label: "Text only", description: "Refuse a response whose bytes are not text, and never save a download" },
                ]} onChange={(webBodies) => setDraft({ ...draft, webBodies: webBodies as ProfileEditorDraft["webBodies"] })} /></label>
                {/*
                  The Profile's presentation density: how much chatter the app
                  renders around the work. Minimal keeps the work, the tools,
                  and the answer; Balanced restores run metadata, counters,
                  and suggestions where they are relevant; Instrumented adds
                  every digest, receipt, and diagnostic to the surface. It is
                  display-only — the same work runs, the same records land —
                  and it saves with the profile revision, Profile-local beside
                  the global Preferences.
                */}
                <label><span>Presentation</span><MenuSelect ariaLabel="Profile presentation density" value={draft.density} options={[
                  { value: "minimal", label: "Minimal", description: "The work and the answer; everything else one action away" },
                  { value: "balanced", label: "Balanced", description: "Run metadata, counters, and suggestions where they are relevant" },
                  { value: "instrumented", label: "Instrumented", description: "Every digest, receipt, and diagnostic on the surface" },
                ]} onChange={(density) => setDraft({ ...draft, density: density as ProfileEditorDraft["density"] })} /></label>
                {/*
                  Display-only, like every entry in this row's class: the choice
                  changes how deeply a turn's reasoning begins expanded and
                  nothing else — never what runs, what is stored, or what the
                  audit sees.
                */}
                <label><span>Reasoning</span><MenuSelect ariaLabel="Profile reasoning display" value={draft.reasoningVisibility} options={[
                  { value: "collapsed", label: "Summary", description: "A headline line; the full reasoning opens on demand" },
                  { value: "expanded", label: "Show by default", description: "The full provider-exposed reasoning starts open" },
                ]} onChange={(reasoningVisibility) => setDraft({ ...draft, reasoningVisibility: reasoningVisibility as ProfileEditorDraft["reasoningVisibility"] })} /></label>

                {draft.workspaceBinding === "workspace-id" ? <label><span>Workspace ID</span><input value={draft.workspaceId} maxLength={512} placeholder="vault+gdrive://…" onInput={(event) => setDraft({ ...draft, workspaceId: event.currentTarget.value })} /></label> : null}
              </div>
              <p class="profile-boundary-note">{PROFILE_BOUNDARY_NOTE}</p>
            </details>
            <details class="profile-editor-disclosure">
              <summary><span>Saved revision</span><small>{selected.revision.slice(-10)}</small></summary>
              <div class="revision-strip">
                <span title={`${selected.providerId} · ${selected.model}`}><small>Runtime</small>{selected.providerId} · {selected.model}</span>
                <span><small>Skills</small>{effectiveSkillIds(selected, catalog).length}</span>
                <span><small>Parent</small>{selected.parentRevision?.slice(-8) ?? "origin"}</span>
              </div>
            </details>
            <div class="profile-actions">
              <button class="small-button" type="button" onClick={() => void save()} disabled={busy}>Save new revision</button>
              <button class="primary-link button-link" type="button" onClick={() => void activate()} disabled={busy || dirty} aria-describedby="profile-apply-note" title={dirty ? "Save this revision before applying it." : undefined}>
                {selected.profileId === activeProfileId ? "Apply and open chat" : "Switch to this profile"}
              </button>
              {/*
                * Cancelling a preview undoes the preview — nothing else. The
                * button used to replace the whole draft with the saved
                * revision, silently discarding every unsaved name, role,
                * instruction and boundary the editor was holding, without
                * confirmation. Only the previewed theme field goes back.
                */}
              {previewThemeId ? <button class="small-button" type="button" onClick={() => { const theme = previewRestore.current?.theme; if (theme) applyThemeWithPreferences(theme, preferences); setDraft((current) => ({ ...current, themeId: selected.theme.themeId })); setPreviewThemeId(undefined); }}>Cancel preview</button> : null}
              {/*
                * `save()` deliberately leaves the preview armed — the paint
                * bookkeeping and its unmount restore both depend on the flag —
                * so this claim has to be about the theme rather than about the
                * flag. Unconditional, it sat beside "Revision saved to the
                * encrypted Vault" calling the saved theme unsaved, and a reader
                * who believed it pressed "Cancel preview" on a theme it had
                * just kept.
                */}
              {previewThemeId ? <span>{previewThemeId === selected.theme.themeId ? "Previewing this profile's saved theme" : "Previewing — not saved"}</span> : null}
              <span id="profile-apply-note">Applying or switching profiles stops all running turns.</span>
              {status ? <span role="status" aria-live="polite">{status}</span> : null}
            </div>
            <details class="profile-danger-disclosure">
              <summary>Remove profile from new work</summary>
              <div class="profile-archive-zone">
                <div><strong>Immutable history stays available</strong><p>Existing conversations, receipts, audits, and pinned revisions remain inspectable.</p></div>
                {selected.profileId === activeProfileId ? <label><span>Activate replacement first</span><MenuSelect placement="up" ariaLabel="Replacement profile" value={replacementProfileId} options={[{ value: "", label: "Choose replacement" }, ...profiles.filter((profile) => profile.profileId !== selected.profileId).map((profile) => ({ value: profile.profileId, label: profile.name }))]} onChange={setReplacementProfileId} /></label> : null}
                <button class="small-button danger" type="button" disabled={busy || profiles.length <= 1 || (selected.profileId === activeProfileId && !replacementProfileId)} onClick={() => void archive()}>{profiles.length <= 1 ? "Only profile cannot be removed" : "Remove profile"}</button>
              </div>
            </details>
          </div>
        </div>
      </div>
      <details class="callout compact-callout"><summary><Icon name="cloud" /><strong>{catalogDurability === "encrypted-vault" ? "Storage status · encrypted Vault" : "Storage status · page memory"}</strong></summary><p>{catalogDurability === "encrypted-vault" ? "Profile, theme, and skill revisions use the same encrypted conditional-write authority as this active Vault." : "Profile changes last for this page lifetime. Manifests are content-addressed; this view does not claim they are synced."}</p></details>
    </section>
  );
}

function profileDraftForEditor(profile: ProfileRevision): ProfileEditorDraft {
  const silo = resolveProfileSilo(profile);
  return {
    profileId: profile.profileId,
    name: profile.name,
    description: profile.description,
    systemPrompt: profile.systemPrompt,
    themeId: profile.theme.themeId,
    workspaceBinding: silo.workspaceBinding.kind,
    workspaceId: silo.workspaceBinding.kind === "workspace-id" ? silo.workspaceBinding.workspaceId : "",
    // A profile stored under the withdrawn `workspace` scope opens on the value
    // it has always behaved as, so the editor never shows a selection the
    // control no longer offers — and saving migrates the stored revision.
    memoryScope: enforcedMemoryScope(silo.memoryScope),
    approvalMode: silo.approvalMode,
    webEgress: resolveProfileWebEgress(profile),
    webBodies: resolveProfileWebBodies(profile),
    reasoningVisibility: parseReasoningVisibility(profile.presentation?.reasoningVisibility),
    density: parsePresentationDensity(profile.presentation?.density),
  };
}

/**
 * The resolved skill set, in the order the pin composes it.
 *
 * A thin read of `resolveSkillDecisions`, not a second answer: this used to
 * restate the inherit/on/off precedence and sort with `localeCompare`, where
 * `domain.ts` sorts with `asciiCompare` — so under a locale that collates skill
 * IDs differently the count beside "Skills resolved" was derived from an order
 * no manifest is ever composed in.
 */
function effectiveSkillIds(profile: ProfileRevision, catalog: ProfileCatalog): string[] {
  return skillDecisionsFor(profile, catalog)
    .filter((decision) => decision.enabled)
    .map((decision) => decision.skillId);
}

function skillDecisionsFor(profile: ProfileRevision, catalog: ProfileCatalog): readonly ResolvedSkillDecision[] {
  return resolveSkillDecisions({
    skillModes: profile.skillModes,
    skills: catalog.skills,
    globalSkills: catalog.globalSkills,
  });
}
