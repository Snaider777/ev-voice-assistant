/** Lowercase without accents, for comparing names. */
export function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

/** Only letters and digits: rich editors change spaces, line breaks and markdown symbols. */
export function textKey(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Whether an editor holds the text EV wrote. Long texts may lose a few characters to formatting. */
export function sameText(expected: string, actual: string): boolean {
  const e = textKey(expected);
  const a = textKey(actual);
  if (!e) return expected.replace(/\s/g, "") === actual.replace(/\s/g, "");
  if (e === a) return true;
  return e.length > 400 && a.length >= e.length * 0.97 && a.length <= e.length * 1.03 && a.slice(-60) === e.slice(-60);
}

const STOPWORDS = new Set(["para", "sobre", "como", "chat", "conversacion", "aquella", "donde", "este", "esta", "esto"]);

/** Titles that match a search, best first. Empty when nothing matches: it never guesses. */
export function rankTitles<T extends { title: string }>(items: T[], query: string): T[] {
  const q = fold(query);
  if (!q) return [];
  const words = q.split(" ").filter((w) => w.length > 2 && !STOPWORDS.has(w));
  return items
    .map((item) => {
      const t = fold(item.title);
      const score = t === q ? 3 : t.includes(q) ? 2 : words.length > 0 && words.every((w) => t.includes(w)) ? 1 : 0;
      return { item, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((r) => r.item);
}
