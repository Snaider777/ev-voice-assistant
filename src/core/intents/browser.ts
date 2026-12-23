import type { RiskLevel } from "../permissions/types.js";
import { commandBody, commandText, phraseOf } from "../text.js";
import { normalizeMusicVocabulary } from "./music.js";
import { parseOpen, siteUrl } from "./open.js";

export interface BrowserIntent {
  action: string;
  risk: RiskLevel;
  url?: string;
  query?: string;
  /** Name of the page or conversation, for the answer. */
  title?: string;
  mode?: "paste" | "attachment";
  instruction?: string;
}

/** Includes how the offline recognizer writes the names. */
const GPT = "(?:chat ?gpt|cha ?gpt|chat ?g ?p ?t|chay ?gpt|chet ?gpt)";
const GEMINI = "(?:geminis?|emmy|emi|yemini|llemini|jemini)";
const OPEN = "(?:abre(?:me)?|abrir|abras|ve a|ir a|entra (?:a|en)|muestrame)";
const NEW_CHAT = "(?:un )?(?:chat nuevo|nuevo chat)|(?:una )?(?:nueva conversacion|conversacion nueva)";

/** Actions in EV's browser. Every rule covers the whole sentence, so talking about a site does not open it. */
export function detectBrowserIntent(input: string): BrowserIntent | null {
  const phrase = normalizeMusicVocabulary(phraseOf(input));
  const text = commandBody(input);
  return aiChat(phrase, text) ?? upload(text) ?? navigation(phrase, text) ?? page(input);
}

function aiChat(phrase: string, text: string): BrowserIntent | null {
  const isGemini = new RegExp(`\\b${GEMINI}\\b`).test(phrase);
  const ai = isGemini ? "gemini" : "chatgpt";
  const named = isGemini || new RegExp(`\\b${GPT}\\b`).test(phrase);
  const any = `(?:${GPT}|${GEMINI})`;

  if (new RegExp(`^${OPEN} ${any} y crea(?:r)? (?:${NEW_CHAT})$|^(?:crea(?:r)?|abre|abrir|inicia) (?:${NEW_CHAT}) (?:en|con) ${any}$|^(?:${NEW_CHAT}) (?:en|con) ${any}$`).test(phrase)) {
    return { action: `${ai}_new_chat`, risk: "LOW" };
  }
  const open = new RegExp(`^${OPEN} (?:a )?${any}(?: (?:en |con )?(?:mi |la )?(?:cuenta )?(1|2|uno|dos|primera|segunda)(?: cuenta)?)?$`).exec(phrase);
  if (open) {
    if (!isGemini) return { action: "open_chatgpt", risk: "LOW" };
    return { action: "open_gemini", risk: "LOW", query: /^(?:2|dos|segunda)$/.test(open[1] ?? "") ? "segunda" : "primera" };
  }
  const search = /^(?:busca|abre|encuentra)\s+(?:mi\s+|la\s+|el\s+)?(?:conversaci[oó]n|chat)\s+(?:donde\s+hablamos\s+(?:de|sobre)|que\s+hablamos\s+(?:de|sobre)|sobre|de)\s+(.+?)\s+en\s+\S+(?:\s+gpt)?$/i.exec(text);
  if (search && named) return { action: `${ai}_search`, risk: "LOW", query: search[1]! };
  const model = /^(?:cambia(?:r)?|usa|pon)\s+(?:el\s+)?modelo\s+(?:de\s+gemini\s+)?(?:a(?:l)?\s+)?(.+?)(?:\s+en\s+gemini)?$/i.exec(text);
  if (model && isGemini) return { action: "gemini_model", risk: "LOW", query: model[1]! };

  if (/^(?:desactiva(?:r)? (?:el )?(?:modo )?(?:pensar|thinking|razonamiento)|no uses thinking)(?: en .+)?$/.test(phrase)) return { action: "chatgpt_thinking", risk: "LOW", query: "false" };
  if (/^(?:activa(?:r)? (?:el )?(?:modo )?(?:pensar|thinking|razonamiento)|usa thinking)(?: en .+)?$/.test(phrase)) return { action: "chatgpt_thinking", risk: "LOW", query: "true" };

  const said = `(?: (?:de |en )?${any})?`;
  const read = (query: string, re: string): BrowserIntent | null => (new RegExp(re).test(phrase) ? { action: "read_ai_conversation", risk: "READ_ONLY", query, ...(named ? { url: ai } : {}) } : null);
  return (
    read("summary", `^(?:que dice (?:esta|la) conversacion|de que trata (?:esta|la) conversacion|dime que hemos hablado|resume(?:me)? (?:esta|la) conversacion)${said}$`) ??
    read("latest", `^(?:(?:leeme|lee) el ultimo mensaje|que me (?:dijo|respondio|contesto|recomendo)|que (?:dijo|respondio|contesto) (?=${any}))${said}$`) ??
    read("full", `^(?:leemela completa|lee(?:me)? (?:toda )?la conversacion(?: completa)?)${said}$`)
  );
}

function upload(text: string): BrowserIntent | null {
  const m = /^(pega|sube|adjunta)\s+(?:el\s+(?:archivo|documento)\s+)?(.+?\.[a-z0-9]{1,5})\s+(?:en|a)\s+(chat\s*gpt|gemini)(?:\s+(?:y\s+dile\s+que|con\s+la\s+instrucci[oó]n(?:\s+de)?|pidi[eé]ndole\s+que|para\s+que)\s*(.+))?$/i.exec(text);
  if (!m) return null;
  return {
    action: "inject_file_to_ai",
    risk: "HIGH",
    url: m[2]!,
    query: /gemini/i.test(m[3]!) ? "gemini" : "chatgpt",
    mode: /^pega/i.test(m[1]!) ? "paste" : "attachment",
    ...(m[4] ? { instruction: m[4] } : {}),
  };
}

function navigation(phrase: string, text: string): BrowserIntent | null {
  if (/^(?:reinicia(?:r)?|reabre|reconecta|conecta|activa el modo ev en) (?:el )?(?:navegador|brave|navegador brave)$/.test(phrase)) return { action: "restart_browser", risk: "MEDIUM" };
  if (new RegExp(`^${OPEN} (?:el )?spotify$`).test(phrase)) return { action: "open_spotify", risk: "LOW" };
  if (/^(?:ve|ir|volver|vuelve|regresa(?:r)?) al inicio(?: de youtube)?$|^(?:(?:muestrame|dime|lee(?:me)?) )?(?:mis |las )?recomendaciones de youtube$|^que (?:me )?recomienda youtube$/.test(phrase)) {
    return { action: "youtube_home", risk: "LOW" };
  }
  if (new RegExp(`^(?:${OPEN}|revisa) (?:el )?youtube(?: com)?$`).test(phrase)) return { action: "inspect_youtube", risk: "LOW" };
  const video = /^(?:abre|abrir|entra\s+a|ve\s+a)\s+you\s*tube\s+(?:y\s+(?:pon|busca|reproduce)|para\s+ver)\s+(.+)$/i.exec(text);
  if (video) return { action: "play_music", risk: "LOW", query: video[1]! };

  const browser = /^(?:abre(?:me)?|abrir|abras)\s+(?:el\s+)?(?:navegador(?:\s+brave)?|brave)(?:\s+y\s+busca(?:r)?\s+(.+))?$/i.exec(text);
  if (browser) return browser[1] ? { action: "browser_search_and_open", risk: "LOW", query: browser[1] } : { action: "open_browser", risk: "LOW" };

  const tab = /^(?:(?:abre(?:me)?|abrir|abras)\s+)?(?:una\s+|otra\s+|la\s+)?(?:nueva\s+)?pesta[ñn]a(?:\s+nueva)?(?:\s+(?:con|en|y\s+(?:abre|ve\s+a|entra\s+a)|(y\s+busca))\s+(.+))?$/i.exec(text);
  if (tab && /^(?:abr|nueva|otra)/i.test(text)) {
    const target = tab[2]?.trim();
    if (tab[1]) return { action: "open_tab", risk: "LOW", query: target! };
    const url = target && (siteUrl(target) ?? target.match(/^https?:\/\/\S+$|^\S+\.\S+$/)?.[0]);
    if (!target || url) return { action: "open_tab", risk: "LOW", ...(url ? { url } : {}) };
  }
  if (/^(?:cierra|cerrar|cierre) (?:la |esta |esa )?pestana(?: actual)?$/.test(phrase)) return { action: "close_tab", risk: "LOW" };
  if (new RegExp(`^(?:cierra|cierre|cerrar) (?:a |el )?(?:navegador|brave|${GPT}|${GEMINI})$`).test(phrase)) return { action: "close_browser", risk: "LOW" };
  if (/^(?:vuelve|regresa|ve) (?:a la pagina anterior|atras)$/.test(phrase)) return { action: "go_back", risk: "LOW" };
  if (/^(?:recarga|actualiza|refresca) (?:la |esta )?pagina$/.test(phrase)) return { action: "reload", risk: "LOW" };

  const shown = /^busca(?:r|me)?\s+(.+?)\s+en\s+(?:google|brave|el\s+navegador)$/i.exec(text);
  return shown ? { action: "browser_search", risk: "LOW", query: shown[1]! } : null;
}

function page(input: string): BrowserIntent | null {
  const target = parseOpen(commandText(input));
  if (target?.kind === "url") return { action: "navigate_to_url", risk: "LOW", url: target.url };
  if (target?.kind === "site") return { action: "navigate_to_url", risk: "LOW", url: target.url, title: target.name };
  return null;
}
