import type { UserPreferences } from "../users/types.js";
import { commandBody, fold } from "../text.js";
import type { ToolIntent } from "./types.js";

const SEARCH = /^(?:busca(?:r|me)?|b[uú]scame|investiga(?:r|me)?|averigua(?:r|me)?|search(?:\s+for)?|look\s+up)\s+(?:en\s+(?:internet|la\s+web|l[ií]nea)\s+)?(.+)$/i;
/** Handled by other rules: own files, music, conversations, or a search shown in the browser. */
const NOT_THE_WEB =
  /^(?:mis?|el\s+archivo|un\s+archivo|la\s+conversaci[oó]n|el\s+chat|en\s+(?:mis?|el|la)\s)|\s+en\s+(?:google|brave|el\s+navegador|you\s*tube|spotify|chat\s*gpt|gemini|github|mis?\s+\S+)$/i;
/** Facts that change: the model's own knowledge is not enough. */
const FRESH =
  /^(?:(?:dime|dame|sabes|cual|cuales|que|quien|cuanto|cuando|a cuanto|como va|como van|hay)\b.*)?\b(?:precios? (?:actual(?:es)? )?(?:de|del)|cuanto (?:cuesta|vale|cuestan|valen)|a cuanto esta|noticias|cotizacion|tipo de cambio|ultima version|quien gano|cuando juega|resultados? (?:de|del) (?:partido|la eleccion|las elecciones|la jornada))\b/;
const DETAILED = /\b(?:detallad[oa]|detallista|en\s+detalle|con\s+detalle|a\s+fondo|extens[oa]|explicad[oa])\b/i;
const BRIEF = /\b(?:breve(?:mente)?|corto|resumid[oa]|concis[oa]|en\s+pocas\s+palabras)\b/i;

/** Searches asked for by name, plus questions about prices, news or results. */
export function detectWebIntent(input: string, preferences?: Pick<UserPreferences, "responseStyle">): ToolIntent | null {
  const text = commandBody(input);
  const read = /^lee(?:me)?\s+(?:la\s+p[aá]gina\s+)?(https?:\/\/\S+)$/i.exec(text);
  if (read) return { name: "read_webpage", args: { url: read[1]! } };
  const explain = /^(?:resume(?:me)?|resumir|expl[ií]came|qu[eé]\s+dice|de\s+qu[eé]\s+(?:trata|habla|va))\s+(?:[^,.;:]*\s)?(https?:\/\/\S+)$/i.exec(text);
  if (explain) return { name: "read_webpage", args: { url: explain[1]! }, explain: true };

  const asked = SEARCH.exec(text)?.[1]?.trim();
  if (asked ? asked.length < 2 || NOT_THE_WEB.test(asked) : !FRESH.test(fold(text))) return null;
  const detailed = DETAILED.test(text) || (!BRIEF.test(text) && preferences?.responseStyle === "detailed");
  return { name: "web_research", args: { query: asked ?? text, ...(detailed ? { detailed: true } : {}) } };
}
