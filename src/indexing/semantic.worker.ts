/// <reference lib="webworker" />
import { createSemanticWorkerHandler, type SemanticWorkerRequest } from "./semantic-worker-provider";
import { localTranscriber, transformersSemanticLoader } from "./semantic-transformers-loader";

const worker = self as DedicatedWorkerGlobalScope;
const handle = createSemanticWorkerHandler(transformersSemanticLoader, (message) => worker.postMessage(message));

// Same verified runtime, separate worker instances. Closing voice tears down
// recognition immediately without touching the workspace index.
if (import.meta.env.VITE_AIRSHIP_SPEECH_PACK === "true" && worker.name === "airship-speech") {
  const model = localTranscriber();
  void model.then(() => worker.postMessage("ready"), () => worker.postMessage("error"));
  worker.onmessage = async ({ data }: MessageEvent<Float32Array>) => {
    try { worker.postMessage({ text: await (await model)(data) }); }
    catch { worker.postMessage("error"); }
  };
} else {
  worker.addEventListener("message", (event: MessageEvent<SemanticWorkerRequest>) => {
    void handle(event.data);
  });
}
