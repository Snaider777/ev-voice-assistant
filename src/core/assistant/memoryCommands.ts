import type { BaseMemoryStore } from "../memory/base.js";
import type { MemoryEntry } from "../memory/types.js";
import { commandBody, commandText, fold, phraseOf, stripWakeWord, truncate } from "../text.js";
import type { UserRegistry } from "../users/registry.js";
import { isBareOrder, isNo, isYes, type PendingConfirmations } from "./confirmations.js";
import type { ConversationHistory } from "./history.js";
import type { Reply, Turn } from "./types.js";

export interface MemoryCommandDeps {
  memory: BaseMemoryStore;
  users: UserRegistry;
  enabled: boolean;
  pending: PendingConfirmations;
  history: ConversationHistory;
  /** True when the sentence is an order for another part of EV. */
  isCommand: (input: string) => boolean;
}

const FOR_BOTH = "para\\s+(?:los\\s+dos|las\\s+dos|ambos|todos(?!\\s+l[oa]s\\b)|nosotros(?:\\s+dos)?)";
/** "Para mi hermana" is not "para mí", whatever the accent. */
const FOR_ME = "(?:(?:s[oó]lo|solamente|[uú]nicamente)\\s+)?para\\s+(?:mí|mi(?=\\s*[,:]|\\s+(?:que|solo|solamente)\\b))(?:\\s+(?:s[oó]lo|solamente))?";
const REMEMBER = new RegExp(
  `^(?:recuerda|acu[eé]rdate\\s+de|memoriza|guarda\\s+en\\s+(?:tu\\s+|la\\s+)?memoria)(?=[\\s,:])[\\s,:]*(?:esto\\b[\\s,:]*)?(?:(${FOR_BOTH})|${FOR_ME})?[\\s,:-]*(?:que\\s+)?(.+)$`,
  "is",
);
/** "Recuerda esto para los dos": what to remember comes in the next sentence. */
const REMEMBER_WHAT = /^(?:recuerda|acuerdate|memoriza|guarda(?: (?:esto|eso))? en (?:tu |la )?memoria)(?: de)?(?: (?:esto|eso|algo|lo siguiente))?(?: (?:solo|solamente|unicamente))?(?: para (mi|los dos|las dos|ambos|todos|nosotros(?: dos)?))?(?: (?:solo|solamente))?(?: que)?$/;
const ANSWER_MS = 2 * 60_000;
const WHAT = "¿Qué quieres que recuerde?";
const NOT_ERASED = "no pude cambiarlo en el disco, así que puede volver al abrir EV de nuevo";
const LIST = /^(?:que (?:recuerdas|sabes) (?:de|sobre) mi|dime (?:lo )?que (?:recuerdas|sabes) (?:de|sobre) mi|(?:muestrame|lista) (?:mis|tus) recuerdos|que hay en (?:mi|tu) memoria|what do you (?:remember|know) about me)$/;
const ABOUT = /^(?:qu[eé]\s+recuerdas|what\s+do\s+you\s+remember)\s+(?:del?|sobre|about)\s+(.+)$/i;
const FORGET_LAST = /^(?:(?:olvida|borra|elimina) (?:eso|esto|ese recuerdo|ese ultimo recuerdo|el ultimo recuerdo|lo ultimo que te dije)|olvidalo de tu memoria|forget (?:that|it))$/;
const FORGET_ALL = /^(?:(?:olvida|borra|elimina) (?:toda (?:mi|la|tu) memoria|todos mis recuerdos|todo(?: lo que (?:sabes|recuerdas) de mi)?|mi memoria)|forget everything(?: about me)?)$/;
const FORGET_CHAT = /^(?:(?:olvida|borra) (?:esta|la) conversacion|empecemos de nuevo|empieza de nuevo|cambiemos de tema)$/;
const FORGET_ABOUT =
  /^(?:olvida|(?:borra|elimina)(?=\s+(?:el|ese|mi)\s+recuerdo|\s+de\s+(?:tu|la)\s+memoria))\s+(?:de\s+(?:tu|la)\s+memoria\s+)?(?:(?:el|ese|mi)\s+recuerdo\s+)?(?:lo\s+(?:del?|que\s+te\s+dije\s+(?:del?|sobre))|que|del?|sobre)\s+(.+)$/i;

/** "¿Cuál es el color favorito de Alex?", but not "¿qué le regalo a Alex?" or "¿cómo se escribe Alex?". */
const QUESTION = /^(?:y )?(?:que|cual(?:es)?|cuando|donde|como|cuant[oa]s?|a quien|con quien|sabes|what|which|when|where|did)\b/;
const NOT_PERSONAL = /\b(?:significa|quiere decir|se (?:escribe|pronuncia|dice)|mean)\b/;

/** "Recuerda…", "¿qué recuerdas de mí?", "olvida…". Always about the user of the turn (§8, §29). */
export class MemoryCommands {
  /** Last thing each user saved in this session: what "olvida eso" means. */
  private readonly lastSaved = new Map<string, string>();
  /** Who was asked what to remember, and for whom it is. */
  private readonly waiting = new Map<string, { shared: boolean; at: number }>();

  constructor(private readonly deps: MemoryCommandDeps) {}

  /** EV has just asked what to remember. */
  isWaiting(userId: string): boolean {
    const question = this.waiting.get(userId);
    return question !== undefined && Date.now() - question.at <= ANSWER_MS;
  }

  stopWaiting(userId: string): void {
    this.waiting.delete(userId);
  }

  async handle(turn: Turn): Promise<Reply | null> {
    const { history, enabled } = this.deps;
    const phrase = phraseOf(turn.input);
    const question = this.isWaiting(turn.userId) ? this.waiting.get(turn.userId) : undefined;
    this.waiting.delete(turn.userId);
    if (FORGET_CHAT.test(phrase)) {
      history.clear(turn.userId);
      return { text: "Listo, empecemos de nuevo. Tus recuerdos guardados siguen igual." };
    }
    const action = this.match(turn, phrase) ?? (question && this.answered(turn, question));
    if (!action) return null;
    return enabled ? action() : { text: "La memoria está desactivada en la configuración, así que no guardo ni consulto recuerdos." };
  }

  private match(turn: Turn, phrase: string): (() => Reply | Promise<Reply>) | null {
    const empty = REMEMBER_WHAT.exec(phrase);
    if (empty) return () => this.askWhat(turn, empty[1] !== undefined && empty[1] !== "mi");
    if (LIST.test(phrase)) return () => this.list(turn);
    if (FORGET_LAST.test(phrase)) return () => this.forgetLast(turn);
    if (FORGET_ALL.test(phrase)) return () => this.forgetAll(turn);
    const body = commandBody(turn.input);
    const other = this.personAskedAbout(turn, phrase);
    if (other) return () => this.aboutPerson(turn, other, phrase);
    const about = ABOUT.exec(body);
    if (about) return () => this.about(turn, about[1]!);
    const forget = FORGET_ABOUT.exec(body);
    if (forget) return () => this.forgetAbout(turn, forget[1]!);
    const remember = REMEMBER.exec(commandText(turn.input));
    if (remember && remember[2]!.trim().length > 1 && !/^[¿?]|\?\s*$/.test(turn.input.trim())) {
      return () => this.remember(turn, remember[2]!.trim(), Boolean(remember[1]));
    }
    return null;
  }

  private askWhat(turn: Turn, shared: boolean): Reply {
    this.waiting.set(turn.userId, { shared, at: Date.now() });
    return { text: WHAT };
  }

  /** What the user says after "¿Qué quieres que recuerde?". Null for a question or an order: that is another request. */
  private answered(turn: Turn, question: { shared: boolean }): (() => Reply | Promise<Reply>) | null {
    if (isNo(turn.input)) return () => ({ text: "Bien, no guardé nada." });
    if (isYes(turn.input)) return () => this.askWhat(turn, question.shared);
    const content = stripWakeWord(turn.input).replace(/^que\s+/i, "");
    if (content.length < 2 || /[¿?]/.test(turn.input) || isBareOrder(turn.input) || this.deps.isCommand(turn.input)) return null;
    return () => this.remember(turn, content, question.shared);
  }

  private async remember(turn: Turn, content: string, shared: boolean): Promise<Reply> {
    const { memory } = this.deps;
    const entry = await memory.remember(
      shared
        ? { ownerType: "SHARED", ownerId: turn.userId, category: "SHARED_MEMORY", content }
        : { ownerType: "USER", ownerId: turn.userId, category: "USER_PREFERENCE", content },
    );
    this.lastSaved.set(turn.userId, entry.id);
    const saved = shared ? `Guardado como memoria compartida: "${content}"` : `Guardado para ti, ${turn.profile.displayName}: "${content}"`;
    return { text: this.checked(saved) };
  }

  private list(turn: Turn): Reply {
    const entries = this.deps.memory.recallForUser(turn.userId);
    if (entries.length === 0) return { text: `No tengo recuerdos guardados para ti, ${turn.profile.displayName}.` };
    return {
      text: `Recuerdo de ti (${entries.length}):\n${entries.map((e) => `- ${e.content}${e.ownerType === "SHARED" ? " (compartido)" : ""}`).join("\n")}`,
      spoken: `Tengo ${entries.length === 1 ? "un recuerdo guardado" : `${entries.length} recuerdos guardados`} para ti. ${entries.slice(-3).map((e) => e.content).join(". ")}`,
    };
  }

  /** Another member of the household who is the subject of the question. */
  private personAskedAbout(turn: Turn, phrase: string): string | null {
    if (!QUESTION.test(phrase) || NOT_PERSONAL.test(phrase)) return null;
    const other = this.deps.users.getAll().find((p) => p.id !== turn.userId && [p.displayName, p.spokenName].some((name) => phrase.endsWith(` ${fold(name)}`) && !new RegExp(`\\b(?:a|para|con|por) ${fold(name).replace(/[^\p{L}\p{N} ]/gu, ".")}$`, "u").test(phrase)));
    return other?.displayName ?? null;
  }

  /** What this user or the shared memory says about that person. Never their private data, and never a web search (§12, §32). */
  private async aboutPerson(turn: Turn, name: string, phrase: string): Promise<Reply> {
    const found = (await this.deps.memory.search(turn.userId, phrase, { limit: 5, signal: turn.signal })).filter((e) => fold(e.content).includes(fold(name)));
    if (found.length > 0) return { text: `Sobre eso recuerdo: ${found.map((e) => e.content).join("; ")}.` };
    return { text: `Lo que cada persona me cuenta es privado, así que desde tu sesión no puedo consultar nada de ${name}.` };
  }

  private async about(turn: Turn, topic: string): Promise<Reply> {
    const found = await this.deps.memory.search(turn.userId, topic, { limit: 5, signal: turn.signal });
    if (found.length === 0) return { text: `No tengo nada guardado sobre ${topic}.` };
    return { text: `Sobre eso recuerdo: ${found.map((e) => e.content).join("; ")}.` };
  }

  private async forgetLast(turn: Turn): Promise<Reply> {
    const mine = this.deps.memory.recallForUser(turn.userId);
    const saved = mine.find((e) => e.id === this.lastSaved.get(turn.userId));
    if (saved) return this.forget(turn, saved);
    // Nothing was saved in this session, so "eso" is a guess: ask before deleting
    const latest = mine.filter((e) => e.ownerType === "USER").at(-1);
    return latest ? this.askToForget(turn, latest) : { text: "No hay recuerdos para olvidar." };
  }

  private async forgetAbout(turn: Turn, topic: string): Promise<Reply> {
    const [found] = await this.deps.memory.search(turn.userId, topic, { limit: 1, signal: turn.signal });
    return found ? this.askToForget(turn, found) : { text: `No tengo ningún recuerdo sobre ${topic}.` };
  }

  private askToForget(turn: Turn, entry: MemoryEntry): Reply {
    const shared = entry.ownerType === "SHARED" ? " Es compartido, así que se borra para todos." : "";
    return this.ask(turn, `Voy a olvidar: "${truncate(entry.content, 120)}".${shared} ¿Lo borro?`, (t) => this.forget(t, entry));
  }

  private async forget(turn: Turn, entry: MemoryEntry): Promise<Reply> {
    const removed = await this.deps.memory.forget(entry.id, turn.userId);
    this.lastSaved.delete(turn.userId);
    return { text: removed ? this.checked(`Olvidado: "${entry.content}"`, NOT_ERASED) : "Ese recuerdo ya no estaba guardado." };
  }

  private forgetAll(turn: Turn): Reply {
    const { memory, history } = this.deps;
    const count = memory.recallForUser(turn.userId).filter((e) => e.ownerType === "USER").length;
    if (count === 0) return { text: "No hay recuerdos tuyos para borrar." };
    return this.ask(turn, `Voy a borrar ${count === 1 ? "tu único recuerdo" : `tus ${count} recuerdos`}. No se pueden recuperar y los compartidos quedan. ¿Los borro?`, async (t) => {
      const removed = await memory.clearForUser(t.userId);
      this.lastSaved.delete(t.userId);
      history.clear(t.userId);
      return { text: this.checked(`Borré ${removed} recuerdos de tu perfil.`, NOT_ERASED) };
    });
  }

  private ask(turn: Turn, message: string, run: (turn: Turn) => Promise<Reply>): Reply {
    this.deps.pending.ask(turn.userId, { toolName: "memory", args: {}, message, run });
    return { text: message };
  }

  /** Says so when the change did not reach the disk. */
  private checked(text: string, warning = "no pude guardarlo en el disco, así que se perderá al cerrar EV"): string {
    return this.deps.memory.lastWriteError ? `${text.replace(/\.$/, "")}. Ojo: ${warning}.` : text;
  }
}
