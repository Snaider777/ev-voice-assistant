import { fold } from "./transcript.js";

const WAKE_NAMES = /\b(?:ivi|ivy|ibi|eve|evi|ev|heidi|heydi|y\s+vi|y\s+ve|y\s+bi|e\s+uve)\b/g;

function words(text: string): string[] {
  return fold(text)
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(WAKE_NAMES, "ev")
    .split(/\s+/)
    .filter(Boolean);
}

/** Longest run of words that appears in the same order in both texts, not necessarily together. */
function commonInOrder(heard: string[], spoken: string[]): number {
  let row = new Array<number>(spoken.length + 1).fill(0);
  for (const word of heard) {
    const next = [0];
    for (let j = 1; j <= spoken.length; j++) {
      next[j] = word === spoken[j - 1] ? row[j - 1]! + 1 : Math.max(row[j]!, next[j - 1]!);
    }
    row = next;
  }
  return row[spoken.length]!;
}

/**
 * EV hears its own voice through the speakers. A transcript is an echo when most of its words
 * appear in the same order in what EV is saying.
 */
export class EchoGuard {
  private spoken: string[] = [];
  private clauses = new Set<string>();
  private activeUntil = 0;

  constructor(
    /** Sound still in the room, plus the delay of the recognizer. */
    private readonly tailMs = 700,
    private readonly now: () => number = Date.now,
  ) {}

  begin(text: string): void {
    this.spoken = words(text);
    this.clauses = new Set(text.split(/[.,;:!?¡¿\n]+/).map((c) => words(c).join(" ")).filter(Boolean));
    this.activeUntil = Infinity;
  }

  end(): void {
    if (this.activeUntil === Infinity) this.activeUntil = this.now() + this.tailMs;
  }

  /** True while EV speaks and during the tail. */
  isActive(): boolean {
    return this.now() < this.activeUntil;
  }

  /** `overlapped`: the words were heard while EV spoke, even if the voice stopped a while ago. */
  isEcho(heard: string, overlapped = this.isActive()): boolean {
    if (!overlapped) return false;
    const h = words(heard);
    if (h.length === 0) return true;
    // One or two words such as "para" appear in almost any answer: only a clause said on its own counts as echo.
    if (h.length <= 2) return this.clauses.has(h.join(" "));
    return commonInOrder(h, this.spoken) / h.length >= 0.7;
  }
}
