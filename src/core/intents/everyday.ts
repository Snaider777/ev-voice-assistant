import { describeWhen, parseReminderRequest, relativeTime } from "../../tools/productivity/when.js";
import { commandBody, commandText, fold, phraseOf, plainWords } from "../text.js";
import type { IntentContext, ToolIntent } from "./types.js";

/** Reminders, notes and weather. */
export function detectEverydayIntent(input: string, ctx: IntentContext = {}): ToolIntent | null {
  return reminder(input, ctx) ?? note(input) ?? weather(input, ctx);
}

/** "Recuérdame cómo se llama el restaurante" wants an answer, not a notice. */
const ASKS_SOMETHING = /^(?:qué|c[oó]mo|cu[aá]l(?:es)?|cu[aá]ndo|d[oó]nde|qui[eé]n(?:es)?|cu[aá]nt[oa]s?|por\s+qué)(?![\p{L}])/iu;

/** Asked when the user wants a notice that repeats, which EV cannot do. */
export function onlyOnce(text: string, when?: string): string {
  return when ? `Solo puedo avisarte una vez: ${when}, "${text}". ¿Lo creo?` : "Solo puedo avisarte una vez. ¿Para cuándo te lo recuerdo?";
}

function reminder(input: string, { now = new Date(), timeZone }: IntentContext): ToolIntent | null {
  const text = commandText(input);
  const request = parseReminderRequest(text, { now, timeZone });
  if (request) {
    const { at, text: what, repeats } = request;
    if (!at && ASKS_SOMETHING.test(what)) return null;
    // Seconds matter in "en un minuto"; other times are repeated as understood
    const when = at ? (relativeTime(text) ?? describeWhen(at, { now, timeZone })) : undefined;
    return { name: "create_reminder", args: { text: what, ...(when ? { when } : {}) }, ...(repeats ? { question: onlyOnce(what, when) } : {}) };
  }
  const phrase = phraseOf(input);
  if (/^(?:(?:que|cuales) (?:son mis )?recordatorios(?: (?:tengo|hay)(?: pendientes)?)?|(?:lista(?:me)?|dime|muestrame|lee(?:me)?) (?:mis |los )?recordatorios|mis recordatorios)$/.test(phrase)) {
    return { name: "list_reminders", args: {} };
  }
  const gone = /^(?:borra|elimina|cancela|quita)\s+(?:el\s+|mi\s+)?recordatorio\s+(?:del?\s+|para\s+|sobre\s+)?(.+)$/i.exec(commandBody(input));
  return gone ? { name: "delete_reminder", args: { text: gone[1]! } } : null;
}

/** "Anota esto": the words that matter are somewhere else. */
const NO_NOTE = /^(?:(?:l[oa]s?|eso|esto|(?:lo )?siguiente)(?: |$))?(?:para (?:los dos|ambos|todos))?$|^que$/;

function note(input: string): ToolIntent | null {
  const text = commandBody(input);
  const phrase = phraseOf(input);
  if (/^(?:que notas tengo|(?:lista(?:me)?|dime|muestrame|lee(?:me)?) (?:mis |las )?notas|mis notas)$/.test(phrase)) return { name: "list_notes", args: {} };
  const search = /^(?:busca\s+en\s+mis\s+notas|qu[eé]\s+notas\s+tengo\s+(?:sobre|del?))\s+(.+)$/i.exec(text);
  if (search) return { name: "list_notes", args: { query: search[1]! } };
  const gone = /^(?:borra|elimina)\s+(?:la\s+|mi\s+)?nota\s+(?:del?\s+|sobre\s+|que\s+dice\s+)?(.+)$/i.exec(text);
  if (gone) return { name: "delete_note", args: { text: gone[1]! } };

  const made =
    /^(?:toma|crea|haz|guarda|agrega|a[ñn]ade|escribe)(?:me)?\s+(?:una\s+)?nota(\s+(?:compartida|para\s+(?:los\s+dos|ambos|todos)))?\s*(?:que\s+diga\s*:?|de\s+que|con|:|,)\s*(.+)$/i.exec(text) ??
    /^(?:an[oó]ta|ap[uú]nta)r?(?:me)?(?![\p{L}])(?:\s+por\s+favor)?(\s+para\s+(?:los\s+dos|ambos|todos))?\s*(?:(?:por\s+)?ah[ií]\s+)?(?:lo\s+siguiente\s*:?|esto\s*:|que\s|:|,)?\s*(.+)$/iu.exec(text);
  return made && made[2]!.length > 1 && !NO_NOTE.test(phraseOf(made[2]!)) ? { name: "create_note", args: { text: made[2]!, ...(made[1] ? { shared: true } : {}) } } : null;
}

const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const DAY = `hoy|ahora|manana|pasado manana|esta (?:tarde|noche|manana)|(?:el |este )?(?:${WEEKDAYS.join("|")})`;
const WEATHER =
  /^(?:(?:(?:dime|dame|como esta|cual es|que tal|como va a estar) )?(?:el )?(?:clima|pronostico(?: del tiempo)?)|que (?:tiempo|clima|temperatura) (?:hace|hay|hara|va a hacer|tenemos)|(?:que|a que) temperatura (?:hay|estamos|esta)|cuantos grados (?:hay|hace)|(?:va a|ira a) llover|(?:hace|hara|va a hacer) (?:mucho )?(?:frio|calor))(?= |$)/;

/** Only complete weather questions; the place keeps its accents. */
function weather(input: string, { now = new Date(), timeZone }: IntentContext): ToolIntent | null {
  const phrase = phraseOf(input);
  const head = WEATHER.exec(phrase);
  if (!head) return null;
  let rest = phrase.slice(head[0].length).trim();
  const start = head[0].split(" ").length;
  const words = plainWords(input).split(" ").slice(start);

  let daysAhead: number | undefined;
  const dayAt = new RegExp(`(?:^|\\s)(?:para )?(${DAY})(?=\\s|$)`).exec(rest);
  if (dayAt) {
    daysAhead = daysUntil(dayAt[1]!, now, timeZone);
    const before = rest.slice(0, dayAt.index).split(" ").filter(Boolean).length;
    words.splice(before, dayAt[0].trim().split(" ").length);
    rest = words.map(fold).join(" ");
  }
  const place = /^(?:en|de|para) (?:la ciudad de )?(.+)$/.exec(rest);
  // Something else was said: "el clima laboral", "qué tiempo hace que nos conocemos", "en la costa el fin de semana"
  if ((rest && !place) || /\b(?:semana|mes|dias?|horas?|proxim[oa]s?|cuando|a las)\b/.test(place?.[1] ?? "")) return null;
  const name = place ? words.slice(-place[1]!.split(" ").length).join(" ") : undefined;
  return { name: "get_weather", args: { ...(name ? { place: name } : {}), ...(daysAhead ? { daysAhead } : {}) } };
}

function daysUntil(day: string, now: Date, timeZone?: string): number {
  if (day === "manana") return 1;
  if (day === "pasado manana") return 2;
  const wanted = WEEKDAYS.findIndex((d) => day.endsWith(d));
  if (wanted < 0) return 0;
  const today = WEEKDAYS.indexOf(fold(now.toLocaleDateString("es", { weekday: "long", ...(timeZone ? { timeZone } : {}) })));
  return (wanted - today + 7) % 7;
}
