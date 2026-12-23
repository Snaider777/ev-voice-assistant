/** 16 kHz, 16 bit, mono. */
const BYTES_PER_MS = 32;
const WINDOW_BYTES = 100 * BYTES_PER_MS;
/** Below this there is not even room noise: the microphone is muted, or its headset is in the case. */
const FLAT_RMS = 10;
/** A voice near the microphone is louder than this, and clearly above the noise of the room. */
const VOICE_RMS = 400;
const VOICE_OVER_NOISE = 3;
/** 0.6 s of voice in the last 1.5 s. A knock or a click is shorter. */
const RECENT = 15;
const VOICED = 6;
const HISTORY = 50;

/** Measures loudness in windows of 100 ms. It keeps numbers, never audio. */
export class SoundMeter {
  /** Time without any sound at all, measured in audio. */
  flatMs = 0;
  /** From 0 (silence) to 1 (very loud), as a person hears it. */
  level = 0;
  private rest: Buffer = Buffer.alloc(0);
  private history: number[] = [];

  push(chunk: Uint8Array): void {
    let audio = this.rest.length ? Buffer.concat([this.rest, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (audio.length >= WINDOW_BYTES) {
      this.measure(audio.subarray(0, WINDOW_BYTES));
      audio = audio.subarray(WINDOW_BYTES);
    }
    this.rest = Buffer.from(audio);
  }

  /** Someone is talking near this microphone. */
  hasVoice(): boolean {
    if (this.history.length < RECENT) return false;
    const noise = [...this.history].sort((a, b) => a - b)[Math.floor(this.history.length * 0.2)]!;
    const threshold = Math.max(VOICE_RMS, noise * VOICE_OVER_NOISE);
    return this.history.slice(-RECENT).filter((rms) => rms > threshold).length >= VOICED;
  }

  private measure(window: Buffer): void {
    let sum = 0;
    for (let i = 0; i < window.length; i += 2) sum += window.readInt16LE(i) ** 2;
    const rms = Math.sqrt(sum / (window.length / 2));
    this.flatMs = rms < FLAT_RMS ? this.flatMs + 100 : 0;
    this.history.push(rms);
    if (this.history.length > HISTORY) this.history.shift();
    // -60 dB or less is 0 and -15 dB is 1
    this.level = rms < 1 ? 0 : Math.min(1, Math.max(0, (20 * Math.log10(rms / 32768) + 60) / 45));
  }
}
