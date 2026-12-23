import { commandBody, phraseOf } from "../text.js";
import type { ToolIntent } from "./types.js";

const OTHER_TARGETS = /^(?:chat\s*gpt|gemini|anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad|ev|m[ií]|ti|usted)$/i;
const WHATSAPP = "whats\\s*app(?:\\s+web)?|guasap|wasap";
const CHANNEL = new RegExp(`\\s+(?:por|en|v[ií]a)\\s+(${WHATSAPP}|telegram|correo|email|gmail|sms|messenger|instagram|discord|teams|slack)\\b`, "i");
const WHATSAPP_AT_END = new RegExp(`,?\\s+(?:por|en|v[ií]a)\\s+(${WHATSAPP})$`, "i");
/** Where the message starts: "dile a Ana que…", "escribe a Ana: …". */
const MESSAGE_STARTS = /:|\s(?:que|diciendo(?:le)?)\s/i;

/** Messages and web forms. Only drafts: sending always needs its own confirmation (§27). */
export function detectMessagingIntent(input: string): ToolIntent | null {
  const text = commandBody(input);
  if (/^envia(?:r)? el formulario$/.test(phraseOf(input))) return { name: "submit_form", args: {} };
  const field = /^(?:rellena|llena|completa)\s+(?:el\s+)?(?:campo\s+)?(?:de\s+)?(.+?)\s+con\s+(.+)$/i.exec(text);
  if (field && !/^(?:el\s+)?formulario$/i.test(field[1]!)) return { name: "fill_form", args: { fields: { [field[1]!]: field[2]! } } };

  // Inside the message, "por correo" is only text: "dile a Ana que me escriba por correo mañana"
  const start = MESSAGE_STARTS.exec(text)?.index ?? text.length;
  const inHead = CHANNEL.exec(text.slice(0, start));
  const said = inHead ?? WHATSAPP_AT_END.exec(text);
  const channel = said?.[1];
  const plain = said ? text.slice(0, said.index) + text.slice(said.index + said[0].length) : text;
  const m =
    /^(?:escr[ií]be(?:le)?|manda(?:le)?|m[aá]ndale|env[ií]a(?:le)?)\s+(?:un\s+mensaje\s+)?a\s+([^:]{1,60}?)\s*:\s*(.+)$/i.exec(plain) ??
    /^prepara(?:r)?\s+(?:un\s+)?mensaje\s+(?:para|a)\s+([^:]{1,60}?)\s*(?::|que\s+diga)\s*(.+)$/i.exec(plain) ??
    /^(?:escr[ií]be(?:le)?|manda(?:le)?|m[aá]ndale|env[ií]a(?:le)?)\s+un\s+mensaje\s+a\s+(.{1,60}?)\s+(?:que\s+diga|diciendo(?:le)?)\s+(?:que\s+)?(.+)$/i.exec(plain) ??
    /^(?:dile|av[ií]sale)\s+a\s+(.{1,60}?)\s+que\s+(.+)$/i.exec(plain);
  if (!m || OTHER_TARGETS.test(m[1]!.trim())) return null;
  return { name: "prepare_message", args: { to: m[1]!.trim(), text: m[2]!.trim(), ...(channel ? { channel } : {}) } };
}
