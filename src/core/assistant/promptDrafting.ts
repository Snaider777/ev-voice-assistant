import type { Logger } from "../../logging/index.js";
import type { LLMProvider } from "../../providers/llm/types.js";
import type { BrowserAutomationService } from "../../tools/browser/types.js";
import { PromptDraftSession } from "../prompt-draft/session.js";
import type { TargetAIProvider } from "../prompt-draft/types.js";
import { commandBody, phraseOf, stripWakeWord } from "../text.js";
import { isNo, isOwnOrder, isYes } from "./confirmations.js";
import { browserFailureMessage, isAbort, llmFailureMessage } from "./errors.js";
import type { ActionGate } from "./gate.js";
import { cleanAnswer } from "./llmTurn.js";
import type { Reply, Turn } from "./types.js";

export type WebAI = "chatgpt" | "gemini";

export interface PromptDraftingDeps {
  browser?: BrowserAutomationService;
  llm: LLMProvider;
  gate: ActionGate;
  logger: Logger;
  /** Leaves the text ready to paste; false when it could not. */
  copyText: (text: string) => Promise<boolean>;
  /** True when the sentence is an order for another part of EV. */
  isCommand: (input: string) => boolean;
}

const LABELS: Record<TargetAIProvider, string> = { chatgpt: "ChatGPT", gemini: "Gemini", antigravity: "Antigravity", claude: "Claude", generic: "la IA" };
const AI = "(chat\\s*gpt|gemini|claude|ant[ie]\\s*gravit[yi]|antigravedad)";
const WRITE_IN = new RegExp(`^(?:escribe|pon|dicta)\\s+(?:esto\\s+|un\\s+prompt\\s+)?(?:en|a)\\s+${AI}\\s*[:,-]?\\s*(.*)$`, "is");
const START = new RegExp(`^(?:quiero\\s+(?:escribir|dictar)|escribe|escribir|redacta|redactar|dicta|dictar|crea|haz)?\\s*(?:un\\s+)?(?:nuevo\\s+)?prompt(?:\\s+nuevo)?(?:\\s+(?:para|en)\\s+${AI})?\\s*(?::\\s*(.+))?$`, "is");
const ADVISE = new RegExp(`^(?:ay[uú]dame\\s+(?:con|a\\s+(?:construir|formular|hacer|preparar|crear|redactar|escribir|pensar))\\s+(?:un\\s+)?prompt|sugi[eé]reme\\s+qu[eé]\\s+escribir)(?:\\s+(?:para|en)\\s+${AI})?$`, "i");
/** "escribe en Gemini lo siguiente": the text comes in the next sentence. */
const NO_CONTENT = /^(?:(?:lo\s+siguiente|esto|la\s+siguiente\s+instrucci[oó]n|(?:lo\s+)?que\s+te\s+(?:voy\s+a\s+)?(?:diga|decir|dictar))\s*[:.]?)?$/i;

const asksToSend = (phrase: string) => phrase === "procede a enviar" || isOwnOrder(phrase, { toolName: "send_prompt", args: {} });
/** Said while dictating, these may only mean "go on", and a prompt that was sent cannot be taken back. */
const WEAK_YES = /^(?:(?:bueno|perfecto|correcto|exacto|ok|okay|vale|aja|sure|de acuerdo|(?:asi )?esta bien)(?: |$))+$/;
const DISCARD = /^(?:cancela(?:r)?|descarta(?:r)?|olvida)(?: (?:el|ese|este) (?:borrador|prompt)|lo)?$|^sal(?:ir)? del modo borrador$/;
const LEAVE = /^(?:ya )?(?:termine|esta|listo|eso es todo|no mas|nada mas|salir|terminar|sal del (?:borrador|modo de redaccion)|deja de escribir|ya no)$/;
const WAIT = /^(?:no(?: todavia)?|no lo (?:envi|mand)es(?: todavia| aun)?|espera(?: un (?:momento|poco))?|(?:todavia|aun) no(?: lo (?:envi|mand)es)?|dejalo asi)$/;
const CLEAR = /^(?:borra|elimina|limpia)\s+todo(?:\s+(?:eso|el\s+borrador))?(?:\s+y\s+(?:coloca|pon|escribe)(?:\s+lo\s+siguiente)?[:,\s]*(.*))?$/is;
const ERASE = /^(?:(?:si|no|mejor) )*(?:borr|elimin)[ae](?:l[oa](?: todo)?| eso| (?:el|este|ese) (?:borrador|prompt|texto))$/;
const DELETE_WORDS = /^(?:borra|elimina) (?:las )?ultimas (\d{1,2}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez) palabras$/;
const DELETE_LAST = /^(?:borra|elimina) (?:la|esa|el|ese) (?:ultima |ultimo )?(?:linea|frase|parte|oracion)$/;
const DELETE_WORD = /^(?:borra|elimina) (?:la|esa) (?:ultima )?palabra$/;
const REPLACE = /^(?:reemplaza|cambia)\s+(.+?)\s+por\s+(.+)$/is;
const PARENTHESES = /^pon (?:esa parte|eso|la ultima frase) entre parentesis$/;
const UNDO = /^(?:deshaz(?: lo ultimo| eso)?|deshacer|undo)$/;
const REDO = /^(?:rehaz(?: lo ultimo| eso)?|rehacer|redo)$/;
const SHOW = /^(?:muestrame|lee(?:me)?|dime) (?:el |todo el )?(?:prompt|borrador)(?: completo)?$|^que (?:llevamos|llevo)(?: escrito)?$/;
const ADD_VERB = /^(?:agrega|a[ñn]ade|pon\s+tambi[eé]n|tambi[eé]n\s+pon|coloca)\s+/i;
const CLEARED = "Borrador limpio. Dime qué quieres colocar.";
const NUMBERS: Record<string, number> = { dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };

const OFFER = "¿Quieres agregar algo más, editarlo o que lo envíe?";
/** After this silence, "envíalo" may be about something else, so EV reads the draft and asks. */
const FRESH_MS = 2 * 60_000;

/** Dictation of prompts for ChatGPT and Gemini. EV writes them in the page and sends them only when asked. */
export class PromptDrafting {
  private readonly sessions = new Map<string, PromptDraftSession>();
  private readonly activeAI = new Map<string, WebAI>();
  /** Whether the current draft may be written in the page. In SAFE mode it is asked once per draft (§33). */
  private readonly page = new Map<string, "asked" | "allowed">();
  /** Users who prepared something else to send: a bare "envíalo" is no longer about their draft. */
  private readonly displaced = new Set<string>();

  constructor(private readonly deps: PromptDraftingDeps) {}

  session(userId: string): PromptDraftSession {
    const session = this.sessions.get(userId) ?? new PromptDraftSession();
    this.sessions.set(userId, session);
    return session;
  }

  getActiveAI(userId: string): WebAI {
    return this.activeAI.get(userId) ?? "chatgpt";
  }

  setActiveAI(userId: string, ai: WebAI): void {
    this.activeAI.set(userId, ai);
  }

  /** While the user dictates, almost everything is text of the draft. */
  isDrafting(userId: string): boolean {
    return this.sessions.get(userId)?.getMode() === "DRAFT";
  }

  /** Dictating, or preparing the prompt with EV: "sí", "no" and "cancela" are about it. */
  isOpen(userId: string): boolean {
    return (this.sessions.get(userId)?.getMode() ?? "COMMAND") !== "COMMAND";
  }

  /** Someone else is in front. The text is kept, but when this user is back, "sí" is not about it. */
  leave(userId: string): void {
    this.sessions.get(userId)?.setMode("COMMAND");
  }

  /** Another message, form or file is now what "envíalo" means. The draft is kept. */
  displace(userId: string): void {
    this.displaced.add(userId);
  }

  async handle(turn: Turn): Promise<Reply | null> {
    const session = this.session(turn.userId);
    const text = stripWakeWord(turn.input);
    const started = await this.start(turn, session, text);
    if (started) return started;
    if (session.getMode() === "DRAFT") return this.edit(turn, session, text);
    if (session.getMode() === "ADVISORY") return this.advise(turn, session, text);
    return session.getText() ? this.kept(turn, session) : null;
  }

  /** After "ya terminé", the draft can still be read or sent. */
  private async kept(turn: Turn, session: PromptDraftSession): Promise<Reply | null> {
    const phrase = phraseOf(turn.input);
    const named = /\b(?:prompt|borrador)\b/.test(phrase);
    if (named && SHOW.test(phrase)) return { text: `El prompt dice: "${session.getText()}".` };
    // "El mensaje" is one for a person
    if (!asksToSend(phrase) || /\bmensaje\b/.test(phrase) || (!named && this.displaced.has(turn.userId))) return null;
    return this.send(turn, session);
  }

  private async start(turn: Turn, session: PromptDraftSession, text: string): Promise<Reply | null> {
    const write = WRITE_IN.exec(text);
    const start = write ? null : START.exec(commandBody(text));
    const advise = write || start ? null : ADVISE.exec(commandBody(text));
    const match = write ?? start ?? advise;
    if (!match) return null;
    const target = match[1] ? targetOf(match[1]) : this.getActiveAI(turn.userId);
    if (target === "claude") return { text: "Puedo escribir en ChatGPT, en Gemini o preparar el texto para Antigravity. Claude todavía no lo manejo." };
    if (target === "chatgpt" || target === "gemini") this.setActiveAI(turn.userId, target);
    session.setTargetAI(target);
    session.clear();
    this.page.delete(turn.userId);
    this.displaced.delete(turn.userId);
    if (advise) {
      session.setMode("ADVISORY");
      session.setAdvisoryNotes([]);
      return { text: `Con gusto te ayudo a preparar el prompt para ${LABELS[target]}. Dime tu objetivo o qué problema quieres que resuelva la IA.` };
    }
    session.setMode("DRAFT");
    const content = (match[2] ?? "").trim();
    if (NO_CONTENT.test(content)) return { text: `Modo de redacción activado para ${write ? LABELS[target] : target}. Dime lo que quieres escribir o dictar.` };
    session.append(content);
    return this.synced(turn, session, `Escribí en ${LABELS[target]}: "${content}". ${OFFER}`);
  }

  private async edit(turn: Turn, session: PromptDraftSession, text: string): Promise<Reply | null> {
    const phrase = phraseOf(text);
    const body = commandBody(text);
    if (asksToSend(phrase) || (session.getText() && isYes(phrase))) return this.send(turn, session, WEAK_YES.test(phrase));

    const clear = CLEAR.exec(body);
    if (clear) {
      session.clear();
      const content = clear[1]?.trim();
      if (content) session.append(content);
      return this.synced(turn, session, content ? `Borré todo lo anterior. Ahora el borrador dice: "${content}". ¿Quieres editarlo o que lo envíe?` : CLEARED);
    }
    if (ERASE.test(phrase)) {
      session.clear();
      return this.synced(turn, session, CLEARED);
    }
    if (DISCARD.test(phrase)) {
      const text = "Borrador cancelado. Salí del modo de redacción.";
      const written = session.getText() !== "" && this.page.get(turn.userId) === "allowed";
      this.close(session);
      return written ? this.synced(turn, session, text) : { text };
    }
    if (LEAVE.test(phrase)) {
      session.setMode("COMMAND");
      const draft = session.getText();
      return { text: draft ? `Listo, salí del modo de redacción. El prompt quedó así: "${draft}". Di "envíalo" cuando quieras mandarlo.` : "Listo, salí del modo de redacción." };
    }
    if (WAIT.test(phrase)) return { text: 'Entendido, el borrador queda en espera. Sigue dictando o di "léeme el prompt".' };
    if (SHOW.test(phrase)) return { text: session.getText() ? `El prompt dice: "${session.getText()}".` : "El borrador está vacío por ahora." };

    const words = DELETE_WORDS.exec(phrase);
    const count = words ? (NUMBERS[words[1]!] ?? Number(words[1])) : DELETE_WORD.test(phrase) ? 1 : 0;
    if (count > 0) {
      const { deleted } = session.deleteLastWords(count);
      return this.synced(turn, session, deleted ? `Borré "${deleted}". ${nowSays(session)}` : "El borrador ya estaba vacío.");
    }
    if (DELETE_LAST.test(phrase)) {
      const { deleted } = session.deleteLastLine();
      return this.synced(turn, session, deleted ? `Eliminé la última parte. ${nowSays(session)}` : "El borrador ya estaba vacío.");
    }
    const replace = REPLACE.exec(body);
    if (replace) {
      const [from, to] = [replace[1]!.trim(), replace[2]!.trim()];
      if (!session.replace(from, to)) return { text: `No encontré "${from}" en el borrador.` };
      return this.synced(turn, session, `Reemplacé "${from}" por "${to}". ${nowSays(session)}`);
    }
    if (PARENTHESES.test(phrase)) {
      if (!session.wrapInParentheses()) return { text: "El borrador está vacío por ahora." };
      return this.synced(turn, session, `Puse esa parte entre paréntesis. ${nowSays(session)}`);
    }
    if (UNDO.test(phrase)) return session.undo() ? this.synced(turn, session, `Deshice el último cambio. ${nowSays(session)}`) : { text: "No hay cambios para deshacer." };
    if (REDO.test(phrase)) return session.redo() ? this.synced(turn, session, `Rehíce el cambio. ${nowSays(session)}`) : { text: "No hay cambios para rehacer." };

    // An order for another part of EV leaves the draft untouched
    if (this.deps.isCommand(text)) {
      session.setMode("COMMAND");
      return null;
    }
    session.append(text.replace(ADD_VERB, ""));
    const added = `Agregado al borrador: "${session.getText()}". ${OFFER}`;
    const reply = await this.synced(turn, session, added);
    return reply.text === added ? { ...reply, spoken: `Agregado al borrador. ${OFFER}` } : reply;
  }

  /** The user has just asked for it, after hearing the text: that is the confirmation (§27). An old draft or a weak yes is asked about first. */
  private async send(turn: Turn, session: PromptDraftSession, weak = false): Promise<Reply> {
    const old = Date.now() - session.getLastActivity() > FRESH_MS;
    // For Antigravity it only goes to the clipboard
    if ((!old && !weak) || !session.getText() || session.getTargetAI() === "antigravity") return this.sendNow(turn, session);
    const question = `Voy a enviar a ${LABELS[session.getTargetAI()]}: "${session.getText()}". ¿Lo envío?`;
    const { outcome: _how, ...reply } = await this.deps.gate.perform({ name: "send_prompt", risk: "HIGH", question, run: (t) => this.sendNow(t, session) }, turn);
    return reply;
  }

  private async sendNow(turn: Turn, session: PromptDraftSession): Promise<Reply> {
    const { gate, copyText, logger } = this.deps;
    const target = session.getTargetAI();
    const draft = session.getText();
    if (!draft) return { text: "El borrador está vacío. Dime primero qué quieres escribir." };
    if (gate.decide("HIGH", turn) === "deny") return { text: "Tu perfil no permite enviar prompts." };
    if (target === "antigravity") {
      if (!(await copyText(draft))) return { text: "No pude copiar la instrucción al portapapeles. El borrador sigue guardado." };
      this.close(session);
      return { text: "Copié la instrucción al portapapeles. Pégala en el chat de Antigravity con Control V.", usedTool: "send_prompt" };
    }
    const adapter = this.adapter(target);
    if (!adapter) return { text: `No tengo conexión con ${LABELS[target]} en el navegador, así que no envié nada.` };
    try {
      // Written again: the page may have changed since it was dictated
      await adapter.writePrompt(turn.userId, draft);
      await adapter.sendPrompt(turn.userId);
    } catch (e) {
      logger.warn("Prompt not sent", { target, userId: turn.userId, error: (e as Error).message?.slice(0, 160) });
      return { text: `No pude enviar el prompt a ${LABELS[target]}. ${browserFailureMessage(e)} El borrador sigue guardado.` };
    }
    this.close(session);
    return { text: `Listo, envié el prompt a ${LABELS[target]}.`, usedTool: "send_prompt" };
  }

  private close(session: PromptDraftSession): void {
    session.clear();
    session.setMode("COMMAND");
  }

  private async advise(turn: Turn, session: PromptDraftSession, text: string): Promise<Reply | null> {
    const phrase = phraseOf(text);
    const suggestion = session.getAdvisoryNotes().at(-1);
    if (suggestion && (isYes(phrase) || /^(?:si )?(?:usa ese|pasalo(?: al borrador)?|escribe eso|me gusta)$/.test(phrase))) {
      session.append(suggestion);
      session.setMode("DRAFT");
      return this.synced(turn, session, `Pasé la propuesta al borrador: "${suggestion}". ¿Quieres editar algo o que lo envíe?`);
    }
    if (isNo(phrase) || phrase === "salir") {
      session.setMode("COMMAND");
      return { text: "Entendido, dejamos el prompt." };
    }
    if (this.deps.isCommand(text)) {
      session.setMode("COMMAND");
      return null;
    }
    try {
      const { content } = await this.deps.llm.chat({
        userId: turn.userId,
        signal: turn.signal,
        messages: [
          { role: "system", content: `Redactas prompts para ${LABELS[session.getTargetAI()]}. Responde solo con el prompt, claro y listo para copiar, en una o dos oraciones y en el idioma del usuario.` },
          ...(suggestion ? [{ role: "user" as const, content: `Propuesta anterior: ${suggestion}` }] : []),
          { role: "user", content: text },
        ],
      });
      const advice = cleanAnswer(content).replace(/^["'«“]+|["'»”]+$/g, "");
      if (!advice) return { text: "No se me ocurrió una propuesta. ¿Me das más detalles?" };
      session.setAdvisoryNotes([advice]);
      return { text: `Te sugiero: "${advice}". ¿Lo paso al borrador?` };
    } catch (e) {
      return { text: isAbort(e, turn.signal) ? "Cancelado." : llmFailureMessage(e) };
    }
  }

  private adapter(target: TargetAIProvider) {
    const { browser } = this.deps;
    return target === "gemini" ? browser?.getGeminiAdapter?.() : target === "chatgpt" ? browser?.getChatGPTAdapter?.() : undefined;
  }

  /** Copies the draft to the page once it may. Until then, or after a "no", the draft is only here. */
  private async synced(turn: Turn, session: PromptDraftSession, text: string): Promise<Reply> {
    const { gate } = this.deps;
    const target = session.getTargetAI();
    if (!this.adapter(target)) return { text };
    if (this.page.get(turn.userId) === "allowed") return this.write(turn, session, text);
    const asks = gate.decide("LOW", turn) === "ask";
    if (asks && (this.page.has(turn.userId) || !session.getText())) return { text };
    this.page.set(turn.userId, "asked");
    const action = {
      name: "write_prompt",
      risk: "LOW" as const,
      question: `Tengo este borrador: "${session.getText()}". Voy a escribirlo en ${LABELS[target]}, sin enviarlo. ¿Lo escribo?`,
      declined: "Bien, el borrador queda solo aquí. Sigue dictando.",
      run: async (t: Turn): Promise<Reply> => {
        this.page.set(t.userId, "allowed");
        return { ...(await this.write(t, session, asks ? `Escribí en ${LABELS[target]}: "${session.getText()}". ${OFFER}` : text)), forget: true };
      },
    };
    const { outcome: _how, ...reply } = await gate.perform(action, turn);
    return reply;
  }

  /** Says so when the page does not take the draft. */
  private async write(turn: Turn, session: PromptDraftSession, text: string): Promise<Reply> {
    const target = session.getTargetAI();
    try {
      await this.adapter(target)!.writePrompt(turn.userId, session.getText());
      return { text };
    } catch (e) {
      this.deps.logger.warn("Draft not written in the page", { target, userId: turn.userId, error: (e as Error).message?.slice(0, 160) });
      const draft = session.getText();
      const kept = draft ? ` Guardé el borrador aquí: "${draft}".` : "";
      return { text: `No pude escribir en ${LABELS[target]}. ${browserFailureMessage(e)}${kept}`, spoken: `No pude escribir en ${LABELS[target]}. ${browserFailureMessage(e)}` };
    }
  }
}

function targetOf(name: string): TargetAIProvider {
  const n = name.toLowerCase();
  if (n.includes("gemini")) return "gemini";
  if (n.includes("gravit") || n.includes("antigravedad")) return "antigravity";
  return n.includes("claude") ? "claude" : "chatgpt";
}

function nowSays(session: PromptDraftSession): string {
  return session.getText() ? `Ahora dice: "${session.getText()}".` : "El borrador quedó vacío.";
}
