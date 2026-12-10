/**
 * Algoritmo de similitud de cadenas y búsqueda difusa (Fuzzy Matching)
 * Permite buscar nombres de archivo incluso si el usuario omite acentos,
 * comete errores ortográficos leves o solo recuerda parte del nombre.
 */

export function normalizeString(str: string): string {
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // Remueve diacríticos / tildes
    .trim();
}

export function levenshteinDistance(a: string, b: string): number {
  const s1 = normalizeString(a);
  const s2 = normalizeString(b);

  if (s1 === s2) return 0;
  if (s1.length === 0) return s2.length;
  if (s2.length === 0) return s1.length;

  const v0 = new Array<number>(s2.length + 1);
  const v1 = new Array<number>(s2.length + 1);

  for (let i = 0; i <= s2.length; i++) {
    v0[i] = i;
  }

  for (let i = 0; i < s1.length; i++) {
    v1[0] = i + 1;

    for (let j = 0; j < s2.length; j++) {
      const cost = s1[i] === s2[j] ? 0 : 1;
      v1[j + 1] = Math.min(
        v1[j] + 1,       // inserción
        v0[j + 1] + 1,   // borrado
        v0[j] + cost     // sustitución
      );
    }

    for (let j = 0; j <= s2.length; j++) {
      v0[j] = v1[j];
    }
  }

  return v1[s2.length];
}

/**
 * Retorna un puntaje de 0.0 a 1.0 indicando qué tan bien coincide query con target
 */
export function fuzzyScore(query: string, target: string): number {
  const q = normalizeString(query);
  const t = normalizeString(target);

  if (!q || !t) return 0;
  if (q === t) return 1.0;

  // Si el nombre contiene exactamente la búsqueda
  if (t.includes(q)) {
    const ratio = q.length / t.length;
    // Si empieza con la query, mayor puntaje
    if (t.startsWith(q)) {
      return 0.85 + (0.15 * ratio);
    }
    return 0.70 + (0.25 * ratio);
  }

  // Token matching: si el usuario dijo varias palabras ("reporte ventas trimestral")
  const qTokens = q.split(/[\s._-]+/).filter(Boolean);
  const tTokens = t.split(/[\s._-]+/).filter(Boolean);

  if (qTokens.length > 1) {
    let matchedCount = 0;
    for (const qTok of qTokens) {
      if (tTokens.some(tTok => tTok.includes(qTok) || fuzzyScore(qTok, tTok) > 0.75)) {
        matchedCount++;
      }
    }
    const tokenScore = matchedCount / qTokens.length;
    if (tokenScore >= 0.5) {
      return 0.5 + (0.4 * tokenScore);
    }
  }

  // Fallback a distancia de Levenshtein
  const maxLen = Math.max(q.length, t.length);
  const dist = levenshteinDistance(q, t);
  const levScore = Math.max(0, 1 - (dist / maxLen));

  return levScore;
}
