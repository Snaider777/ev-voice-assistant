import { matchFolderAlias } from "../../tools/filesystem/userFolders.js";
import { commandBody, fold } from "../text.js";

/** What "abre X" refers to. One table for every detector, so a site is never looked up as a file. */
export type OpenTarget =
  | { kind: "url"; url: string }
  | { kind: "site"; name: string; url: string }
  | { kind: "app"; appName: string }
  | { kind: "folder"; folder: string }
  | { kind: "file"; path: string }
  /** Something with a name and no clue about what it is. */
  | { kind: "unknown"; name: string };

const SITES: Record<string, string> = {
  github: "https://github.com",
  google: "https://www.google.com",
  gmail: "https://mail.google.com",
  "google drive": "https://drive.google.com",
  drive: "https://drive.google.com",
  "google maps": "https://maps.google.com",
  "google calendar": "https://calendar.google.com",
  "google docs": "https://docs.google.com",
  "google classroom": "https://classroom.google.com",
  "whatsapp web": "https://web.whatsapp.com",
  whatsapp: "https://web.whatsapp.com",
  guatsap: "https://web.whatsapp.com",
  guasap: "https://web.whatsapp.com",
  wasap: "https://web.whatsapp.com",
  netflix: "https://www.netflix.com",
  facebook: "https://www.facebook.com",
  instagram: "https://www.instagram.com",
  linkedin: "https://www.linkedin.com",
  reddit: "https://www.reddit.com",
  tiktok: "https://www.tiktok.com",
  twitch: "https://www.twitch.tv",
  twitter: "https://x.com",
  wikipedia: "https://es.wikipedia.org",
  amazon: "https://www.amazon.com",
  "stack overflow": "https://stackoverflow.com",
  stackoverflow: "https://stackoverflow.com",
};

/** Spoken name → name Windows knows. launch_application resolves the rest of the installed apps. */
const APPS: Record<string, string> = {
  "visual studio code": "Visual Studio Code",
  "visual studio": "Visual Studio Code",
  "vs code": "Visual Studio Code",
  vscode: "Visual Studio Code",
  code: "Visual Studio Code",
  notepad: "Bloc de notas",
  "bloc de notas": "Bloc de notas",
  edge: "Microsoft Edge",
  "microsoft edge": "Microsoft Edge",
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  explorer: "Explorador de archivos",
  explorador: "Explorador de archivos",
  "explorador de archivos": "Explorador de archivos",
  "explorador de windows": "Explorador de archivos",
  "administrador de tareas": "Administrador de tareas",
};
for (const name of [
  "Calculadora", "Word", "Excel", "PowerPoint", "Outlook", "OneNote", "Paint", "Discord", "Telegram", "Slack", "Teams", "Zoom",
  "Steam", "OBS", "OBS Studio", "VLC", "Photoshop", "Illustrator", "Figma", "Docker", "Docker Desktop", "Notion", "Obsidian", "Postman",
  "Configuración", "Ajustes", "Cámara", "Reloj", "Recortes", "Firefox", "Epic Games", "Microsoft Store",
]) APPS[fold(name)] = name;

const VERB =
  /^(abre(?:me)?|abrir(?:me)?|abras|ejecuta(?:r)?|inicia(?:r)?|lanza(?:r)?|entra\s+(?:a|en)|navega\s+a|ve\s+a|ir\s+a|mu[eé]strame)\s+(.+)$/i;
/** Opened by their own rules (browser, music, Antigravity), never as a file or a program. */
const RESERVED = /^(?:(?:el|la|una|otra)\s+)?(?:nueva\s+)?(?:you\s*tube|spotify|brave|navegador|pesta[ñn]a|gemini|chat\s*gpt|anti\s*gravit[yi]|ante\s*gravit[yi]|antigravedad)\b/i;
const FILE_EXTENSION = /\.(?:xlsx?|docx?|pdf|pptx?|txt|csv|json|html?|py|[cm]?[jt]sx?|png|jpe?g|gif|webp|mp[34]|zip|rar|md|log|xml|ya?ml|sql)$/i;
/** "el archivo X" names X; in "la plantilla de equipos" the noun is part of the name. */
const FILE_NOUN = /^(?:(?:el|mi|la)\s+)?(?:(?:archivo|documento|fichero|pdf)\s+(?:de\s+nombre\s+|llamad[oa]\s+)?(.+)|((?:plantilla|gu[ií]a|presentaci[oó]n|foto|imagen)\s+.+))$/i;
const APP_NOUN = /^(?:el\s+|la\s+)?(?:aplicaci[oó]n|app|programa)\s+(?:de\s+)?(.+)$/i;
const FOLDER_NOUN = /^(?:(?:mis?|las?|el|los)\s+)?carpetas?(?:\s+(?:llamada\s+|del?\s+(?:(?:mis?|las?|el|los)\s+)?)?(.+))?$/i;
const DOMAIN = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gob|gov|io|dev|app|es|mx|cr|co|ar|cl|pe|ai|tv|me|info|ac)(?:\.[a-z]{2})?(?:\/\S*)?$/i;

export function siteUrl(name: string): string | undefined {
  return SITES[fold(name).replace(/\.com$/, "").replace(/^(?:el|la)\s+|^(?:pagina|web|sitio)\s+(?:de\s+)?/g, "").trim()];
}

/** Reads "abre X" and similar. Null when the sentence is not about opening something by name. */
export function parseOpen(input: string): OpenTarget | null {
  const m = VERB.exec(commandBody(input));
  if (!m) return null;
  const verb = fold(m[1]!);
  const target = m[2]!.trim().replace(/^["'“”«]+|["'“”»]+$/g, "");
  const opens = /^(?:abr|ejecuta|inicia|lanza)/.test(verb);

  if (/^https?:\/\/\S+$/i.test(target)) return { kind: "url", url: target };
  if (!FILE_EXTENSION.test(target) && DOMAIN.test(target)) return { kind: "url", url: `https://${target}` };
  const url = siteUrl(target);
  if (url) return { kind: "site", name: target, url };

  const folder = FOLDER_NOUN.exec(target);
  if (folder && !/donde\s+est[aá]|ese\s+archivo|del\s+archivo/i.test(target)) return { kind: "folder", folder: folder[1]?.trim() || "proyecto" };
  if (matchFolderAlias(target) && !/^proyecto$/i.test(target)) return { kind: "folder", folder: target.replace(/^(?:mis?|las?|el|los)\s+/i, "") };
  if (!opens || RESERVED.test(target)) return null;

  const app = APPS[fold(target).replace(/^(?:el|la)\s+/, "")];
  if (app) return { kind: "app", appName: app };
  const named = APP_NOUN.exec(target);
  if (named) return { kind: "app", appName: APPS[fold(named[1]!)] ?? named[1]! };

  const file = FILE_NOUN.exec(target);
  if (file) return { kind: "file", path: (file[1] ?? file[2])! };
  if (FILE_EXTENSION.test(target)) return { kind: "file", path: target.replace(/^(?:el|la|mi)\s+/i, "") };

  // A short name may be a file or an app; a longer sentence is for the model
  const isName = target.split(/\s+/).length <= 5 && !/^(?:un[oa]?s?|los|las|otr[oa]s?|es[oae]s?|est[oae]s?|tu|sus?)\b|\s(?:y|para|que|con|en)\s/i.test(target);
  if (!isName) return null;
  const name = target.replace(/^(?:el|la|mi)\s+/i, "");
  return verb.startsWith("abr") ? { kind: "unknown", name } : { kind: "app", appName: name };
}
