/**
 * Understands when a reminder is due: "en 10 minutos", "mañana a las 9",
 * "el lunes a las 5 de la tarde", "el 5 de enero", or an ISO date sent by a model.
 */

export interface WhenOptions {
  now: Date;
  /** IANA time zone; the system's when omitted. */
  timeZone?: string | undefined;
}

export interface WhenMatch {
  at: Date;
  /** The sentence without the words that said when. */
  rest: string;
}

interface Wall {
  year: number;
  month: number; // 1..12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const NUMBERS: Record<string, number> = {
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  "un par de": 2, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veinticinco: 25, treinta: 30, "treinta y cinco": 35, cuarenta: 40, "cuarenta y cinco": 45,
  cincuenta: 50, "cincuenta y cinco": 55, sesenta: 60, noventa: 90,
};
const NUM = `(\\d{1,4}|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join("|")})`;
const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

const DEFAULT_HOUR = 9;
const PART_HOUR: Record<string, number> = { manana: 9, tarde: 16, noche: 20, madrugada: 5 };

const ISO = /\b(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?(?!\d)/i;
/** Minutes that can go without the word: "en dos horas y veinte", but not "en una hora y dos llamadas". */
const BARE_MINUTES = "(?:\\d{2}|(?:treinta|cuarenta|cincuenta)(?: y cinco)?|veinticinco|veinte|quince|diez|cinco)(?![\\w:])";
const RELATIVE = new RegExp(
  [
    "(?<piece>media|un\\s+cuarto\\s+de|tres\\s+cuartos\\s+de)\\s+hora",
    "hora\\s+y\\s+(?<past>media|cuarto)",
    `(?<hours>${NUM})\\s+horas?(?:\\s+(?:(?:y|con)\\s+)?(?<extra>media|cuarto|${NUM}(?=\\s+minutos?)|${BARE_MINUTES})(?:\\s+minutos?)?)?`,
    `(?<amount>${NUM})\\s+(?<unit>segundos?|minutos?|mins?|dias?|semanas?)(?<half>\\s+y\\s+medi[oa])?`,
  ]
    .map((words) => `\\b(?:en|dentro de)\\s+${words}\\b`)
    .join("|"),
);
const UNIT_MS: Record<string, number> = { seg: 1000, min: 60_000, dia: 86_400_000, sem: 7 * 86_400_000 };
const PIECES: Record<string, number> = { me: 30, un: 15, tr: 45 };
const PART = "(?:\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)(?![a-z])|\\s+(?:de|en|por)\\s+la\\s+(manana|tarde|noche|madrugada)\\b)?";
const CLOCK = new RegExp(
  `\\b(?:a|para)\\s+las?\\s+${NUM}(?::(\\d{2})|\\s+(?:y\\s+(media|cuarto|${NUM})|(menos)\\s+(cuarto|${NUM})))?(?:\\s*(?:horas|hrs?|h)\\b)?(?:\\s+en\\s+punto)?${PART}`,
);
const BARE_CLOCK = new RegExp(`\\b(\\d{1,2})(?::(\\d{2}))${PART}|\\b(\\d{1,2})\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)(?![a-z])`);
const NOON = /\b(?:al?\s+)?(mediodia|medio dia|medianoche|media noche)\b/;
const PART_OF_DAY = /\b(?:(?:por|en|de)\s+la\s+(manana|tarde|noche|madrugada)|esta\s+(manana|tarde|noche|madrugada)|(hoy|manana)\s+(noche|tarde))\b/;
const DATE = new RegExp(`\\b(?:para\\s+)?(?:el\\s+)?(?:dia\\s+)?(\\d{1,2}|primero)\\s+de\\s+(${MONTHS.join("|")}|setiembre)(?:\\s+(?:de|del)\\s+(\\d{4}))?\\b`);
const NUMERIC_DATE = /\b(?:para\s+)?(?:el\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?!\d)/;
const WEEKDAY = new RegExp(`\\b(?:para\\s+)?(?:(?:el|este)\\s+)?(proximo\\s+)?(${WEEKDAYS.join("|")})(\\s+que\\s+viene|\\s+proximo)?\\b`);
const NEAR_DAY = /\b(?:para\s+)?(pasado\s+manana|manana|hoy)\b/;
const REPEATED = new RegExp(
  [
    "(?:(?:todas|por|en) las|cada) (?<part>manana|tarde|noche)s?",
    `(?:(?:todos )?los|cada) (?<day>${WEEKDAYS.join("|")})s?`,
    "(?:(?:todos )?los|cada) fin(?:es)? de semana|de lunes a (?:viernes|sabado|domingo)|entre semana",
    `cada (?:${NUM} |media )?(?:minutos?|horas?|dias?|semanas?|mes(?:es)?|anos?)`,
    "todos los (?:dias|meses|anos)|todas las (?:horas|semanas)|a diario|diariamente|semanalmente|mensualmente",
    // Only at the start: "el reporte diario" is one report
    "^diario",
  ]
    .map((words) => `\\b(?:${words.replace(/ /g, "\\s+")})\\b`)
    .join("|"),
  "g",
);

/** Finds the time in a sentence. Null when it says no time, or one that does not exist or already passed. */
export function extractWhen(input: string, opts: WhenOptions): WhenMatch | null {
  const timeZone = opts.timeZone?.trim() || undefined;
  const text = input.normalize("NFC");
  // Same length as `text`, so what matches in one can be cut from the other
  let work = foldKeepingLength(text);
  const cut = (pattern: RegExp): RegExpExecArray | null => {
    const m = pattern.exec(work);
    if (m) work = work.slice(0, m.index) + "\u0000".repeat(m[0].length) + work.slice(m.index + m[0].length);
    return m;
  };
  const finish = (at: Date | null): WhenMatch | null =>
    at && at.getTime() > opts.now.getTime() ? { at, rest: remaining(text, work) } : null;

  const today = toWall(opts.now, timeZone);

  const iso = cut(ISO);
  if (iso) {
    const wall: Wall = {
      year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]),
      hour: iso[4] ? Number(iso[4]) : DEFAULT_HOUR, minute: Number(iso[5] ?? 0), second: Number(iso[6] ?? 0),
    };
    if (!isValid(wall)) return null;
    return finish(iso[7] ? new Date(Date.parse(isoText(wall) + normalizeOffset(iso[7]))) : fromWall(wall, timeZone));
  }

  let day: Wall | null = null;
  const relative = cut(RELATIVE)?.groups;
  if (relative) {
    const { piece, past, hours, extra, amount, unit = "", half } = relative;
    if (/^(?:dia|semana)/.test(unit) && !half) {
      day = addDays(today, toNumber(amount!) * (unit.startsWith("semana") ? 7 : 1));
    } else {
      const minutes = piece ? PIECES[piece.slice(0, 2)]! : toNumber(hours ?? "una") * 60 + toMinutes(extra ?? past ?? "0");
      const ms = amount ? (toNumber(amount) + (half ? 0.5 : 0)) * UNIT_MS[unit.slice(0, 3)]! : minutes * 60_000;
      return finish(new Date(opts.now.getTime() + ms));
    }
  }
  const fromRelativeDays = day !== null;

  // The clock goes first: in "a las 9 de la mañana", "mañana" is not a day
  let hour: number | null = null;
  let minute = 0;
  let certain = false; // the user said am/pm or part of the day, or a 24 h time
  const clock = cut(CLOCK);
  if (clock) {
    hour = toNumber(clock[1]!);
    if (clock[2]) minute = Number(clock[2]);
    else if (clock[3]) minute = toMinutes(clock[3]);
    else if (clock[5]) { minute = 60 - toMinutes(clock[6]!); hour -= 1; }
    [hour, certain] = applyPart(hour, clock[8] ?? clock[9]);
  } else {
    const noon = cut(NOON);
    const bare = noon ? null : cut(BARE_CLOCK);
    if (noon) {
      hour = /noche/.test(noon[1]!) ? 24 : 12;
      certain = true;
    } else if (bare) {
      hour = Number(bare[1] ?? bare[5]);
      minute = Number(bare[2] ?? 0);
      [hour, certain] = applyPart(hour, bare[3] ?? bare[4] ?? bare[6]);
    }
  }

  let spokenToday = false;
  const part = cut(PART_OF_DAY);
  if (part) {
    const name = (part[1] ?? part[2] ?? part[4])!;
    if (part[2] || part[3] === "hoy") { day ??= today; spokenToday = true; }
    if (part[3] === "manana") day ??= addDays(today, 1);
    if (hour === null) { hour = PART_HOUR[name]!; certain = true; }
    else if (!certain) [hour, certain] = applyPart(hour, name);
  }

  if (!day) {
    const date = cut(DATE);
    const numeric = date ? null : cut(NUMERIC_DATE);
    if (date || numeric) {
      const dayNumber = date ? (date[1] === "primero" ? 1 : Number(date[1])) : Number(numeric![1]);
      const month = date ? (date[2] === "setiembre" ? 9 : MONTHS.indexOf(date[2]!) + 1) : Number(numeric![2]);
      const year = date?.[3] ?? numeric?.[3];
      const wall: Wall = { ...today, year: year ? Number(year) : today.year, month, day: dayNumber };
      if (!year && month * 100 + dayNumber < today.month * 100 + today.day) wall.year += 1;
      if (!isValid(wall)) return null;
      day = wall;
    }
  }
  if (!day) {
    const near = cut(NEAR_DAY);
    if (near) {
      spokenToday = near[1] === "hoy";
      day = addDays(today, spokenToday ? 0 : near[1] === "manana" ? 1 : 2);
    }
  }
  if (!day) {
    const weekday = cut(WEEKDAY);
    if (weekday) {
      const ahead = (WEEKDAYS.indexOf(weekday[2]!) - weekdayOf(today) + 7) % 7;
      day = addDays(today, ahead === 0 ? 7 : ahead);
    }
  }

  if (hour === null && !day) return null;
  if (hour !== null && (hour < 0 || hour > 24 || minute > 59 || (hour === 24 && minute > 0))) return null;

  if (!day || spokenToday) {
    if (hour === null) return null; // "hoy" alone does not say when
    // "a las 5": the next 5 o'clock, morning or afternoon
    const candidates = !certain && hour >= 1 && hour <= 12 ? [hour % 12, (hour % 12) + 12] : [hour];
    if (!spokenToday) candidates.push(...candidates.map((h) => h + 24));
    for (const h of candidates) {
      const at = fromWall(atHour(today, h, minute), timeZone);
      if (at && at.getTime() > opts.now.getTime()) return finish(at);
    }
    return null;
  }
  if (hour === null) return finish(fromWall(fromRelativeDays ? day : atHour(day, DEFAULT_HOUR, 0), timeZone));
  // "mañana a las 3" means the afternoon; "mañana a las 8", the morning
  if (!certain && hour >= 1 && hour <= 6) hour += 12;
  return finish(fromWall(atHour(day, hour, minute), timeZone));
}

/** "En dos horas y media", in the user's words. Null when the sentence says an hour or a day instead. */
export function relativeTime(input: string): string | null {
  const text = input.normalize("NFC");
  const m = RELATIVE.exec(foldKeepingLength(text));
  return m && !/^(?:dia|semana)/.test(m.groups!.unit ?? "") ? text.slice(m.index, m.index + m[0].length) : null;
}

/** "Todos los lunes a las 9" → "el lunes a las 9". Null when nothing repeats. */
export function withoutRepetition(input: string): string | null {
  const text = input.normalize("NFC").trim();
  let once = "";
  let from = 0;
  for (const m of foldKeepingLength(text).matchAll(REPEATED)) {
    const { part, day } = m.groups!;
    once += text.slice(from, m.index) + (part ? `por la ${part === "manana" ? "mañana" : part}` : day ? `el ${day}` : "");
    from = m.index + m[0].length;
  }
  return from > 0 ? (once + text.slice(from)).replace(/\s+/g, " ").trim() : null;
}

const REMIND_ME =
  /^(?:(?:oye|hola|hey)\s+)?(?:ev[\s,]+)?(?:por favor[\s,]+)?(?:(?:puedes|podrias)\s+)?(?:recuerdame|recordame|recordarme|avisame|avisarme|(?:ponme|pon|crea|creame|agrega|anade|programa)\s+un\s+recordatorio)\b/;

/**
 * "Recuérdame llamar al dentista mañana a las 9" → text and time.
 * `at` is null when the sentence does not say when; `repeats` when it asks for more than one notice.
 * Null when it is not a reminder request.
 */
export function parseReminderRequest(input: string, opts: WhenOptions): { text: string; at: Date | null; repeats: boolean } | null {
  const text = input.normalize("NFC").trim();
  const head = REMIND_ME.exec(foldKeepingLength(text));
  if (!head) return null;
  const said = text.slice(head[0].length);
  const once = withoutRepetition(said);
  const body = once ?? said;
  const when = extractWhen(body, opts);
  const cleaned = (when?.rest ?? body)
    .replace(/^[\s,.:;]*(?:(?:que|de|para)\s+)*/i, "")
    .replace(/[\s,.;:?!]*(?:por favor)?[\s,.;:?!]*$/i, "");
  return { text: cleaned, at: when?.at ?? null, repeats: once !== null };
}

/** "hoy a las 17:00", "mañana a las 5:00 de la mañana", "el lunes 5 de enero a las 9:00" */
export function describeWhen(at: Date, opts: WhenOptions): string {
  const timeZone = opts.timeZone?.trim() || undefined;
  const due = toWall(at, timeZone);
  const today = toWall(opts.now, timeZone);
  const days = Math.round((Date.UTC(due.year, due.month - 1, due.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86_400_000);
  // "Mañana a las 5:00" alone would be read back as the afternoon
  const early = due.hour >= 1 && due.hour <= 6 ? " de la mañana" : "";
  const time = `${due.hour === 1 ? "a la" : "a las"} ${due.hour}:${String(due.minute).padStart(2, "0")}${early}`;
  if (days === 0) return `hoy ${time}`;
  if (days === 1) return `mañana ${time}`;
  const names = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  const year = due.year === today.year ? "" : ` de ${due.year}`;
  return `el ${names[weekdayOf(due)]!} ${due.day} de ${MONTHS[due.month - 1]!}${year} ${time}`;
}

function foldKeepingLength(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) out += text[i]!.normalize("NFD")[0]!.toLowerCase()[0]!;
  return out;
}

function remaining(text: string, work: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) out += work[i] === "\u0000" ? " " : text[i]!;
  return out.replace(/\s+([,.;:?!])/g, "$1").replace(/\s+/g, " ").replace(/^[\s,.;:]+|[\s,;:]+$/g, "");
}

function toNumber(word: string): number {
  return /^\d+$/.test(word) ? Number(word) : NUMBERS[word]!;
}

function toMinutes(word: string): number {
  return word === "media" ? 30 : word === "cuarto" ? 15 : toNumber(word);
}

/** Applies am/pm or part of the day to an hour. The flag says whether it is now unambiguous. */
function applyPart(hour: number, part: string | undefined): [number, boolean] {
  if (!part) return [hour, hour === 0 || hour > 12];
  if (hour > 12) return [hour, true];
  const p = part.replace(/[.\s]/g, "");
  if (p === "am" || p === "manana" || p === "madrugada") return [p === "manana" ? hour : hour % 12, true];
  if (p === "noche" && hour === 12) return [24, true];
  return [hour === 12 ? 12 : hour + 12, true];
}

function atHour(day: Wall, hour: number, minute: number): Wall {
  return { ...addDays(day, Math.floor(hour / 24)), hour: hour % 24, minute, second: 0 };
}

function addDays(w: Wall, days: number): Wall {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return { ...w, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function weekdayOf(w: Wall): number {
  return new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
}

function isValid(w: Wall): boolean {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day));
  return d.getUTCMonth() === w.month - 1 && d.getUTCDate() === w.day && w.hour < 24 && w.minute < 60 && w.second < 60;
}

function isoText(w: Wall): string {
  const p = (n: number, len = 2): string => String(n).padStart(len, "0");
  return `${p(w.year, 4)}-${p(w.month)}-${p(w.day)}T${p(w.hour)}:${p(w.minute)}:${p(w.second)}`;
}

function normalizeOffset(offset: string): string {
  return /^z$/i.test(offset) ? "Z" : offset.includes(":") ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`;
}

function toWall(date: Date, timeZone: string | undefined): Wall {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(date);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)!.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Wall-clock time in a zone → instant. Two passes settle the offset around daylight-saving changes. */
function fromWall(w: Wall, timeZone: string | undefined): Date | null {
  const target = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  if (Number.isNaN(target)) return null;
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const seen = toWall(new Date(guess), timeZone);
    guess += target - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
  }
  return new Date(guess);
}
