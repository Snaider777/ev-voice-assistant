/**
 * Captura el audio PCM de cada orden hablada para re-transcribirla con Whisper.
 *
 * - Mantiene un pre-roll (los últimos ~1.5 s) para no cortar el inicio de la orden.
 * - `begin()` se llama cuando Vosk empieza a oír voz (primer resultado parcial).
 * - `take()` entrega el audio de la orden y reinicia. Solo vive en memoria (§18: no se guarda).
 */
export class UtteranceBuffer {
  private preRoll: Buffer[] = [];
  private preRollBytes = 0;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private active = false;

  constructor(
    // Vosk emite su primer parcial ~1 s después de empezar a hablar: 1.5 s de pre-roll evitan cortar el inicio
    private readonly preRollMaxBytes = Math.round(16000 * 2 * 1.5),
    private readonly maxBytes = 16000 * 2 * 25, // whisper procesa ventanas de 30 s
  ) {}

  push(chunk: Buffer): void {
    if (this.active) {
      if (this.bytes + chunk.length <= this.maxBytes) {
        this.chunks.push(chunk);
        this.bytes += chunk.length;
      }
      return;
    }
    this.preRoll.push(chunk);
    this.preRollBytes += chunk.length;
    while (this.preRollBytes > this.preRollMaxBytes && this.preRoll.length > 1) {
      this.preRollBytes -= this.preRoll.shift()!.length;
    }
  }

  isActive(): boolean {
    return this.active;
  }

  /** Marca el inicio de una orden: el pre-roll pasa a formar parte del audio capturado. */
  begin(): void {
    if (this.active) return;
    this.active = true;
    this.chunks = this.preRoll;
    this.bytes = this.preRollBytes;
    this.preRoll = [];
    this.preRollBytes = 0;
  }

  /** Devuelve el audio de la orden actual y vuelve a modo pre-roll. */
  take(): Buffer {
    const out = Buffer.concat(this.chunks, this.bytes);
    this.reset();
    return out;
  }

  /** También olvida el pre-roll: tras hablar EV contiene su propia voz. */
  reset(): void {
    this.active = false;
    this.chunks = [];
    this.bytes = 0;
    this.preRoll = [];
    this.preRollBytes = 0;
  }
}
