import { isBareOrder } from "./confirmations.js";

/**
 * Small models sometimes answer "Listo, ya lo guardé" without calling the tool. EV must never say that (§14).
 * Only the start of the answer is checked, so a story in the first person is not touched.
 */
const FILLER = "(?:¡?(?:listo|hecho|claro(?: que s[ií])?|perfecto|entendido|de acuerdo|ok|vale|s[ií]|por supuesto|muy bien)[!.,:]*\\s+)*";
const DONE =
  "abr[ií]|envi[eé]|mand[eé]|cre[eé]|guard[eé]|anot[eé]|apunt[eé]|agregu[eé]|a[ñn]ad[ií]|elimin[eé]|borr[eé]|program[eé]|configur[eé]|puse|baj[eé]|sub[ií]|silenci[eé]|activ[eé]|desactiv[eé]|cerr[eé]|reproduje|paus[eé]|descargu[eé]|copi[eé]|mov[ií]|renombr[eé]|cambi[eé]|ajust[eé]|busqu[eé]";
/** "Le aviso a Juan": present tense, as if it were happening. "Te aviso que mañana es feriado" is only information. */
const NOW = "abro|env[ií]o|mando|creo|guardo|anoto|apunto|agrego|borro|elimino|programo|pongo|subo|bajo|cierro|copio|aviso(?!\\s+que)|escribo|busco|reviso|consulto";
const PARTICIPLE = "abierto|enviado|mandado|creado|guardado|anotado|agregado|a[ñn]adido|eliminado|borrado|programado|configurado|puesto|bajado|subido|silenciado|activado|desactivado|cerrado|descargado|copiado|movido|renombrado|cambiado|ajustado";
const DOING = "abriendo|buscando|consultando|enviando|creando|guardando|reproduciendo|poniendo|ajustando|cerrando|activando|programando|descargando|borrando|eliminando";
/** "Voy a buscarlo" is also false when nothing was called: the turn ends there. */
const PROMISE =
  "(?:voy\\s+a|d[eé]jame|perm[ií]teme|procedo\\s+a)\\s+(?:abrir|enviar|mandar|crear|guardar|anotar|buscar|poner|programar|configurar|ajustar|subir|bajar|cerrar|borrar|eliminar|reproducir|consultar|revisar|investigar)(?:te|lo|la|los|las)?\\b|(?:(?:te|le|les|se|lo|la|los|las)\\s+)*(?:abrir|enviar|crear|guardar|anotar|buscar|pondr|programar|recordar|avisar|consultar)[eé](?![\\p{L}])";
const ENGLISH = "(?:done[!,.]*\\s+)?i(?:'ve|\\s+have|'ll|\\s+will)?\\s+(?:just\\s+)?(?:opened|sent|created|saved|added|deleted|closed|scheduled|open|send|create|save|add|delete|close|schedule|remind)\\b";
const CREATIVE = /\b(?:cu[eé]nta|cuento|historia|poema|canci[oó]n|escribe|redacta|inventa|traduce|ejemplo|di[aá]logo)/i;
const CLITIC = "(?:(?:te|le|les|se|lo|la|los|las)\\s+)";
const CLAIM = new RegExp(
  `^${FILLER}(?:${PROMISE}|${ENGLISH}|(?:ya\\s+)?(?:${CLITIC}*(?:${DONE})(?![\\p{L}])|${CLITIC}+(?:${NOW})(?![\\p{L}])|${CLITIC}*he\\s+(?:${PARTICIPLE})\\b|(?:${DOING})\\b|(?:recordatorio|nota|mensaje|archivo|volumen|alarma)\\s+(?:${PARTICIPLE})\\b))`,
  "iu",
);

/** "Listo, ya no tengo guardado el mensaje": the result is told without any verb of action. */
const GONE = /^¡?(?:listo|hecho)[!.,:]*\s+ya\s+no(?![\p{L}])/iu;
/** To an order such as "bórralo", "Listo" or "Ya está" alone already say that it was done. */
const ACCEPTED = /^¡?(?:listo|hecho|ya\s+(?:no\s+)?(?:est[aá]|ha\s+sido|fue))(?![\p{L}])/iu;

export const NOT_DONE = "No llegué a hacer eso. Dímelo de otra forma, por ejemplo «abre la calculadora» o «recuérdame comprar pan en 10 minutos».";

/** True when an answer written without any tool says that something was done. */
export function claimsAction(text: string, request = ""): boolean {
  const answer = text.trim();
  if (isBareOrder(request) && ACCEPTED.test(answer)) return true;
  return (CLAIM.test(answer) || GONE.test(answer)) && !CREATIVE.test(request);
}
