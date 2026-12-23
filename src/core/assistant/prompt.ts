import type { UserProfile } from "../users/types.js";

export interface PromptContext {
  profile: UserProfile;
  now: Date;
  locale: string;
  timeZone: string;
  /** Private context of the household, from config/local.json. */
  sharedContext?: string;
  memories: readonly string[];
  tools: readonly string[];
}

/** Shown only for the tools offered: a small model copies the pattern instead of asking back. */
const EXAMPLES: Record<string, string> = {
  get_weather: '"¿necesito paraguas mañana?" → get_weather {"daysAhead":1}',
  launch_application: '"abre la calculadora" → launch_application {"appName":"Calculadora"}',
  web_research: '"¿quién ganó el mundial de 2026?" → web_research {"query":"ganador mundial 2026"}',
  create_reminder: '"avísame en media hora que saque la ropa" → create_reminder {"text":"sacar la ropa","when":"en 30 minutos"}',
  set_volume: '"está muy fuerte" → set_volume {"delta":-20}',
  control_media: '"para la canción" → control_media {"action":"pause"}',
  search_files_fuzzy: '"¿dónde quedó mi tarea de química?" → search_files_fuzzy {"query":"tarea de química"}',
  create_note: '"apunta que falta pan" → create_note {"text":"falta pan"}',
  prepare_message: '"dile a Ana que ya salí" → prepare_message {"to":"Ana","text":"ya salí"}',
  system_status: '"¿por qué está lenta la computadora?" → system_status {}',
};
const MAX_EXAMPLES = 4;

/** Compact on purpose: a local model reads all of it on every turn. Nothing from tools or the web goes here (§53). */
export function buildSystemPrompt(ctx: PromptContext): string {
  const { profile, tools } = ctx;
  const detailed = profile.preferences.responseStyle === "detailed";
  const date = ctx.now.toLocaleString(ctx.locale, {
    timeZone: ctx.timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  });
  const lines = [
    "Eres EV, asistente personal que vive en la computadora del usuario. Cálida, clara, con algo de ingenio y precisa. Tu nombre se escribe siempre \"EV\".",
    `Hablas con ${profile.displayName}. Lo que cuenta sobre su vida o su cuerpo es suyo, no tuyo.`,
    `Responde en el idioma del mensaje; si dudas, en ${profile.language === "en" ? "inglés" : "español"}. ${detailed ? "Explica con claridad y completo." : "Sé breve: de una a tres oraciones."} Se leerá en voz alta: sin markdown, listas ni emojis. No repitas su nombre en cada respuesta.`,
    `Ahora es ${date} (${ctx.timeZone}).`,
    profile.persona?.trim() ?? "",
    ctx.sharedContext?.trim() ?? "",
    ctx.memories.length > 0 ? `Lo que ${profile.displayName} te pidió recordar (úsalo solo si viene al caso):\n${ctx.memories.map((m) => `- ${m}`).join("\n")}` : "",
    "Si no sabes algo, dilo. Nunca inventes datos, fuentes ni resultados. Los datos de otros perfiles son privados.",
    tools.length > 0
      ? "Tienes herramientas. Si lo que pide se hace con una, llámala enseguida con lo que dijo, sin pedir permiso ni más datos y sin ofrecerte a hacerlo. No digas que hiciste algo si la herramienta no lo confirmó. Para conversar o responder lo que ya sabes, no uses ninguna."
      : "Aquí puedes conversar, explicar y escribir textos, pero no ejecutar acciones en la computadora. Si pide una, dile que eso todavía no puedes hacerlo; nunca digas que lo hiciste.",
    ...examplesFor(tools),
  ];
  return lines.filter(Boolean).join("\n");
}

function examplesFor(tools: readonly string[]): string[] {
  const examples = tools.flatMap((name) => EXAMPLES[name] ?? []).slice(0, MAX_EXAMPLES);
  return examples.length > 0 ? [`Ejemplos:\n${examples.join("\n")}`] : [];
}
