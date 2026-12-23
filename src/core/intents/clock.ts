import { phraseOf } from "../text.js";

export type ClockQuestion = "time" | "date" | "day" | "month" | "year";

const ASK = "(?:(?:dime|decir(?:me)?|me dices|me das|dar(?:me)?|sabes|digame|quiero saber) )?";
const END = "(?: (?:ahora|ahorita|ya|exactamente|exacta))?$";
const QUESTIONS: Array<[ClockQuestion, RegExp]> = [
  ["time", new RegExp(`^${ASK}(?:(?:la )?hora(?: actual)?|que horas? (?:es|son|tienes)|tienes (?:la )?hora|cual es la hora|what time is it)${END}`)],
  ["day", new RegExp(`^${ASK}(?:que dia (?:es|estamos)(?: hoy)?|a que dia estamos(?: hoy)?|que dia de la semana es(?: hoy)?)${END}`)],
  ["date", new RegExp(`^${ASK}(?:que fecha (?:es|tenemos)(?: hoy)?|(?:la )?fecha(?: (?:de hoy|actual))?|cual es la fecha(?: de hoy)?|a (?:como|que fecha) estamos(?: hoy)?|la fecha y (?:la )?hora|what day is it)${END}`)],
  ["month", new RegExp(`^${ASK}(?:en )?que mes (?:es|estamos)(?: hoy)?${END}`)],
  ["year", new RegExp(`^${ASK}(?:en )?que ano (?:es|estamos)(?: hoy)?${END}`)],
];

/** Only complete clock questions: "ahora cuéntame un chiste" or "¿qué año se fundó Google?" are for the model. */
export function clockQuestion(input: string): ClockQuestion | null {
  const phrase = phraseOf(input);
  return QUESTIONS.find(([, re]) => re.test(phrase))?.[0] ?? null;
}

/** The clock answers in the language of the question (§16). */
export function clockLocale(input: string, locale: string): string {
  if (!/^what /.test(phraseOf(input))) return locale;
  return locale.startsWith("en") ? locale : "en-US";
}

export function clockAnswer(question: ClockQuestion, now: Date, fmt: { locale: string; timeZone: string }): string {
  const { locale, timeZone } = fmt;
  const date = (options: Intl.DateTimeFormatOptions): string => now.toLocaleDateString(locale, { timeZone, ...options });
  const time = now.toLocaleTimeString(locale, { timeZone, hour: "numeric", minute: "2-digit", hour12: true });
  if (locale.startsWith("en")) {
    const today = date({ weekday: "long", month: "long", day: "numeric", year: "numeric" });
    return { time: `It's ${time}.`, day: `Today is ${today}.`, date: `Today is ${today}. It's ${time}.`, month: `It's ${date({ month: "long", year: "numeric" })}.`, year: `It's ${date({ year: "numeric" })}.` }[question];
  }
  const verb = /^1:/.test(time) ? "Es la" : "Son las";
  switch (question) {
    case "time":
      return `${verb} ${time}.`.replace(/\.\.$/, "."); // "p. m.." → "p. m."
    case "day":
      return `Hoy es ${date({ weekday: "long" })}, ${date({ day: "numeric", month: "long" })}.`;
    case "date":
      return `Hoy es ${date({ weekday: "long", day: "numeric", month: "long", year: "numeric" })}. ${verb} ${time}.`.replace(/\.\.$/, ".");
    case "month":
      return `Estamos en el mes de ${date({ month: "long" })} de ${date({ year: "numeric" })}.`;
    case "year":
      return `Estamos en el año ${date({ year: "numeric" })}.`;
  }
}
