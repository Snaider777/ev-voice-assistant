import { randomUUID } from "node:crypto";
import { commandBody, fold } from "../text.js";
import type { TaskPlan, TaskStep } from "./types.js";

const NUMBERS: Record<string, number> = { dos: 2, tres: 3, cuatro: 4, cinco: 5 };
const MAX_ITEMS = 4;
const MAX_PAGES = 5;

const RESEARCH = /^(?:investiga(?:r|me)?|busca(?:r|me)?|averigua(?:r|me)?|compara(?:r|me)?)\s+/i;
const PAGES = "(?:(?:las|sus|esas)\\s+)?(?:p[aá]ginas|pesta[ñn]as|fuentes|webs?|sitios|opciones|resultados)";
/** "déjame abiertas las páginas", "ábrelas", "abre la primera" at the end of the request. */
const OPEN = new RegExp(
  `[\\s,]+(?:y\\s+|luego\\s+|despu[eé]s\\s+)*(?:(?:d[eé]ja(?:me)?|[aá]bre(?:me)?)\\s+(?:abiert[ao]s\\s+)?${PAGES}(?:\\s+abiert[ao]s)?|d[eé]ja(?:las|los|melas|melos)\\s+abiert[ao]s|[aá]bre(?:me)?(?:las|los)|[aá]bre(?:me)?\\s+((?:la|el)\\s+primer[ao]))(?:\\s+en\\s+(?:el\\s+navegador|pesta[ñn]as))?$`,
  "i",
);
const COMPARE = /[\s,]+(?:y\s+|luego\s+|despu[eé]s\s+)*comp[aá]ra(?:las|los|me|melas|melos)?\b\s*(.*)$/i;
const FILLER = /^(?:informaci[oó]n\s+(?:sobre|de|acerca\s+de)\s+|sobre\s+|acerca\s+de\s+|qu[eé]\s+es\s+)/i;
const COUNT = /^(dos|tres|cuatro|cinco|[2-5])\s+(?:(?:mejores|buenas|buenos)\s+)?(.+)$/i;
/** "tres opciones" says nothing about what to look for. */
const NO_TOPIC = /^(?:las?\s+|los\s+)?(?:opciones|cosas|alternativas|resultados|eso|esto|ellas|ellos|esas|esos|esas\s+opciones)?$/i;

export interface ResearchGoal {
  topic: string;
  /** "React, Vue y Svelte" → each one is searched on its own. */
  items: string[];
  /** "compara precios" → "precios". */
  aspect: string;
  compare: boolean;
  open: boolean;
  count: number;
}

/** Turns a request that needs several tools into steps. Everything comes from what the user said (§36). */
export class Planner {
  /** Null when the request is not a multi-step task: it goes to the model instead. */
  plan(input: string): TaskPlan | null {
    const goal = parseResearchGoal(input);
    if (!goal) return null;
    const steps: TaskStep[] = searchesFor(goal).map((query) => step({ title: `Buscar ${query}`, kind: "tool", tool: "web_research", args: { query } }));
    if (goal.compare) steps.push(step({ title: `Comparar ${goal.topic}${goal.aspect ? ` por ${goal.aspect}` : ""}`, kind: "compare" }));
    if (goal.open) steps.push(step({ title: "Abrir las páginas encontradas", kind: "open_sources", count: goal.count }));
    return steps.length > 1 ? { goal: commandBody(input), steps } : null;
  }

  isMultiStep(input: string): boolean {
    return this.plan(input) !== null;
  }
}

export function parseResearchGoal(input: string): ResearchGoal | null {
  const text = commandBody(input);
  const verb = RESEARCH.exec(text);
  if (!verb) return null;
  let rest = ` ${text.slice(verb[0].length)}`;
  const opening = OPEN.exec(rest);
  if (opening) rest = rest.slice(0, opening.index);
  const open = opening !== null;

  let compare = /^compara/i.test(verb[0]);
  let aspect = "";
  const comparison = COMPARE.exec(rest);
  if (comparison) {
    compare = true;
    aspect = cleanPart(comparison[1]!).replace(/^(?:sus?|los?|las?|el)\s+/i, "");
    rest = rest.slice(0, comparison.index);
  } else if (compare) {
    // "compara los precios de A y B"
    const of = /^\s*(?:los?\s+|las?\s+|el\s+)?(precios?|costos?|caracter[ií]sticas|especificaciones|ventajas|opiniones|rese[ñn]as|rendimiento|bater[ií]as?)\s+(?:del?|entre)\s+(.+)$/i.exec(rest);
    // Comparing two known things needs no search: the model answers it
    if (!of) return null;
    aspect = of[1]!;
    rest = of[2]!;
  }
  if (!compare && !open) return null;

  let topic = cleanPart(rest).replace(FILLER, "");
  const counted = COUNT.exec(topic);
  const asked = counted ? (NUMBERS[fold(counted[1]!)] ?? Number(counted[1])) : 0;
  if (counted) topic = counted[2]!.replace(/^(?:opciones|alternativas)\s+(?:del?|para)\s+/i, "");
  if (topic.length < 2 || NO_TOPIC.test(topic)) return null;

  const items = compare && !counted ? splitItems(topic) : [];
  const count = opening?.[1] ? 1 : Math.min(asked || (items.length > 1 ? items.length : 3), MAX_PAGES);
  return { topic, items: items.length > 1 ? items.slice(0, MAX_ITEMS) : [], aspect, compare, open, count };
}

function searchesFor(goal: ResearchGoal): string[] {
  // "cuál conviene" is a question for the comparison, not something to search
  const aspect = /^(?:cu[aá]l|qu[eé]|si|en\s+qu[eé])\b/i.test(goal.aspect) ? "" : goal.aspect;
  if (goal.items.length > 0) return goal.items.map((item) => (aspect ? `${item} ${aspect}` : item));
  if (!goal.compare) return [goal.topic];
  return [goal.topic, aspect ? `${aspect} ${goal.topic}` : `comparativa ${goal.topic}`];
}

/** Names in a list. "laptops para estudiar y trabajar" is one topic, not two. */
function splitItems(topic: string): string[] {
  const parts = topic.split(/\s*,\s*(?:y\s+)?|\s+(?:y|e|vs\.?|versus|contra)\s+/i).map(cleanPart).filter(Boolean);
  const names = parts.every((p) => p.split(/\s+/).length <= 4 && !/^(?:sus?|unas?|unos?)\s/i.test(p)) && !/\b(?:para|que|con|sobre)\b/i.test(topic);
  return names ? parts : [];
}

function cleanPart(text: string): string {
  return text.replace(/^[\s,.:;]+|[\s,.:;]+$/g, "").replace(/\s+(?:y|e)$/i, "");
}

function step(data: Omit<TaskStep, "id" | "status">): TaskStep {
  return { id: randomUUID(), status: "pending", ...data };
}
