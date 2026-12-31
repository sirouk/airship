import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AgentSignal } from "../../core/agent";
import type { BrowserInferenceFabric, ActivatedInferenceRoute } from "../../inference/fabric";
import { Icon } from "../icons";
import {
  audioOperation, audioRoute, encoding, hearLocally, language, loadSpeech, localSpeech, playReply, recordSpeech,
  spokenAnswer, toolCue, type SpeechInput,
} from "./voice-media";

const hasWhisper = import.meta.env.VITE_AIRSHIP_SPEECH_PACK === "true";
type Phase = "idle" | "loading" | "starting" | "recording" | "transcribing" | "waiting" | "tools" | "playing";
export type VoiceTurn = {
  observe(signal: AgentSignal): void;
  restored(error: unknown, text: string, revision: number): void;
  answer(text: string): void;
};
type VoiceProps = {
  fabric?: BrowserInferenceFabric;
  call: boolean;
  pin?: ActivatedInferenceRoute["pin"];
  draft: string;
  blocked: boolean;
  busy: boolean;
  approval: boolean;
  policy: string;
  revision: { current: number };
  send(text: string | undefined, turn: VoiceTurn): Promise<boolean>;
  onText(text: string): void;
  onClose(): void;
  onConnect(): void;
};

function voiceForDevice() {
  const voices = window.speechSynthesis?.getVoices().filter(v => v.localService) ?? [];
  return voices.find(v => v.lang === navigator.language)
    ?? voices.find(v => v.lang.split("-")[0] === navigator.language.split("-")[0])
    ?? voices.find(v => v.default) ?? voices[0];
}

export function VoicePanel(props: VoiceProps) {
  const { call, fabric, pin, onClose, onConnect } = props;
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState<{ text: string; revision: number }>();
  const [source, setSource] = useState<SpeechInput>("device");
  const [remoteVoice, setRemoteVoice] = useState(false);
  const [voice, setVoice] = useState(voiceForDevice);
  const [pack, setPack] = useState<"ready" | "downloadable" | "downloading">("ready");
  const active = useRef<AbortController>();
  const capture = useRef<AbortController>();
  const finish = useRef<() => void>();
  const playback = useRef<AbortController>();
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement>();
  const latest = useRef(props);
  latest.current = props;

  const Speech = localSpeech();
  const device = source === "device";
  const whisper = source === "whisper";
  const noTranscript = device && hasWhisper
    ? "No transcript. Try Whisper for English on this device."
    : "No speech heard. Try again.";
  const input = device || whisper ? undefined : audioRoute(fabric, source);
  const xai = audioRoute(fabric, "xai");
  const output = remoteVoice ? xai : voice;
  const live = phase !== "idle";
  const unchanged = retry && retry.text === props.draft && retry.revision === props.revision.current;
  const blocked = props.blocked || Boolean(props.draft && !unchanged);
  const supported = device ? Boolean(Speech && pack === "ready") : Boolean((whisper || input) && encoding());
  const routeName = source === "openai" ? "OpenAI" : "Grok";

  const end = (reason = "") => {
    active.current?.abort();
    active.current = undefined;
    finish.current = undefined;
    setPhase("idle");
    setNotice(reason);
  };
  useEffect(() => {
    const refresh = () => setVoice(voiceForDevice());
    const synth = window.speechSynthesis;
    synth?.addEventListener("voiceschanged", refresh);
    refresh();
    return () => { synth?.removeEventListener("voiceschanged", refresh); };
  }, []);

  // The panel loads asynchronously. Enter it only if the opener still owns focus.
  useLayoutEffect(() => {
    const trigger = document.activeElement;
    if (trigger instanceof HTMLElement && trigger.matches(".voice-toggle")) {
      opener.current = trigger;
      panel.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, []);

  // Do not let an old recognition callback dispatch into a newly selected route.
  useLayoutEffect(() => {
    const hidden = () => { if (document.hidden) end("Paused while this tab was hidden."); };
    const leave = () => end();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
      active.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    setRetry(undefined);
    if (active.current) end("Voice settings changed. Start again to continue.");
  }, [pin?.connection.id, pin?.connection.generation, pin?.provider.id, pin?.provider.revision, pin?.model.id, props.policy,
    input?.connectionId, input?.generation, remoteVoice && xai?.connectionId, remoteVoice && xai?.generation]);
  useLayoutEffect(() => {
    if (retry && (!unchanged || blocked || props.busy)) setRetry(undefined);
    if (!active.current) return;
    if ((call && blocked) || (props.busy && ["loading", "starting", "recording", "transcribing"].includes(phase))) {
      end("Voice paused. Check the conversation before restarting.");
    }
  }, [call, blocked, props.busy, phase, retry, unchanged]);

  async function install() {
    if (!Speech?.install) return;
    setPack("downloading");
    try {
      const installed = await Speech.install(language());
      setPack(installed ? "ready" : "downloadable");
      setNotice(installed ? "" : "The language download did not finish.");
    } catch { setPack("downloadable"); setNotice("Could not install local speech. Check browser language settings."); }
  }

  async function begin() {
    if (active.current || !supported || document.hidden || (call && (!output || !pin || blocked || props.busy))) return;
    setNotice("");
    const run = new AbortController();
    active.current = run;
    const { signal } = run;
    const current = () => !signal.aborted && active.current === run && !document.hidden;
    let audio: AudioContext | undefined;
    let stage = "Microphone";
    try {
      if (call) {
        audio = new AudioContext();
        signal.addEventListener("abort", () => {
          capture.current?.abort();
          playback.current?.abort();
          void audio?.close().catch(() => {});
        }, { once: true });
        setPhase("starting");
        await audioOperation(audio.resume(), signal);
      }
      let recorder: Parameters<typeof recordSpeech>[0] | undefined = input;
      async function listenOnce() {
        // A restored transcript doesn't need to reload Whisper before sending.
        if (whisper && !recorder) {
          stage = "On-device English speech";
          setPhase("loading");
          recorder = await loadSpeech(signal);
          if (!current()) return "";
        }
        stage = "Microphone";
        const listen = new AbortController();
        capture.current = listen;
        const abandon = () => listen.abort();
        signal.addEventListener("abort", abandon, { once: true });
        const timer = setTimeout(() => { if (current()) end("Listening timed out. Try again."); }, 90_000);
        try {
          setPhase(device ? "recording" : "starting");
          return device
            ? await hearLocally(listen.signal)
            : await recordSpeech(recorder!, listen.signal, audio, stop => {
                finish.current = stop;
                setPhase("recording");
              }, () => { stage = "Transcription"; setPhase("transcribing"); });
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", abandon);
          listen.abort();
          if (capture.current === listen) {
            finish.current = undefined;
            capture.current = undefined;
          }
        }
      }
      let pending = retry;
      while (current()) {
        const attempt = pending;
        pending = undefined;
        const words = attempt ? attempt.text : await listenOnce();
        if (!current()) return;
        if (!words) return end(noTranscript);
        if (!call || words.startsWith("/")) {
          latest.current.onText(words);
          return end(call ? "Commands go into the draft for your review." : "");
        }
        const { busy, blocked, draft, revision } = latest.current;
        if (busy || blocked || (attempt ? draft !== words || revision.current !== attempt.revision : draft)) {
          return end("Conversation changed. Nothing was sent.");
        }
        stage = "Agent request";
        setPhase("waiting");
        let cued = false;
        const sentRevision = revision.current;
        let steps = 0;
        let setupOnly = true;
        let playing: Promise<void> | undefined;
        // Start as soon as the journal commits the answer. The next utterance
        // must still wait for both playback and the composer to be released.
        async function speak(reply: string) {
          const spoken = spokenAnswer(reply);
          if (!spoken) return end("The response has no spoken text. See the conversation.");
          setPhase("playing");
          const player = new AbortController();
          playback.current = player;
          const watchdog = setTimeout(() => { if (current()) end("Playback timed out. The reply is in chat."); }, 150_000);
          try {
            await playReply(spoken, output!, audio!, player.signal);
          } catch {
            if (current() && !player.signal.aborted) end("Could not play the reply. Read it in chat.");
          } finally {
            clearTimeout(watchdog);
            if (playback.current === player) playback.current = undefined;
            if (current()) setPhase("waiting");
          }
        }
        // Retrying consumes the restored draft through normal composer admission.
        const admitted = await latest.current.send(attempt ? undefined : words, {
          observe(signal) {
            if (!current() || signal.type === "status") return;
            if (signal.type !== "durable") { setupOnly = false; return; }
            for (const event of signal.events) {
              if (event.type === "inference.started") steps++;
              else if (!["turn.requested", "turn.context.selected", "turn.failed", "nodecode.session.runtime.selected"].includes(event.type)) {
                setupOnly = false;
              }
              if (event.type === "tool.requested" && !cued) {
                cued = true;
                setPhase("tools");
                if (audio) toolCue(audio);
              }
            }
          },
          restored(error, text, revision) {
            if (!current() || !setupOnly || steps !== 1 || text !== words.trim()
              || !(error instanceof Error && "code" in error && error.code === "setup-interrupted")) return;
            end();
            setRetry({ text, revision });
          },
          answer(text) { if (current()) playing ??= speak(text); },
        });
        if (!current()) return;
        if (!admitted) {
          if (!attempt && latest.current.revision.current === sentRevision && !latest.current.blocked) latest.current.onText(words);
          return end("Voice stopped before submission. Check the draft.");
        }
        if (!playing) return end("Voice stopped. Review the last turn before trying again.");
        await playing;
      }
    } catch (error) {
      // Some engines expose the static availability probe without a working
      // implementation. Only negotiate a download after a deliberate start.
      if (current() && device && error instanceof Error && error.message === "language-not-supported" && Speech?.install) {
        setPack("downloadable");
        return end();
      }
      if (current()) end(error instanceof Error && error.message === "no-speech"
        ? noTranscript
        : stage + " unavailable. " + (stage === "Microphone" ? "Check permission and language support."
          : stage === "On-device English speech" ? "Check the model download and try again." : "Check the conversation and your provider."));
    }
  }

  const status = {
    idle: "", loading: "Loading local speech…", recording: "Listening…", starting: "Starting microphone…", transcribing: "Transcribing…",
    waiting: "Waiting for reply…", tools: props.approval ? "Approval needed" : "Using tools…",
    playing: "Speaking…",
  }[phase];
  const needsConnection = !device && !whisper && !input;
  const packNeeded = device && pack === "downloadable" && Speech?.install;
  const close = () => { end(); onClose(); if (call) opener.current?.focus({ preventScroll: true }); };
  return <section ref={panel} class="voice-panel" aria-label={call ? "Voice conversation" : "Dictation"} onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); close(); }
  }}>
    {call && !pin ? <>
      <span role="status">Voice needs a chat model.</span>
      <div class="voice-actions">
        <button type="button" class="primary" onClick={onConnect}>Connect a model</button>
        <button type="button" class="quiet" onClick={close}>Close</button>
      </div>
    </> : live ? <>
      <div class="voice-actions voice-live">
        <span role="status"><Icon name={call ? "waveform" : "mic"} size={18} /> {status}</span>
        {phase === "playing" ? <button type="button" class="quiet" onClick={() => playback.current?.abort()}>Interrupt</button> : null}
        {phase === "recording" && !device ? <button type="button" class="quiet" onClick={() => finish.current?.()}>
          {call ? "Send now" : "Transcribe"}</button> : null}
        <button type="button" class="quiet" onClick={close}>{call ? "End voice" : "Cancel"}</button>
      </div>

    </> : <>
      <div class="voice-options">
        <div role="group" class="voice-input" aria-label="Speech input">
          {(["device", "whisper", "openai", "xai"] as const).map(option =>
            option === "whisper" && !hasWhisper ? null :
            <button type="button" key={option} aria-pressed={option === source}
              onClick={() => { setSource(option); setNotice(""); }}>
              {option === "device" ? "On device" : option === "whisper" ? "Whisper" : option === "openai" ? "OpenAI" : "Grok"}
            </button>)}
        </div>
        {call && <div role="group" class="voice-input" aria-label="Spoken replies">
          <button type="button" aria-pressed={!remoteVoice} onClick={() => setRemoteVoice(false)}>Device voice</button>
          {xai ? <button type="button" aria-pressed={remoteVoice} onClick={() => setRemoteVoice(true)}>Grok · Eve</button>
            : <button type="button" onClick={onConnect}>Connect Grok voice</button>}
        </div>}
      </div>
      <div class="voice-confirm">
        <div role="status">
          {notice && <div>{notice}</div>}
          {device
            ? packNeeded ? "Download the browser language pack for local recognition."
            : pack === "downloading" ? "Downloading speech…"
            : !supported ? "Device recognition unavailable. Choose another speech input."
            : !call ? "On-device draft · review before sending" : ""
            : !encoding() ? "Recording is unavailable in this browser."
            : whisper ? "English · local model · 68 MB before caching."
            : "Sends audio to " + routeName + " over TLS. Billed separately."}
          {call && pin && <div>{props.draft && !unchanged ? "Send the draft or clear it to resume voice."
            : props.blocked ? "Finish queued messages and pending changes before calling."
            : !output ? "Choose an available voice or connect Grok."
            : unchanged ? "Setup interrupted. Retry sends this draft to " + pin.provider.label + " · " + pin.model.label + " and resumes voice."
            : "Auto-sends text to " + pin.provider.label + " · " + pin.model.label + ". AI voice · " + props.policy + "."}</div>}
          {call && remoteVoice && <div>Final reply text goes to Grok over TLS for billed speech, outside chat encryption.</div>}
        </div>
        <div class="voice-actions">
          {needsConnection ? <button type="button" class="quiet" onClick={onConnect}>Connect {routeName}</button>
            : packNeeded ? <button type="button" class="quiet" onClick={() => void install()}>Install {navigator.language} speech</button>
            : <button type="button" class="primary" onClick={() => void begin()}
              disabled={!supported || (call && (!output || props.busy || blocked || !window.AudioContext))}>
              {call ? unchanged ? "Retry voice" : "Start voice" : "Speak"}</button>}
          <button type="button" class="quiet" onClick={close}>Close</button>
        </div>
      </div>
    </>}
  </section>;
}
