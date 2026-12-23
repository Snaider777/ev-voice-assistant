import type { TextToSpeechProvider, TTSOptions, SynthesisResult } from "./types.js";
import { SpeechProcess, type SpawnImpl } from "./process.js";

export interface WindowsTTSOptions {
  /** SAPI voice name. Without it, the best installed Spanish voice is used. */
  voice?: string;
  /** SAPI rate, -10 to 10. */
  rate?: number;
  spawnImpl?: SpawnImpl;
}

const clampRate = (rate: number) => Math.max(-10, Math.min(10, Math.round(rate)));

/** SAPI goes from a third of the normal speed (-10) to three times (10). */
export function sapiRate(baseRate: number, speed = 1): number {
  return clampRate(baseRate + (10 * Math.log(Math.max(0.25, speed))) / Math.log(3));
}

// The requested voice may not be installed: then the best Spanish one is used.
const SELECT_VOICE = `
  $selected = $false;
  if ($env:EV_TTS_VOICE) { try { $synth.SelectVoice($env:EV_TTS_VOICE); $selected = $true } catch {} }
  if (-not $selected) {
    $es = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -match '^es' };
    $female = $es | Where-Object { $_.VoiceInfo.Gender -eq 'Female' };
    $pick = $null;
    foreach ($name in @('Sabina','Helena','Laura')) {
      if (-not $pick) { $pick = $female | Where-Object { $_.VoiceInfo.Name -match $name } | Select-Object -First 1 }
    }
    if (-not $pick) { $pick = $female | Select-Object -First 1 }
    if (-not $pick) { $pick = $es | Select-Object -First 1 }
    if ($pick) { try { $synth.SelectVoice($pick.VoiceInfo.Name) } catch {} }
  }
`;

/**
 * Windows TTS nativo — 100% local, sin API key, sin internet (§20).
 * Usa System.Speech.Synthesis directamente a los altavoces, sin archivo intermedio.
 * El texto viaja en una variable de entorno: nunca se interpola en el comando.
 */
export class WindowsTTSProvider implements TextToSpeechProvider {
  readonly name = "windows-tts";
  private readonly voice: string | null;
  private readonly rate: number;
  private readonly process: SpeechProcess;
  private generation = 0;

  constructor(options: WindowsTTSOptions = {}) {
    const envRate = Number(process.env.EV_SPEECH_RATE ?? "1.2");
    this.rate = clampRate(options.rate ?? (Number.isFinite(envRate) ? envRate : 1.2));
    this.voice = options.voice ?? process.env.EV_TTS_VOICE ?? null;
    this.process = new SpeechProcess(options.spawnImpl);
  }

  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    const generation = this.generation;
    const requested = options?.voice && options.voice !== "default" ? options.voice : this.voice;
    const voice = requested && requested !== "default" ? requested : "";
    const volume = Math.round(Math.max(0, Math.min(1, options?.volume ?? 1)) * 100);
    const script = [
      "$ErrorActionPreference = 'Stop';",
      "Add-Type -AssemblyName System.Speech;",
      "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
      SELECT_VOICE,
      `$synth.Rate = ${sapiRate(this.rate, options?.speed)};`,
      `$synth.Volume = ${volume};`,
      "$synth.Speak($env:EV_TTS_TEXT);",
      "$synth.Dispose();",
    ].join(" ");

    let outcome: "done" | "cancelled";
    try {
      outcome = await this.process.run({
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", script],
        env: { EV_TTS_TEXT: text, EV_TTS_VOICE: voice },
        timeoutMs: 20_000 + text.length * 200, // slow voices need about 0.1 s per character
      });
    } catch (e) {
      throw new Error(`WINDOWS_TTS_FAILED: ${(e as Error).message}`);
    }
    const cancelled = outcome === "cancelled" || generation !== this.generation;
    return {
      audio: new Uint8Array(),
      text,
      duration: Math.max(0.5, text.length * 0.055),
      voice: voice || "windows-sapi",
      played: !cancelled,
      ...(cancelled ? { cancelled: true } : {}),
    };
  }

  async stop(): Promise<void> {
    this.generation++;
    await this.process.kill();
  }
}
