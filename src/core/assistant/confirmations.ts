import { randomUUID } from "node:crypto";
import { phraseOf } from "../text.js";
import type { PendingConfirmation, Reply, Turn } from "./types.js";

export const CONFIRMATION_TTL_MS = 60_000;

export interface PendingAction {
  id: string;
  toolName: string;
  args: unknown;
  /** The question asked. */
  message: string;
  createdAt?: number;
  /** What "sí" does. Without it, the tool runs with `args`. */
  run?: (turn: Turn) => Promise<Reply>;
  /** What EV says after a "no". */
  declined?: string;
}

/** The question each user has to answer. A question expires, and a new one replaces the old one (§34). */
export class PendingConfirmations extends Map<string, PendingAction> {
  /** Users whose question ran out of time, so that a late "sí" gets an explanation. */
  private readonly expired = new Set<string>();

  constructor(private readonly onChange: (userId: string, pending: PendingConfirmation | null) => void = () => {}) {
    super();
  }

  override set(userId: string, action: PendingAction): this {
    const stored = { ...action, createdAt: action.createdAt ?? Date.now() };
    super.set(userId, stored);
    this.expired?.delete(userId);
    this.onChange(userId, view(stored));
    return this;
  }

  override delete(userId: string): boolean {
    const existed = super.delete(userId);
    if (existed) this.onChange(userId, null);
    return existed;
  }

  ask(userId: string, action: Omit<PendingAction, "id">): void {
    this.set(userId, { id: randomUUID(), ...action });
  }

  /** The question, if it can still be answered. */
  current(userId: string): PendingAction | undefined {
    const action = this.get(userId);
    if (action && Date.now() >= view(action).expiresAt) {
      this.delete(userId);
      this.expired.add(userId);
      return undefined;
    }
    return action;
  }

  /** True once after the last question expired without an answer. */
  takeExpired(userId: string): boolean {
    this.current(userId);
    return this.expired.delete(userId);
  }

  view(userId: string): PendingConfirmation | null {
    const action = this.current(userId);
    return action ? view(action) : null;
  }

  /** Whose question has this id. */
  ownerOf(id: string): string | null {
    for (const userId of [...this.keys()]) if (this.current(userId)?.id === id) return userId;
    return null;
  }
}

function view(action: PendingAction): PendingConfirmation {
  return { id: action.id, message: action.message, expiresAt: (action.createdAt ?? Date.now()) + CONFIRMATION_TTL_MS };
}
const AGREE =
  "(?:que )?si(?: ya| ahora)?|sip|aja|claro|ok(?:ay)?|vale|bueno|perfecto|correcto|exacto|afirmativo|confirmado|por supuesto|de acuerdo|(?:asi )?esta bien|yes|yep|sure|go ahead|do it";
/** Orders that answer any question. */
const DO_IT = "haz(?:lo)?|hagalo|confirm[ao](?:lo)?|adelante|dale|procede";
const YES = new RegExp(`^(?:${AGREE}|${DO_IT})(?: (?:${AGREE}|${DO_IT}|quiero|senora?|pues|por favor|porfa|please))*$`);

/** Endings of "borra", "borre", "borrar" and of "abre", "abra", "abrir". */
const AR = "(?:ar?|e)";
const IR = "(?:er?|a|ir)";
const SEND = `(?:envi|mand)${AR}|send`;
const DELETE = `(?:borr|elimin)${AR}|delete`;
const OPEN = `abr${IR}|open`;
const PUT = "pon(?:er|ga)?";
/** Orders that only answer the question of their own tool, and what that tool works on: "bórralo" is no yes to "¿Lo envío?". */
const OWN_ORDERS: ReadonlyArray<readonly [tool: RegExp, verbs: string, object?: string]> = [
  [/^send_message$/, SEND, "mensaje"],
  [/^submit_/, SEND, "formulario"],
  [/^send_prompt$/, SEND, "prompt|borrador|mensaje"],
  [/^prepare_message$/, `escrib${IR}|prepar${AR}|${SEND}`, "mensaje"],
  [/^(?:write_prompt$|fill)/, `escrib${IR}|${PUT}`],
  [/^delete_file$/, `${DELETE}|(?:envi|mand)${AR}l[oa]s? a la papelera`, "archivo|documento"],
  [/^(?:delete_|memory$)/, DELETE, "nota|recordatorio|recuerdos?"],
  [/^(?:upload|inject)_/, `sub${IR}|(?:adjunt|pegu?)${AR}|${SEND}`, "archivo|documento"],
  [/^(?:create_|git_commit$|take_screenshot$)/, `(?:cre|guard|anot|apunt)${AR}`, "nota|recordatorio|archivo|cambios"],
  [/^copy_/, `copi${AR}`, "archivo"],
  [/^rename_/, `(?:cambi|renombr)${AR}|muev[ea]|mover`, "archivo|nombre"],
  [/^close_/, `cierr[ea]|cerrar|desconect${AR}(?:te|se)?`],
  [/^restart_/, `reinici${AR}`],
  [/^reveal_/, `(?:muestr|mostr|ensen)${AR}|${OPEN}`, "archivo"],
  [/^browser_search/, `bus(?:c|qu)${AR}|${OPEN}`],
  [/^read_/, "le(?:er?|a)|read", "pagina"],
  [/^click$/, `(?:puls|presion)${AR}`, "boton"],
  [/^(?:play|resume)_/, `${PUT}|reprodu(?:ce|zca|cir)|reanud${AR}`, "musica|cancion|playlist"],
  [/^pause_/, `paus${AR}`, "musica|cancion"],
  [/^git_pull$/, `(?:baj|descarg)${AR}`, "cambios"],
  [/^git_checkout$/, `cambi${AR}`, "rama"],
  [/^(?:open|launch|navigate|research|switch|youtube|inspect)_|^agent$/, OPEN, "archivo|documento|carpeta|pagina|aplicacion"],
];
const ON = `activ${AR}`;
const OFF = `des${ON}`;
const ANY_VERB = [...OWN_ORDERS.map(([, verbs]) => verbs), ON, OFF].join("|");
const IT = "(?:me|se)?l[oa]s?";

const DO_NOT =
  "no (?:(?:me|se) )?(?:l[oae]s? )?(?:hag|envi|mand|borr|elimin|descart|abr|cre|guard|anot|apunt|escrib|pong|sub|adjunt|copi|cambi|renombr|muev|cierr|le|busqu|reinici|pauses|baj|descargu|entr|sig|activ|desactiv)[ae]s(?: nada)?";
/** Also "no, espera", "mejor no lo envíes" and "no borres nada". */
const NO = new RegExp(
  "^(?:no |mejor )*(?:no(?:pe?)?|nah|negativo|nada|nunca|para nada|(?:mejor|todavia|aun|ahora|ya|asi|por ahora) no|(?:claro|por supuesto) que no|no importa|cancela(?:r|lo|la)?|cancelado|olvidalo|" +
    `dejal[oa]s?(?: asi)?|para|detente|alto|stop|cancel|espera(?:te)?(?: un (?:momento|poco))?|${DO_NOT})(?: (?:no|gracias|quiero|todavia|ahora|aun|por ahora|asi no))*$`,
);
const TAIL = "(?: (?:ya|ahora|mismo|asi|pues|de una vez|tod[oa]s?|por favor))*";
/** "Bórralo" to "¿Lo envío?" means that the text goes away unsent. */
const NOT_SENT = new RegExp(`^(?:(?:si|no|mejor) )*(?:borr|elimin|descart)${AR}(?:l[oa])?(?: (?:el|ese) (?:mensaje|formulario|prompt|borrador))?${TAIL}$`);

type Asked = Pick<PendingAction, "toolName" | "args"> & Partial<Pick<PendingAction, "message">>;

/** "Envíalo", "sí, envíalo" or "envíalo ya". */
function says(phrase: string, order: string): boolean {
  return new RegExp(`^(?:(?:${AGREE}|${DO_IT}|listo|ya) )*(?:por favor )?(?:${order})${TAIL}$`).test(phrase);
}

/** The order that the question is about: "envíalo", "ábrelo". */
export function isOwnOrder(input: string, { toolName, args, message }: Asked): boolean {
  const [, verbs = opposite(toolName, args), object] = OWN_ORDERS.find(([tool]) => tool.test(toolName)) ?? [];
  const order = verbs && `(?:${verbs})(?:${IT}|l[ea]s?| it)?${object ? `(?: (?:el|la|los|mi|ese|esa) (?:${object}))?` : ""}`;
  const goOn = message?.endsWith("¿Sigo?") ? "sig(?:ue|a)|continua" : undefined;
  const orders = [order, goOn].filter(Boolean).join("|");
  return orders !== "" && says(phraseOf(input), orders);
}

/** Tools that can do one thing and its opposite. */
function opposite(toolName: string, args: unknown): string | undefined {
  const { enabled, level, delta = 0, mute } = (args ?? {}) as { enabled?: boolean; level?: number; delta?: number; mute?: boolean };
  if (toolName === "toggle_startup") return enabled ? ON : OFF;
  if (toolName !== "set_volume") return undefined;
  if (mute) return `silenci${AR}`;
  return level !== undefined ? PUT : delta < 0 ? `baj${AR}` : `sub${IR}`;
}

/** A short, unmistakable yes to that question. "Sí, pero mañana" is not one, and neither is an order for something else. */
export function isYes(input: string, asked?: Asked): boolean {
  return YES.test(phraseOf(input)) || (asked !== undefined && isOwnOrder(input, asked));
}

export function isNo(input: string, asked?: Asked): boolean {
  const phrase = phraseOf(input);
  return NO.test(phrase) || (asked !== undefined && /^(?:send|submit)_/.test(asked.toolName) && NOT_SENT.test(phrase));
}

/** "Guárdalo" or "sí, bórralo": an order about something that is not in the sentence. */
export function isBareOrder(input: string): boolean {
  return says(phraseOf(input), `(?:${ANY_VERB})${IT}`);
}
