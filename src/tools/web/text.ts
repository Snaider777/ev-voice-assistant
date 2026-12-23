const STOP_WORDS = new Set(
  (
    "a al algo ante asi aun aunque cada como con cual cuales cuando cuanta cuantas cuanto cuantos de del desde donde dos e el ella ellos en entre era eran es esa ese eso esta estan estas este esto estos fue fueron ha han hay hasta hoy la las le les lo los mas me mi mis muy ni no nos o otra otro para pero por porque pues que quien quienes se sea segun ser si sin sobre son su sus tambien te tiene tienen tu un una unas uno unos y ya yo " +
    "ev dime busca buscar buscame investiga informacion info internet web favor " +
    "about an and any are at be been by can could did do does for from had has have how i if in into is it its me my of on or our please search should tell than that the their them there they this to was we were what when where which who whom why will with would you your"
  ).split(" "),
);

/** Lowercase words without accents or punctuation. */
export function tokens(text: string): string[] {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Words of a question that carry meaning, in order and without repeats. */
export function keywords(question: string): string[] {
  const all = [...new Set(tokens(question))];
  const useful = all.filter((w) => !STOP_WORDS.has(w) && (w.length > 1 || /\d/.test(w)));
  return useful.length > 0 ? useful : all;
}

/** Rough singular, so "laptops" matches "laptop" and "vacunas" matches "vacuna". */
export function stem(word: string): string {
  if (word.length <= 4) return word;
  return word.replace(/(?<=[^aeiou])es$|s$/, "");
}

export function detectLanguage(text: string): "es" | "en" {
  if (/[áéíóúñ¿¡]/i.test(text)) return "es";
  const list = tokens(text);
  const english = list.filter((w) => /^(?:the|what|who|how|when|where|which|why|is|are|of|for|latest|search|about|between|does|did|was)$/.test(w)).length;
  const spanish = list.filter((w) => /^(?:el|la|los|las|que|quien|como|cuando|donde|cual|es|son|de|del|para|sobre|busca|investiga|en|un|una)$/.test(w)).length;
  return english > spanish ? "en" : "es";
}

/** True for equal words and for small endings ("clase" / "clases"). Expects `stem` output. */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.length - short.length <= 2 && long.startsWith(short);
}
