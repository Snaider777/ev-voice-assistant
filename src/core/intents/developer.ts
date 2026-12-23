import { commandBody, phraseOf } from "../text.js";
import type { ToolIntent } from "./types.js";

/** Includes what the offline recognizer writes for "Antigravity" and "git". */
const AG = "(?:anti ?gravit[yi]|ante ?gravit[yi]|antigravedad)";
const GIT = "(?:git|kit|quizas)";

const PHRASES: Array<[RegExp, string]> = [
  [/^(?:que repositorios (?:tengo|hay)|(?:lista(?:me)?|consulta|ver|muestrame) (?:mis |los )?repositorios|repositorios disponibles)$/, "list_git_repos"],
  [new RegExp(`^(?:(?:dime |muestrame |revisa |cual es |como esta )?(?:el )?estado (?:de ${GIT}|de github|de los cambios|del repositorio)|${GIT} status|revisa (?:el )?(?:${GIT}|repositorio)|revisa los cambios(?: del repositorio)?)$`), "git_status"],
  [/^en que rama (?:estoy|estamos|esta(?: el (?:proyecto|repositorio))?)$/, "git_status"],
  [/^que cambios (?:hay|tengo)(?: (?:pendientes|sin guardar|sin commit|en (?:el|mi) (?:repositorio|proyecto)))?$/, "git_status"],
  [/^(?:que ramas (?:hay|tengo)|(?:lista(?:me)?|muestrame) (?:las )?ramas|ramas disponibles)$/, "git_branches"],
  [new RegExp(`^(?:haz (?:un )?(?:${GIT} )?pull|${GIT} pull|actualiza el repositorio|baja los cambios(?: del repositorio)?)$`), "git_pull"],
  [/^(?:sugiere(?:me)? un commit(?: para (?:estos|los) cambios)?|que pongo en el commit|que mensaje de commit (?:me )?recomiendas)$/, "git_suggest_commit"],
  [new RegExp(`^(?:que|cuales) proyectos (?:tengo|hay)(?: en ${AG})?$|^lista(?:me)? (?:mis |los )?proyectos(?: de ${AG})?$|^proyectos disponibles$`), "list_antigravity_projects"],
  [new RegExp(`^(?:que|cuales) sesiones (?:hay|tengo)(?: en ${AG})?$|^(?:lista|revisa|muestrame) (?:las |mis )?sesiones (?:de|en) ${AG}$`), "list_antigravity_sessions"],
  [new RegExp(`^que (?:dice|dijo|respondio|contesto) (?:la respuesta de |el chat de )?${AG}$|^(?:leeme|lee|dime) (?:la respuesta|el chat|lo que respondio) (?:de )?${AG}$|^revisa la sesion (?:que necesitaba )?(?:en|de) ${AG}$`), "read_antigravity_response"],
  [/^(?:crea(?:r)? una nueva(?: conversacion)?|crea(?:r)? (?:un nuevo chat|un chat nuevo)|nueva conversacion|nuevo chat)$/, "new_antigravity_conversation"],
];

/** Git, VS Code and Antigravity. */
export function detectDeveloperIntent(input: string): ToolIntent | null {
  const phrase = phraseOf(input);
  const text = commandBody(input);
  const known = PHRASES.find(([re]) => re.test(phrase));
  if (known) return { name: known[1], args: {} };

  const branch = /^(?:cambia(?:te)?\s+a\s+la\s+rama|(?:git\s+)?checkout(?:\s+a)?)\s+(\S+)$/i.exec(text);
  if (branch) return { name: "git_checkout", args: { branch: branch[1]! } };
  const commit = /^(?:haz\s+(?:un\s+)?commit\s+con\s+(?:el\s+mensaje\s+)?|commit\s*:\s*)(.+)$/i.exec(text);
  if (commit) return { name: "git_commit", args: { message: commit[1]!.replace(/^["“«]|["”»]$/g, "") } };

  const code = /^(?:abre|abrir)\s+(.+?)\s+en\s+(?:visual\s+studio(?:\s+code)?|vs\s*code|code)$/i.exec(text);
  if (code) return { name: "open_in_vscode", args: { path: projectName(code[1]!) } };

  const project = /^(?:ve|ir|vamos|cambia|cambiar)\s+al\s+proyecto\s+(.+)$/i.exec(text);
  if (project) return { name: "switch_antigravity_project", args: { projectName: project[1]! } };
  const conversation =
    /^(?:ve|ir|cambia|abre|selecciona|contin[uú]a)\s+(?:a\s+|en\s+)?(?:la\s+)?(?:conversaci[oó]n|sesi[oó]n)\s+(?:de\s+|sobre\s+|llamada\s+)?(.+)$/i.exec(text) ??
    /^(?:ve|ir|cambia|abre|selecciona)\s+(?:a\s+)?la\s+(primera|segunda|tercera|cuarta|quinta|[1-5])(?:\s+(?:conversaci[oó]n|sesi[oó]n))?$/i.exec(text);
  if (conversation && !/chat\s*gpt|gemini/i.test(text)) return { name: "switch_antigravity_conversation", args: { query: conversation[1]! } };

  if (new RegExp(`^(?:abre|abrir|a ?bri|inicia|ejecuta|detecta) (?:a )?${AG}$|^(?:revisa si |esta abierto )?${AG}(?: esta abierto)?$`).test(phrase)) {
    return { name: "open_antigravity_project", args: { projectPath: ".", isNew: false } };
  }
  const spoken = AG.replace(/ \?/g, "\\s*");
  const opened = new RegExp(`^(?:abre|abrir|a\\s*bri)\\s+(.+?)\\s+en\\s+${spoken}$`, "i").exec(text) ?? new RegExp(`^(?:abre|abrir|a\\s*bri)\\s+${spoken}\\s+en\\s+(.+)$`, "i").exec(text);
  if (opened) return { name: "open_antigravity_project", args: { projectPath: projectName(opened[1]!), isNew: false } };
  const created = new RegExp(`^crea\\s+(?:un\\s+)?(?:nuevo\\s+)?proyecto\\s+(?:nuevo\\s+)?en\\s+${spoken}(?:\\s+llamado\\s+(.+))?$`, "i").exec(text);
  if (created) return { name: "open_antigravity_project", args: { projectPath: created[1] ?? ".", isNew: true } };
  return null;
}

function projectName(text: string): string {
  return text.replace(/^(?:(?:el|mi|la)\s+)?(?:(?:proyecto|repositorio|carpeta)\s+(?:de\s+)?)?/i, "").trim() || text;
}
