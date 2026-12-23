import { fold } from "../text.js";

/** Small local models choose well among a few tools and badly among fifty. */
export const MAX_TOOLS = 8;

/** Words (without accents) that make a group of tools relevant, most useful tool first. */
const GROUPS: ReadonlyArray<[RegExp, string[]]> = [
  [/\brecuerd[ae](?:me|nos)|\bme recuerd[ae]s?\b|\brecordatori|\brecordar|\bavisa(?:me|r)|\balarma|\btemporizador|\bpendientes?\b|\bremind/, ["create_reminder", "list_reminders", "delete_reminder"]],
  [/\bnotas?\b|\banota|\bapunta|\bguarda(?:me)? (?:esta|esa|una|la) idea|\blista de (?:compras|tareas)|\bnotes?\b/, ["create_note", "list_notes", "delete_note"]],
  [/\bclima|\bllov|\blluvia|\bllueve|\btemperatura|\bpronostico|\bparaguas|\bfrio\b|\bcalor\b|\babrig|\bweather|\bque tiempo (?:hace|hara)/, ["get_weather"]],
  [/\bvolumen|\bsilenci|\bsonido|\bmutea|\b(?:mas|muy|tan) (?:alto|bajo|fuerte|suave|duro)\b|\bbajito|\bvolume|\bno (?:se |te |lo |la )?(?:escuch|oig|oye)/, ["set_volume"]],
  [/\bmusica|\bcancion|\bpausa|\breprod|\bplay\b|\bsuena|\bsonando/, ["control_media"]],
  [/^(?!.*\b(?:apag|reinici|suspend|hibern)).*(?:\bbateria|\bram\b|\bdisco\b|\bcpu\b|\bprocesador|\b(?:mi|la|el|esta) (?:pc|computador[a]?|compu|equipo|laptop)\b|\blent[oa]\b)/, ["system_status"]],
  [/\babr[aei]|\bejecut|\binici[ae]|\blanza|\baplicacion|\bprograma\b|\bapp\b|\bjueg[oa]|\bcalculadora|\bopen\b|\blaunch/, ["launch_application", "open_file", "open_user_folder"]],
  [/\barchiv|\bdocument|\bfichero|\bpdf\b|\bexcel|\bword\b|\bpowerpoint|\bplantilla|\bfotos?\b|\bfiles?\b|\bdonde (?:(?:quedo|quedaron|esta|estan) (?:mis?|el|la)|deje|guarde|puse)\b/, ["search_files_fuzzy", "open_file", "read_file"]],
  [/\bcarpeta|\bdescargas|\bescritorio|\bfolder/, ["open_user_folder", "list_directory_guided", "search_files_fuzzy"]],
  [/\bcrea\b.*\barchivo|\barchivo\b.*\bnuevo/, ["create_file"]],
  [/\brenombra|\bcambia(?:le|r)? el nombre|\bmueve/, ["rename_file"]],
  [/\bcopia/, ["copy_file"]],
  [/(?:\bborr|\belimin).*(?:\barchiv|\bdocument|\bpdf\b|\bfoto)/, ["delete_file", "search_files_fuzzy"]],
  [/https?:|\bwww\.|\.com\b|\bpagina|\bsitio|\bweb\b|\barticulo/, ["read_webpage", "navigate_to_url", "get_page_text", "web_research"]],
  [/\bnavegador|\bpestana|\bbrave\b/, ["open_tab", "navigate_to_url", "browser_search", "get_page_text"]],
  [/\bpulsa|\bpresiona|\bclic|\bboton/, ["click"]],
  [/\bformulario|\brellen|\bcampo\b|\bllena\b/, ["fill_form", "submit_form"]],
  [/\bcaptura/, ["take_screenshot"]],
  [/\bbusca|\binvestig|\baverigua|\binternet|\bnoticia|\bprecio|\bcuanto (?:cuesta|vale)|\bcuest|\bactual|\bultim[oa]|\breciente|\bcompar[ae]|\bquien (?:gano|es|fue)|\bcuando (?:es|sale|juega|fue)|\bresultado|\bsearch|\blatest|\bnews|\bprice/, ["web_research"]],
  [/\bmensaje|\bwhats|\bescrib(?:e|ir)(?:le)?\b|\bdile\b|\bavisa(?:le|rle)\b|\bavisa a\b|\bdecirle\b|\bmanda|\benvia|\bchat\b/, ["prepare_message"]],
  [/\bchat ?gpt|\bgemini/, ["send_prompt", "upload_file_to_ai"]],
  [/\brepositori|\bgit\b|\brama\b|\bcommit|\bpull\b/, ["git_status", "git_branches", "git_suggest_commit", "git_commit", "git_pull", "git_checkout"]],
  [/\bvs ?code|\bvisual studio|\bproyecto/, ["open_in_vscode", "list_git_repos"]],
  [/\bwindows\b.*\b(?:inici|arranc)|\b(?:inici|arranc)\w*\b.*\bwindows\b/, ["toggle_startup"]],
];

const SMALL_TALK = /^(?:hola|buenas|buenos dias|buenas (?:tardes|noches)|hey|gracias|muchas gracias|adios|como estas|que tal|bien|ok|vale|jaja\w*|quien eres|como te llamas|cuentame un chiste)\b/;
/** Questions about facts that change or that a small model may not know. "¿Qué es…?" and "¿por qué…?" it answers on its own. */
const FACT_QUESTION = /^(?:en que|a que|de que|quien|cual|cuales|cuando|donde|cuanto|cuantos|cuantas|cuanta|que (?!es\b|son\b|significa|opinas|piensas|harias|tal\b|te\b|me\b)|who|when|where|how (?:much|many))/;
/** "y mañana?", "mejor a las 8", "ese no, el otro": the previous request goes on. */
const CONTINUES = /^(?:y|o|pero|mejor|tambien|ahora|entonces|en realidad|no|si|ese|esa|eso|el|la|a las?|en|para|manana|hoy)\b/;

export interface SelectionContext {
  previous?: { user: string; tools: string[] } | null;
}

/** Tools worth offering for this request, most relevant first. Empty for plain conversation. */
export function selectTools(input: string, available: (name: string) => boolean, context: SelectionContext = {}): string[] {
  const text = fold(input).replace(/[¿?¡!,;]+/g, " ").replace(/\s+/g, " ").trim();
  const names = new Set<string>(matching(text));
  const { previous } = context;
  if (previous && text.split(" ").length <= 8 && CONTINUES.test(text)) {
    for (const name of [...previous.tools, ...matching(fold(previous.user))]) names.add(name);
  }
  // A fact the model may not know. It can still answer without searching.
  if (![...names].some(available) && FACT_QUESTION.test(text) && text.split(" ").length > 3 && !SMALL_TALK.test(text)) names.add("web_research");
  return [...names].filter(available).slice(0, MAX_TOOLS);
}

/** One tool of each matching group first, so a sentence about two things offers both. */
function matching(text: string): string[] {
  const groups = GROUPS.filter(([re]) => re.test(text)).map(([, tools]) => tools);
  const longest = Math.max(0, ...groups.map((g) => g.length));
  return Array.from({ length: longest }, (_, i) => groups.flatMap((g) => (g[i] ? [g[i]!] : []))).flat();
}
