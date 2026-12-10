/**
 * Pronunciation dictionary — TTS only (§17).
 * UI/DB keeps displayName; spoken output uses spokenName mapping.
 * Profile names and extra entries come from configuration (`pronunciations` in config/local.json).
 */
export type PronunciationMap = Record<string, string>;

const DEFAULT_DICT: PronunciationMap = {
  EV: "Ibi",
  Ev: "Ibi",
  ev: "Ibi",
  Eve: "Ibi",
  eve: "Ibi",
  Ivi: "Ibi",
  ivi: "Ibi",
  "E.V.": "Ibi",
  "E.V": "Ibi",
  "E-V": "Ibi",
  "e-v": "Ibi",
  "E Uve": "Ibi",
  "e uve": "Ibi",
  "E UVE": "Ibi",
  "EUVE": "Ibi",
  "euve": "Ibi",
  "ai vi ai": "Ibi",
  "AI VI AI": "Ibi",
  "i v i": "Ibi",
  "I V I": "Ibi",
  // extensible examples §17 (user names are added from their profiles' spokenName)
  GitHub: "Git-jab",
  "PostgreSQL": "Postgres",
};

export class PronunciationDictionary {
  private map: Map<string, string>;

  constructor(initial: PronunciationMap = DEFAULT_DICT) {
    this.map = new Map(Object.entries(initial));
  }

  get(word: string): string | undefined {
    return this.map.get(word);
  }

  set(word: string, pronunciation: string): void {
    this.map.set(word, pronunciation);
  }

  /** Apply dictionary to text for TTS — replaces display names with spoken forms */
  applyToText(text: string): string {
    if (!text) return "";
    let out = text;
    for (const [display, spoken] of this.map.entries()) {
      const escaped = escapeRegExp(display);
      const isWord = /^\w+$/.test(display);
      const re = isWord
        ? new RegExp(`\\b${escaped}\\b`, "g")
        : new RegExp(`${escaped}`, "g");
      out = out.replace(re, spoken);
    }
    // Normalización fonética garantizada para el nombre EV en todas sus variantes.
    // Usamos "Ibi" porque en español 'b' y 'v' suenan 100% idénticos (/ˈi.βi/), pero
    // "Ibi" previene que Windows SAPI o TTS lo deletreen como el acrónimo "AI-VI-AI" o "E-UVE".
    out = out.replace(/\bE\.V\.|\bE\.V\b|\bE-V\b|\bEV\b|\bEv\b|\bev\b|\be-v\b|\be\s+uve\b|\bE\s+Uve\b|\bE\s+UVE\b|\beuve\b|\bEUVE\b|\bIvi\b|\bivi\b|\bEve\b|\beve\b|\bai\s+vi\s+ai\b|\bi\s+v\s+i\b/gi, "Ibi");
    return out;
  }

  /** Adds displayName → spokenName for each profile whose spoken form differs. */
  addProfiles(profiles: ReadonlyArray<{ displayName: string; spokenName: string }>): void {
    for (const p of profiles) {
      if (p.spokenName && p.spokenName !== p.displayName) this.set(p.displayName, p.spokenName);
    }
  }

  entries(): PronunciationMap {
    return Object.fromEntries(this.map);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const defaultPronunciation = new PronunciationDictionary();
