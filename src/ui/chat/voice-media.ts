import type { BrowserInferenceFabric } from "../../inference/fabric";
import { createModelWorker } from "../../indexing/semantic-browser-provider";

type Remote = "openai" | "xai";
export type SpeechInput = "device" | "whisper" | Remote;

type Recognition = {
  processLocally: boolean;
  lang: string;
  onresult(event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }): void;
  onerror(event: { error: string }): void;
  onend(): void;
  start(): void;
  abort(): void;
};
type Languages = { langs: string[]; processLocally: true };
type LocalSpeech = {
  new (): Recognition;
  install?(options: Languages): Promise<boolean>;
};

export function localSpeech() {
  const browser = window as Window & { SpeechRecognition?: LocalSpeech; webkitSpeechRecognition?: LocalSpeech };
  const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  return Speech && "processLocally" in Speech.prototype ? Speech : undefined;
}

export const language = (): Languages => ({ langs: [navigator.language], processLocally: true });

const services = {
  openai: { base: "https://api.openai.com/v1/", path: "audio/transcriptions", model: "gpt-transcribe" },
  xai: { base: "https://api.x.ai/v1/", path: "stt", model: "grok-voice-transcribe-2.0" },
} as const;

/** The audio consent is per connection generation, not per brand or text model. */
export function audioRoute(fabric: BrowserInferenceFabric | undefined, id: Remote) {
  const found = fabric?.list().find(({ connection, provider }) => provider.id === id
    && provider.baseUrl === services[id].base && connection.authKind === "api-key"
    && connection.authMethodId === id + "-api-key");
  if (!fabric || !found) return;
  const { connection: { id: connectionId, generation } } = found;
  return {
    generation, connectionId, id,
    async request<T>(body: FormData | string, signal: AbortSignal, read: (response: Response) => Promise<T>): Promise<T> {
      const speaking = typeof body === "string";
      if (speaking && id !== "xai") throw new Error("Unsupported audio route.");
      return fabric.connections.useCredential(connectionId, { signal, expectedGeneration: generation }, async (key) => {
        if (key.kind !== "api-key") throw new Error("An audio API key is required.");
        const headers = new Headers({ Authorization: "Bearer " + key.value });
        if (speaking) headers.set("Content-Type", "application/json");
        const service = services[id];
        const response = await fetch(service.base + (speaking ? "tts" : service.path), {
          method: "POST", body, headers, credentials: "omit", cache: "no-store",
          referrerPolicy: "no-referrer", redirect: "error", signal,
        });
        if (!response.ok) throw new Error("Audio request failed.");
        return read(response);
      });
    },
  };
}

type AudioRoute = NonNullable<ReturnType<typeof audioRoute>>;

/** Web Audio startup and decoding have no native cancellation parameter. */
export function audioOperation<T>(operation: Promise<T>, signal: AbortSignal, timeout = 8_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Audio operation timed out.")); }, timeout);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function hearLocally(signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const Speech = localSpeech();
    if (!Speech) throw new Error("Device recognition is unavailable.");
    const speech = new Speech();
    speech.processLocally = true;
    speech.lang = navigator.language;
    speech.onresult = ({ results }) => {
      if (results[0]?.isFinal) resolve(results[0][0]?.transcript.trim() ?? "");
    };
    speech.onerror = (event) => reject(new Error(event.error));
    speech.onend = () => resolve("");
    signal.addEventListener("abort", () => { reject(signal.reason); speech.abort(); }, { once: true });
    signal.throwIfAborted();
    speech.start();
  });
}

/** Ignore isolated taps, then wait through short pauses between words. */
export function speechBoundary() {
  let onset: number | undefined;
  let lastSpeech: number | undefined;
  return (volume: number, now: number) => {
    if (volume > 0.018) {
      onset ??= now;
      if (now - onset >= 120) lastSpeech = now;
    } else {
      onset = undefined;
      if (lastSpeech !== undefined && now - lastSpeech >= 780) return "done";
    }
    if (lastSpeech === undefined && now >= 12_000) return "silent";
    return lastSpeech === undefined ? "waiting" : "talking";
  };
}

export function encoding() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return;
  return ["audio/webm", "audio/mp4"].find(type => MediaRecorder.isTypeSupported(type));
}

/** One worker per explicit call. Never record until its local model is ready. */
export async function loadSpeech(signal: AbortSignal) {
  const worker = createModelWorker("airship-speech");
  signal.addEventListener("abort", () => worker.terminate(), { once: true });
  const next = () => audioOperation(new Promise<unknown>((resolve, reject) => {
    worker.onerror = worker.onmessageerror = () => reject(new Error("Speech worker failed."));
    worker.onmessage = event => resolve(event.data);
  }), signal, 90_000);
  if (await next() !== "ready") throw new Error("Speech model unavailable.");
  return async (clip: Blob) => {
    const decoder = new OfflineAudioContext(1, 16_000, 16_000);
    const audio = await audioOperation(decoder.decodeAudioData(await clip.arrayBuffer()), signal);
    const samples = audio.getChannelData(0).slice();
    signal.throwIfAborted();
    const result = next();
    worker.postMessage(samples, [samples.buffer]);
    const data = await result;
    if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string") {
      throw new Error("Local transcription failed.");
    }
    return data.text;
  };
}

/** A new capture per utterance. The microphone is off during inference and playback. */
export async function recordSpeech(
  route: AudioRoute | ((clip: Blob) => Promise<string>), signal: AbortSignal, context: AudioContext | undefined,
  ready: (finish: () => void) => void, transcribing: () => void,
): Promise<string> {
  const mimeType = encoding();
  if (!mimeType) throw new Error("No recording format available.");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const stop = () => stream.getTracks().forEach((track) => track.stop());
  let listener: MediaStreamAudioSourceNode | undefined;
  let monitor: number | undefined;
  let limit: number | undefined;
  let heardSpeech = false;
  let clip: Blob;
  try {
    signal.throwIfAborted();
    clip = await new Promise<Blob>((resolve, reject) => {
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(stream, { mimeType });
      const finish = () => { if (recorder.state === "recording") recorder.stop(); };
      signal.addEventListener("abort", () => { reject(signal.reason); finish(); }, { once: true });
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onerror = () => reject(new Error("Microphone failed."));
      recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      if (context) {
        const analyser = context.createAnalyser();
        listener = context.createMediaStreamSource(stream);
        listener.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        const boundary = speechBoundary();
        const start = performance.now();
        monitor = window.setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          let energy = 0;
          for (const value of samples) energy += value * value;
          const state = boundary(Math.sqrt(energy / samples.length), performance.now() - start);
          if (state === "talking") heardSpeech = true;
          if (state === "done") finish();
          if (state === "silent") reject(new Error("no-speech"));
        }, 40);
      }
      recorder.start();
      limit = window.setTimeout(finish, 60_000);
      ready(finish);
    });
  } finally {
    stop();
    listener?.disconnect();
    clearInterval(monitor);
    clearTimeout(limit);
  }
  signal.throwIfAborted();
  // A manual “Send now” can beat the silence timer. Never invite a model
  // to invent text from silence and then auto-send it as a spoken turn.
  if (!clip.size || (context && !heardSpeech)) return "";
  transcribing();
  if (typeof route === "function") return route(clip);
  const data = new FormData();
  data.append("model", services[route.id].model);
  data.append("file", clip, mimeType.includes("mp4") ? "clip.mp4" : "clip.webm");
  return route.request(data, signal, async response => {
    const result = await response.json();
    return typeof result?.text === "string" ? result.text.trim() : "";
  });
}

/** A quiet, non-speech acknowledgement, once at the first requested tool. */
export function toolCue(context: AudioContext) {
  if (context.state !== "running") return;
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  const now = context.currentTime;
  envelope.gain.setValueAtTime(0, now);
  envelope.gain.linearRampToValueAtTime(0.04, now + 0.01);
  envelope.gain.linearRampToValueAtTime(0, now + 0.08);
  oscillator.connect(envelope).connect(context.destination);
  oscillator.start();
  oscillator.stop(now + 0.08);
}

export function spokenAnswer(answer: string) {
  const prose = answer.replace(/```[\s\S]*?(?:```|$)/gu, " Code is in the chat. ")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, "link in chat")
    .replace(/[`*_>#|]/gu, " ").replace(/\s+/gu, " ").trim();
  return prose.length > 1600 ? prose.slice(0, 1560).replace(/\s+\S*$/u, "") + "… The rest is in chat." : prose;
}

export async function playReply(
  text: string, voice: SpeechSynthesisVoice | AudioRoute, context: AudioContext, signal: AbortSignal,
) {
  signal.throwIfAborted();
  if ("localService" in voice) {
    if (!voice.localService) throw new Error("Local speech required.");
    for (const phrase of text.match(/.{1,210}(?:\s|$)|\S+/gu) ?? []) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const line = new SpeechSynthesisUtterance(phrase);
        const stop = () => { reject(signal.reason); speechSynthesis.cancel(); };
        signal.addEventListener("abort", stop, { once: true });
        line.voice = voice;
        line.lang = voice.lang;
        line.onend = () => { signal.removeEventListener("abort", stop); resolve(); };
        line.onerror = () => { signal.removeEventListener("abort", stop); reject(new Error("Playback failed.")); };
        speechSynthesis.speak(line);
      });
    }
    return;
  }
  const bytes = await voice.request(JSON.stringify({ text, voice_id: "eve" }), signal, r => r.arrayBuffer());
  signal.throwIfAborted();
  const audio = await audioOperation(context.decodeAudioData(bytes), signal);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const player = context.createBufferSource();
    player.buffer = audio;
    player.connect(context.destination);
    const stop = () => { reject(signal.reason); player.stop(); };
    signal.addEventListener("abort", stop, { once: true });
    player.onended = () => { signal.removeEventListener("abort", stop); resolve(); };
    player.start();
  });
}
