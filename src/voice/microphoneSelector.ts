import { EventEmitter } from "node:events";
import { Microphone } from "./microphone.js";
import { listMicrophones, type MicrophoneInfo } from "./microphones.js";
import { SoundMeter } from "./soundMeter.js";

export interface MicrophoneState {
  /** The one in use. Null when Windows did not say. */
  name: string | null;
  /** The one the user chose, even when it is not connected. Null: automatic. */
  choice: string | null;
  names: string[];
  /** It is open, but not even the noise of the room arrives. */
  flat: boolean;
}

export interface MicrophoneSelectorOptions {
  choice?: string | null;
  isSpeaking?: () => boolean;
  list?: () => Promise<MicrophoneInfo[]>;
  /** `device`: number for SoX, or null for the default of Windows. */
  create?: (device: number | null) => Microphone;
  /** Silence after which the other microphones are also heard. */
  flatMs?: number;
  /** Time between looks for a microphone that was not there. */
  lookAgainMs?: number;
}

/** Inputs that carry what the PC plays, not a person. */
const NOT_A_MICROPHONE = /mezcla\s+est[eé]reo|stereo\s+mix|what\s+u\s+hear|\bcable\b|virtual|voicemeeter|l[ií]nea\s+de\s+entrada|line\s+in/i;
const MAX_OTHERS = 2;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/** Audio kept from the other microphones, so the sentence that made EV change is not lost. */
const KEPT_BYTES = 16_000 * 2 * 4;

interface Other {
  info: MicrophoneInfo;
  mic: Microphone;
  meter: SoundMeter;
  kept: Buffer[];
  keptBytes: number;
}

/**
 * The microphone that EV hears with. In automatic it is the default of Windows, and when that one gives total silence
 * while someone talks near another one, EV changes to it. A microphone chosen by the user is never replaced.
 *
 * Events: `data`, `down` and `up` as in Microphone, and `state` when getState() changed.
 */
export class MicrophoneSelector extends EventEmitter {
  private readonly opts: Required<MicrophoneSelectorOptions>;
  private choice: string | null;
  private known: MicrophoneInfo[] = [];
  private current: { mic: Microphone; info: MicrophoneInfo | null } | null = null;
  private meter = new SoundMeter();
  private others: Other[] = [];
  private flat = false;
  private running = false;
  /** Changes on every opening and on stop, so an answer from Windows that arrives late is dropped. */
  private generation = 0;
  private watching = false;
  /** Silence after which the others are looked for again. */
  private watchAtMs = 0;
  private opening = false;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: NodeJS.Timeout | null = null;
  private choiceTimer: NodeJS.Timeout | null = null;

  constructor(options: MicrophoneSelectorOptions = {}) {
    super();
    this.choice = options.choice ?? null;
    this.opts = {
      choice: this.choice,
      isSpeaking: options.isSpeaking ?? (() => false),
      list: options.list ?? listMicrophones,
      create: options.create ?? ((device) => new Microphone({ device })),
      flatMs: options.flatMs ?? 6000,
      lookAgainMs: options.lookAgainMs ?? 30_000,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.open();
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation++;
    this.opening = false;
    this.clearTimers();
    this.stopOthers();
    const mic = this.current?.mic;
    this.current = null;
    await mic?.stop();
  }

  isActive(): boolean {
    return this.current?.mic.isActive() ?? false;
  }

  /** Loudness of the microphone in use, from 0 to 1. */
  getLevel(): number {
    return this.meter.level;
  }

  getState(): MicrophoneState {
    return { name: this.current?.info?.name ?? null, choice: this.choice, names: this.known.map((m) => m.name), flat: this.flat };
  }

  /** Changes to a microphone by its name, or to automatic with null. */
  async choose(name: string | null): Promise<void> {
    this.choice = name;
    if (this.running) await this.reopen();
    this.emit("state");
  }

  /** Opens the chosen microphone, or the default one when that is not possible. Throws when none opens. */
  private async open(): Promise<void> {
    const generation = ++this.generation;
    const stale = () => !this.running || generation !== this.generation;
    this.opening = true;
    this.clearTimers();
    this.stopOthers();
    try {
      this.setKnown(await this.opts.list().catch(() => []));
      if (stale()) return;
      // SoX cannot always open the same device twice
      const previous = this.current;
      this.current = null;
      await previous?.mic.stop();
      if (stale()) return;
      this.stopOthers();
      const main = this.known.find((m) => m.isDefault) ?? null;
      const chosen = this.known.find((m) => m.name === this.choice);
      let failure: unknown;
      for (const info of chosen && chosen !== main ? [chosen, main] : [main]) {
        const mic = this.opts.create(info && !info.isDefault ? info.index : null);
        this.use(mic, info, new SoundMeter());
        try {
          await mic.start();
          if (stale()) return void mic.stop();
          this.retryMs = FIRST_RETRY_MS;
          if (this.choice && !chosen) this.lookForChoice();
          return;
        } catch (e) {
          failure = e;
          if (stale()) return;
          this.current = null;
        }
      }
      throw failure;
    } finally {
      if (generation === this.generation) this.opening = false;
    }
  }

  /** Opens again and keeps trying: without this EV would stay deaf until it is restarted. */
  private async reopen(): Promise<void> {
    try {
      await this.open();
    } catch (e) {
      if (!this.running) return;
      this.emit("down", (e as Error).message);
      this.retryTimer = setTimeout(() => void this.reopen(), this.retryMs);
      this.retryTimer.unref();
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    }
  }

  /** The chosen microphone is not connected. It is taken again when it comes back. */
  private lookForChoice(): void {
    this.choiceTimer = setTimeout(async () => {
      const { generation } = this;
      const known = await this.opts.list().catch(() => []);
      if (!this.running || generation !== this.generation) return;
      if (known.some((m) => m.name === this.choice)) return void this.reopen();
      this.lookForChoice();
    }, this.opts.lookAgainMs);
    this.choiceTimer.unref();
  }

  private setKnown(known: MicrophoneInfo[]): void {
    if (known.length === 0) return;
    const changed = known.map((m) => m.name).join("\n") !== this.known.map((m) => m.name).join("\n");
    this.known = known;
    if (this.current && !this.current.info) this.current.info = known.find((m) => m.isDefault) ?? null;
    if (changed && this.current) this.emit("state");
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.choiceTimer) clearTimeout(this.choiceTimer);
    this.retryTimer = null;
    this.choiceTimer = null;
  }

  private use(mic: Microphone, info: MicrophoneInfo | null, meter: SoundMeter): void {
    this.current = { mic, info };
    this.meter = meter;
    this.flat = false;
    this.watchAtMs = 0;
    mic.on("data", (chunk: Uint8Array) => {
      if (this.current?.mic === mic) this.hear(chunk);
    });
    mic.on("up", () => {
      if (this.current?.mic === mic) this.emit("up");
    });
    mic.on("down", (reason: string) => {
      if (this.current?.mic !== mic || this.opening) return;
      this.emit("down", reason);
      // Perhaps it was unplugged, and then the numbers of the others changed too
      void this.reopenIfGone(mic);
    });
    this.emit("state");
  }

  private async reopenIfGone(mic: Microphone): Promise<void> {
    const before = this.current?.info;
    const known = await this.opts.list().catch(() => []);
    if (this.current?.mic !== mic || this.opening || known.length === 0) return;
    const now = known.find((m) => m.name === before?.name);
    if (now && now.index === before?.index && now.isDefault === before.isDefault) return; // The microphone retries by itself
    await this.reopen();
  }

  private hear(chunk: Uint8Array): void {
    this.meter.push(chunk);
    const flat = this.meter.flatMs >= this.opts.flatMs;
    if (flat !== this.flat) {
      this.flat = flat;
      this.emit("state");
      if (!flat) this.stopOthers();
    }
    const mayChange = !this.choice || this.current?.info?.name !== this.choice;
    if (flat && mayChange && !this.watching && !this.opening && this.meter.flatMs >= this.watchAtMs) void this.watchOthers();
    this.emit("data", chunk);
  }

  private async watchOthers(): Promise<void> {
    this.watching = true;
    const { generation } = this;
    const known = await this.opts.list().catch(() => []);
    if (generation !== this.generation) return;
    if (!this.running || !this.flat) {
      this.watching = false;
      return;
    }
    this.setKnown(known);
    const mine = this.current?.info?.name;
    const candidates = this.known.filter((m) => m.name !== mine && !NOT_A_MICROPHONE.test(m.name)).slice(0, MAX_OTHERS);
    // Without the name of the current one there is no way to tell which are the others
    for (const info of mine ? candidates : []) {
      const other: Other = { info, mic: this.opts.create(info.index), meter: new SoundMeter(), kept: [], keptBytes: 0 };
      this.others.push(other);
      other.mic.on("data", (chunk: Uint8Array) => this.hearOther(other, chunk));
      other.mic.start().catch(() => {
        this.others = this.others.filter((o) => o !== other);
        if (this.others.length === 0 && generation === this.generation) this.watchLater();
      });
    }
    if (this.others.length === 0) this.watchLater();
  }

  /** Another microphone may be plugged in meanwhile. */
  private watchLater(): void {
    this.watching = false;
    this.watchAtMs = this.meter.flatMs + this.opts.lookAgainMs;
  }

  private hearOther(other: Other, chunk: Uint8Array): void {
    if (!this.others.includes(other) || !this.flat) return;
    if (this.opts.isSpeaking()) {
      // It would be EV's own voice through the speakers
      other.meter = new SoundMeter();
      other.kept = [];
      other.keptBytes = 0;
      return;
    }
    other.meter.push(chunk);
    other.kept.push(Buffer.from(chunk));
    other.keptBytes += chunk.length;
    while (other.keptBytes > KEPT_BYTES) other.keptBytes -= other.kept.shift()!.length;
    if (!other.meter.hasVoice()) return;

    this.generation++;
    const silent = this.current;
    this.stopOthers(other);
    other.mic.removeAllListeners("data");
    this.use(other.mic, other.info, other.meter);
    void silent?.mic.stop();
    this.emit("changed", other.info.name, silent?.info?.name ?? null);
    this.emit("up");
    for (const audio of other.kept) this.emit("data", audio);
  }

  private stopOthers(except?: Other): void {
    this.watching = false;
    const others = this.others;
    this.others = [];
    for (const other of others) if (other !== except) void other.mic.stop();
  }
}
