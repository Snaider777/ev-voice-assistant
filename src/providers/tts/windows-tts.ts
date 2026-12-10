import type { TextToSpeechProvider, TTSOptions, SynthesisResult } from "./types.js";
import { execFile } from "node:child_process";

/**
 * Windows TTS nativo — 100% local, sin API key, sin internet (§20).
 * Voz femenina EV fluida: Sabina Desktop (es-MX) o Helena (es-ES).
 * Usa System.Speech.Synthesis directamente a altavoces (no wav intermedio).
 * Rate 2 = voz ágil, inteligente, estilo E.V. cinemático sin ser robot.
 */
export class WindowsTTSProvider implements TextToSpeechProvider {
  readonly name = "windows-tts";
  private preferredVoice: string | null;
  private rate: number;

  constructor(voice?: string, rate?: number) {
    // Rate desde env o argumento, default 1.2 (un poco más lento, pedido usuario)
    const envRate = Number(process.env.EV_SPEECH_RATE ?? "1.2");
    const resolvedRate = rate ?? (isNaN(envRate) ? 1.2 : envRate);
    // SAPI Rate -10..10, 1 es natural, 2 rápido
    this.rate = Math.max(-10, Math.min(10, Math.round(resolvedRate)));

    const envVoice = process.env.EV_TTS_VOICE;
    if (voice) {
      this.preferredVoice = voice;
    } else if (envVoice && envVoice.includes("Desktop")) {
      // Nombre SAPI completo ej: "Microsoft Sabina Desktop" -> usar directo
      this.preferredVoice = envVoice;
    } else if (envVoice && (envVoice.includes("Sabina") || envVoice.includes("Helena") || envVoice.includes("Laura"))) {
      this.preferredVoice = envVoice;
    } else {
      // null = auto-detectar mejor voz española femenina
      this.preferredVoice = null;
    }
  }

  async synthesize(text: string, _options?: TTSOptions): Promise<SynthesisResult> {
    // Usa voz del option si viene explícita
    const overrideVoice = _options?.voice;
    const effectiveVoice = overrideVoice && overrideVoice.includes("Desktop") ? overrideVoice : this.preferredVoice;
    const effectiveRate = _options?.speed !== undefined ? Math.round(_options.speed) : this.rate;

    // El texto (que puede venir de páginas web o del LLM) viaja en una variable de entorno:
    // nunca se interpola en el comando (antes: posible inyección a través de cmd.exe).

    const voiceSelection = effectiveVoice
      ? "$synth.SelectVoice($env:EV_TTS_VOICE);"
      : `
        $esVoices = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -match '^es' -and $_.Enabled };
        $femaleVoices = $esVoices | Where-Object { $_.VoiceInfo.Gender -eq 'Female' };
        $preferred = @('Sabina','Helena','Laura','Zira');
        $selected = $null;
        foreach ($pref in $preferred) {
          $found = $femaleVoices | Where-Object { $_.VoiceInfo.Name -match $pref } | Select-Object -First 1;
          if ($found) { $selected = $found; break; }
        }
        if (-not $selected) { $selected = $femaleVoices | Select-Object -First 1; }
        if (-not $selected) { $selected = $esVoices | Select-Object -First 1; }
        if ($selected) { try { $synth.SelectVoice($selected.VoiceInfo.Name); } catch {} }
      `;

    const rateInt = Math.max(-10, Math.min(10, Math.round(effectiveRate)));
    // SYNTH DIRECTO A ALTAVOCES: Speak bloquea hasta terminar, sin wav intermedio -> más fluido y confiable
    const psScript = [
      "Add-Type -AssemblyName System.Speech;",
      "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
      voiceSelection,
      `$synth.Rate = ${rateInt};`,
      "$synth.Volume = 100;",
      "$synth.Speak($env:EV_TTS_TEXT);",
      "$synth.Dispose();",
    ].join(" ");


    await new Promise<void>((resolve, reject) => {
      const env = { ...process.env, EV_TTS_TEXT: text, EV_TTS_VOICE: effectiveVoice ?? "" };
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], { timeout: 30000, env, windowsHide: true }, (err, _stdout, stderr) => {
        if (err) {
          const detail = stderr?.slice(0, 300) ?? err.message;
          reject(new Error(`WINDOWS_TTS_FAILED: ${detail}`));
        } else resolve();
      });
    });

    // No wav file needed — audio ya sonó. Devolvemos dummy audio para compatibilidad con speakText fallback
    const duration = Math.max(0.5, text.length * 0.055);
    const audio = new TextEncoder().encode(`WINDOWS_TTS_SPOKEN:${text.length}`);
    // Marca como ya reproducido para que speakText NO intente MediaPlayer de nuevo
    (audio as unknown as { _alreadyPlayed?: boolean })._alreadyPlayed = true as unknown as boolean;
    return { audio, text, duration, voice: effectiveVoice ?? "windows-sapi-sabina" };
  }

  async stop(): Promise<void> {
    try {
      const { exec: exec2 } = await import("node:child_process");
      exec2(`powershell -NoProfile -NonInteractive -Command "Get-Process powershell -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'System.Speech' } | Stop-Process -Force"`, () => {});
    } catch {}
  }
}
