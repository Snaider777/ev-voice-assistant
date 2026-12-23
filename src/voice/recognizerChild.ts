import type { RecognizerMessage, RecognizerRequest } from "./recognizerProcess.js";
import { hasWakeWord } from "./transcript.js";
import { VoiceLoop } from "./voiceLoop.js";
import { loadVoskModel } from "./voskLoader.js";

/** Entry point of the process started by RecognizerProcess. */

const send = (message: RecognizerMessage, sent?: () => void) => process.send?.(message, sent ?? (() => {}));

// EV closed or was killed
process.on("disconnect", () => process.exit());

let loop: VoiceLoop | null = null;
let speaking = false;
let epoch = 0;

process.on("message", (request: RecognizerRequest) => {
  if (request.type === "reset") {
    epoch = request.epoch;
    loop?.reset();
  } else if (request.type === "check") {
    send({ type: "alive" });
  } else {
    speaking = request.speaking;
    loop?.handleAudio(request.chunk);
  }
});

try {
  const { vosk, model } = await loadVoskModel(process.argv[2]);
  const recognizer = new vosk.Recognizer({ model, sampleRate: 16000 });
  recognizer.setWords?.(true);
  loop = new VoiceLoop({
    recognizer,
    onPartial: (text) => send({ type: "partial", text, epoch }),
    onUtterance: (text, audio, overlapped) => send({ type: "utterance", text, audio, overlapped, epoch }),
    isSpeaking: () => speaking,
    hasWakeWord,
  });
  send({ type: "ready" });
} catch (e) {
  send({ type: "failed", error: (e as Error).message }, () => process.exit(1));
}
