/**
 * Detección de intenciones de música (Spotify / YouTube).
 *
 * Función pura y testeable: recibe el texto (ya corregido fonéticamente) y devuelve
 * una intención estructurada o null. No ejecuta nada.
 *
 * Reglas de plataforma:
 *  - "en Spotify" / "en YouTube" explícito manda siempre.
 *  - "video" implica YouTube.
 *  - "mi playlist" / "mi música" / "pon música" (sin canción) → playlist de Spotify del usuario.
 *  - Sin plataforma → "default" (la decide la configuración, hoy Spotify).
 */

import { commandText, fold } from "../text.js";

export type MusicPlatform = "spotify" | "youtube" | "default";
export type PlaylistMode = "shuffle" | "linear" | "default";

export type MusicIntent =
  | { kind: "play_playlist"; mode: PlaylistMode }
  | { kind: "play_query"; query: string; platform: MusicPlatform }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "next" }
  | { kind: "previous" }
  | { kind: "shuffle"; on: boolean }
  | { kind: "now_playing" }
  | { kind: "youtube_option"; option: string };

/** Normaliza variantes de reconocimiento de voz de palabras clave de música. */
export function normalizeMusicVocabulary(input: string): string {
  return input
    .replace(/\b(?:es\s*poti\s*fai|espotifai|espotify|spoti\s*fai|spotifai|spoty|spoti)\b/gi, "spotify")
    .replace(/\b(?:you\s+tube|yu\s*tube?|yutub|llu\s*tube?|iu\s*tube?)\b/gi, "youtube")
    .replace(/\b(?:pl[ae]y\s*l[iy]st|plei\s*list|pley\s*list|pleilist|playlis)\b/gi, "playlist");
}

function clean(input: string): string {
  return normalizeMusicVocabulary(commandText(input))
    .replace(/[¿?¡!]+/g, "")
    .replace(/[\s,]+por\s+favor[.\s]*$/i, "")
    .trim();
}

const SHUFFLE_WORDS = /\b(?:aleatori[oa]s?|al\s+azar|shuffle|revuelt[ao]s?|mezclad[ao]s?|random)\b/;
const LINEAR_WORDS = /\b(?:en\s+orden|lineal(?:mente)?|ordenad[ao]s?|secuencial|en\s+secuencia|desde\s+(?:el\s+principio|la\s+primera)|sin\s+aleatorio)\b/;

function detectMode(l: string): PlaylistMode {
  if (LINEAR_WORDS.test(l)) return "linear";
  if (SHUFFLE_WORDS.test(l)) return "shuffle";
  return "default";
}

const PLAY_VERB =
  /^(?:pon(?:me|er|e|ga)?|reproduc(?:e|ir|eme|i)|toca(?:r|me)?|dale\s+play\s+a|quiero\s+(?:escuchar|oir|ver)|ponle|busca(?:r|me)?)\s+/;

/** Frases que contienen "pon/reproduce" pero NO son música. */
const NOT_MUSIC =
  /\b(?:volumen|alarma|recordatorio|temporizador|timer|parentesis|chatgpt|gemini|antigravity|prompt|borrador|archivo|documento|carpeta|pdf|excel|word|clima|tiempo|temperatura|brillo|luz|hora|noticias|precio|correo|mensaje|whatsapp|compras|tareas|informacion|nota|notas)\b|\bpon(?:te)?\s+en\s+pausa\b|\bponte\b/;

/** What follows "pon", "toca" or "quiero escuchar" when it is not the name of a song: "ponme un ejemplo", "toca ir al médico". */
const NOT_A_TITLE =
  /^(?:(?:un|una|unos|unas|el|la|los|las|mi|mis|tu|tus|su|sus|este|esta|esto|eso|ese|esa|mas|menos|mucha?|un\s+poco\s+de)\s+)?(?:ejemplos?|preguntas?|opinion|respuestas?|historias?|cuentos?|chistes?|noticias|atencion|cuidado|fecha|nombre|titulo|modo|pantalla|fondo|mesa|cafe|agua|cita|reunion|ejercicios?|examen|retos?|dinero|ganas|esfuerzo|punto|puntos|coma|acento|limites?|orden|prueba|filtro|filtros|contrasena|clave|pin|lo\s+que|que)\b|^(?:al\s+dia|al\s+tanto|al\s+corriente|en\s+(?:marcha|contacto|orden|practica|contexto|mi\s+lugar|espera)|de\s+pie|a\s+(?:trabajar|prueba|cargar)|(?:en\s+)?silencio|esto|eso|ahi|aqui)\b|^(?:me|te|le|lo|la)\s|^[a-z]*(?:ar|er|ir)(?:me|te|lo|la|le|se)?\s+(?:al?|el|la|los|las|un|una|que|con|en|mi|de)\b/;

export function parseMusicIntent(input: string): MusicIntent | null {
  const text = clean(input);
  if (!text) return null;
  // Se trabaja sobre una versión sin tildes; `text` conserva el original para la consulta.
  const l = fold(text);

  // ── Controles directos ───────────────────────────────────────────────
  if (/^(?:(?:pon(?:le)?\s+)?pausa|paus(?:a|ar|e)|para|deten|quita)(?:\s+(?:a|en))?\s+(?:la\s+|el\s+|esta\s+|este\s+)?(?:musica|cancion|video|spotify|youtube|reproduccion)(?:\s+(?:de|en)\s+(?:spotify|youtube))?$/.test(l) ||
      /^(?:pon(?:le)?\s+pausa|pausa(?:la|lo)?|pausar|pausalo|pausala)$/.test(l)) {
    return { kind: "pause" };
  }
  if ((/^(?:dale\s+play|play|reanuda(?:la|lo|r)?|quita\s+la\s+pausa|sigue\s+(?:con\s+)?la\s+musica)(?:\s+(?:a\s+|en\s+)?(?:la\s+|el\s+)?(?:musica|cancion|video|reproduccion|spotify|youtube))?$/.test(l) ||
       /^continua(?:r)?(?:\s+(?:la|con\s+la)\s+(?:musica|cancion|reproduccion))?$/.test(l)) &&
      !/\bplaylist\b/.test(l)) {
    return { kind: "resume" };
  }
  if (/^(?:la\s+|el\s+)?(?:siguiente|proxima)(?:\s+(?:cancion|rola|tema|video))?$/.test(l) ||
      /^(?:pon(?:me)?|pasa\s+a|reproduce|dame|salta\s+a)\s+(?:la\s+|el\s+)?(?:siguiente|proxima)(?:\s+(?:cancion|rola|tema|video))?$/.test(l) ||
      /^(?:pon\s+)?otra\s+(?:cancion|rola)$/.test(l) ||
      /^(?:salta(?:te)?|saltala|cambia)\s+(?:esta\s+|la\s+)?(?:cancion|rola)\b/.test(l) ||
      /^(?:pasa\s+a\s+la\s+siguiente|next)$/.test(l)) {
    return { kind: "next" };
  }
  if (/^(?:(?:pon(?:me)?|regresa\s+a|vuelve\s+a|reproduce)\s+)?(?:la\s+|el\s+)?(?:cancion|rola|tema|video)\s+anterior$/.test(l) ||
      /^(?:pon\s+|regresa\s+a\s+|vuelve\s+a\s+)?la\s+anterior(?:\s+cancion)?$/.test(l) ||
      /^(?:anterior|previous)$/.test(l)) {
    return { kind: "previous" };
  }
  if (/^(?:dime\s+)?(?:que|cual)\s+(?:cancion\s+|musica\s+|tema\s+)?(?:suena|esta\s+sonando|es\s+la\s+que\s+(?:esta\s+sonando|suena))(?:\s+(?:ahora|en\s+(?:spotify|youtube)))?$/.test(l) ||
      /^(?:dime\s+)?(?:como\s+se\s+llama\s+(?:esta|la)\s+cancion(?:\s+que\s+(?:suena|esta\s+sonando))?|que\s+cancion\s+es(?:\s+esta)?)$/.test(l)) {
    return { kind: "now_playing" };
  }

  // ── Selección de recomendados de YouTube ("pon el primero", "el mix") ─
  const rec = l.match(/^(?:(?:reproduce|pon(?:me)?|toca|dale\s+al?)\s+)?(?:el\s+)?(?:video\s+)?(?:numero\s+)?(primero|segundo|tercero|cuarto|1|2|3|4|mix)$/);
  if (rec) {
    const map: Record<string, string> = { primero: "1", segundo: "2", tercero: "3", cuarto: "4", mix: "mix" };
    return { kind: "youtube_option", option: map[rec[1]!] ?? rec[1]! };
  }

  // ── Aleatorio on/off ─────────────────────────────────────────────────
  const mentionsPlaylist = /\b(?:playlist|lista\s+de\s+reproduccion|mi\s+musica|mis\s+canciones)\b/.test(l);
  if (!mentionsPlaylist) {
    if (/\b(?:quita|desactiva|apaga|deshabilita|quitale)\s+(?:el\s+)?(?:modo\s+)?(?:aleatorio|shuffle)\b/.test(l) ||
        /^(?:ponla|ponlo|reproducela|sigue|dejala)\s+en\s+orden$/.test(l) || /^modo\s+(?:lineal|en\s+orden)$/.test(l)) {
      return { kind: "shuffle", on: false };
    }
    if (/\b(?:activa|pon(?:le)?|habilita|enciende|prende)\s+(?:el\s+)?(?:modo\s+)?(?:aleatorio|shuffle)\b/.test(l) ||
        /^(?:ponla|ponlo|reproducela)\s+(?:en\s+)?aleatorio$/.test(l) || /^modo\s+aleatorio$/.test(l)) {
      return { kind: "shuffle", on: true };
    }
  }

  // ── Playlist del usuario ─────────────────────────────────────────────
  const playlistVerb = /^(?:pon(?:er|me|ga)?|reproduc(?:e|ir)|toca|dale(?:\s+play)?(?:\s+a)?|quiero\s+(?:escuchar|oir)|inicia|empieza|arranca)\b/.test(l) ||
    /^abr(?:e|ir)\b.*\b(?:playlist|lista\s+de\s+reproduccion)\b/.test(l);
  if (mentionsPlaylist && playlistVerb && !NOT_MUSIC.test(l)) {
    return { kind: "play_playlist", mode: detectMode(l) };
  }
  if (/^(?:pon(?:me)?|reproduce|toca)\s+(?:(?:algo\s+de\s+|un\s+poco\s+de\s+)?musica|mis\s+canciones)(?:\s+(?:en\s+spotify|en\s+aleatorio|aleatori[ao]|en\s+orden))*$/.test(l)) {
    return { kind: "play_playlist", mode: detectMode(l) };
  }

  // ── Canción / artista concreto ───────────────────────────────────────
  if (NOT_MUSIC.test(l)) return null;
  const verb = l.match(PLAY_VERB);
  if (!verb) return null;

  const isSearchVerb = /^busca/.test(verb[0]);
  if (/quiero\s+ver/.test(verb[0]) && !/\b(?:video|cancion|musica|youtube|spotify)\b/.test(l)) return null;
  let platform: MusicPlatform = "default";
  if (/\bspotify\b/.test(l)) platform = "spotify";
  if (/\byoutube\b/.test(l) || /\b(?:el|un)\s+video\b/.test(l)) platform = "youtube";
  // "busca X" sin plataforma ni palabra "canción" no es música (lo maneja la búsqueda web)
  if (isSearchVerb && platform === "default" && !/\b(?:cancion|rola|tema)\b/.test(l)) return null;

  // fold conserva la longitud de las letras base salvo combinaciones raras;
  // recortamos sobre `text` usando la longitud del verbo normalizado.
  let query = text.slice(verb[0].length).trim();
  query = query
    .replace(/^(?:la\s+canci[oó]n|el\s+tema|la\s+rola|el\s+video(?:\s+musical)?|un\s+video|m[uú]sica|algo|canciones)\s+(?:que\s+se\s+llama\s+|llamad[ao]\s+|de\s+|del\s+)?/i, "")
    .replace(/^(?:en|por|desde)\s+(?:spotify|youtube)\s+/i, "")
    .replace(/^otra\s+(?:canci[oó]n|rola)\s+(?:de\s+)?/i, "")
    .replace(/\s+(?:en|por|de|desde)\s+(?:spotify|youtube)\b.*$/i, "")
    .replace(/^(?:spotify|youtube)$/i, "")
    .replace(/\s+por\s+favor$/i, "")
    .replace(/[.,;]+$/, "")
    .trim();

  const plainQuery = fold(query);
  if (!query || query.length < 2 || /^(?:musica|cancion|algo|un\s+video|en\s+spotify|en\s+youtube)$/.test(plainQuery)) {
    // "pon música en spotify" sin canción → playlist del usuario
    return platform === "youtube" ? null : { kind: "play_playlist", mode: detectMode(l) };
  }
  // Without a word about music, the rest must look like a title
  const aboutMusic = platform !== "default" || /\b(?:cancion|canciones|rola|tema|musica|album|disco)\b/.test(l);
  if (!aboutMusic && (NOT_A_TITLE.test(plainQuery) || plainQuery.split(/\s+/).length > 9)) return null;
  return { kind: "play_query", query, platform };
}
