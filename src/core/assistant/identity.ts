import type { SessionManager } from "../users/session.js";
import { readIntroduction, readUserSwitch } from "../users/session.js";
import type { UserRegistry } from "../users/registry.js";
import type { UserProfile } from "../users/types.js";
import { commandBody, phraseOf } from "../text.js";

const ACTIVE_PROFILE = /^(?:(?:que|cual) (?:perfil|usuario) (?:esta activo|es el activo|estoy usando|esta usando ev)|perfil activo|usuario activo)$/;
const CHANGE_PROFILE = /^cambia(?:r)? (?:de|el) (?:perfil|usuario)$/;
const WHO_AM_I = /^(?:(?:sabes )?quien soy(?: yo)?|identifica mi voz|who am i)$/;
const ENROLL_VOICE = /^(?:registra(?:r)?|enrola(?:r)?|enrolla(?:r)?|aprende(?:te)?|guarda(?:r)?) (?:mi )?voz(?: para \w+)?$/;
const MANAGE_PROFILE = /^(?:crea(?:r)? (?:un |otro )?(?:nuevo )?perfil|(?:elimina|borra)(?:r)? mi perfil|cambia(?:r)? mi nombre)(?: .+)?$/;
const UNKNOWN_PROFILE = /^cambia(?:me|r)?\s+al\s+(?:perfil|usuario)\s+(?:de\s+)?(.+)$/i;

export interface IdentityAnswer {
  text: string;
  /** EV asks who is speaking. */
  asksName?: boolean;
}

export interface SwitchRequest {
  userId: string;
  rest: string;
}

/** Who is speaking. The profile only changes when someone says who they are (§6, §11). */
export class Identity {
  /** EV has just asked for the name, so the name alone is an answer. */
  private nameAsked = false;
  /** The same, for the sentence being answered. */
  private answering = false;

  constructor(
    private readonly users: UserRegistry,
    private readonly sessions: SessionManager,
  ) {}

  /** `dictating`: "soy Sam y necesito…" is text of the draft, unless it says nothing else or a comma follows the name. */
  switchRequest(input: string, dictating = false): SwitchRequest | null {
    const asked = (this.answering = this.nameAsked);
    this.nameAsked = false;
    // "Sí, soy Sam" and "no, Sam" answer the question; "no soy Sam" does not say who it is
    const text = asked ? input.replace(/^\s*(?:s[ií][\s,.]+|no\s*[,.]\s*)/i, "") : input;
    const unknown = asked || !this.sessions.getActiveUserId();
    const said = unknown ? readIntroduction(text, this.users) : readUserSwitch(text, this.users);
    if (said && (said.certainty === "clear" || (said.certainty === "likely" && !dictating))) return said;
    const name = asked ? this.users.matchName(commandBody(text)) : null;
    return name ? { userId: name, rest: "" } : null;
  }

  /** "Soy Sam el de siempre", said with another profile active: running it as that one would mix their data. */
  doubt(input: string): IdentityAnswer | null {
    const said = readUserSwitch(input, this.users);
    return said?.certainty === "doubtful" && said.userId !== this.sessions.getActiveUserId() ? this.askName() : null;
  }

  /** Questions about profiles, answered with or without an active user. */
  answer(input: string): IdentityAnswer | null {
    const phrase = phraseOf(input);
    const profile = this.active();
    const names = this.users.getAll().map((p) => p.displayName);
    if (this.answering && phrase === "si") return this.askName();
    if (ACTIVE_PROFILE.test(phrase)) {
      return profile ? { text: `El perfil activo es ${profile.displayName}.` } : this.askName("No hay un perfil activo. ");
    }
    if (WHO_AM_I.test(phrase)) return { text: profile ? `Eres ${profile.displayName}.` : this.notIdentified() };
    if (CHANGE_PROFILE.test(phrase)) return this.askName();
    if (ENROLL_VOICE.test(phrase)) {
      return { text: `Todavía no puedo reconocer a las personas por su voz. Dime «soy ${names[0] ?? "tu nombre"}» y uso tu perfil.` };
    }
    if (MANAGE_PROFILE.test(phrase)) return { text: "Todavía no puedo crear ni cambiar perfiles desde aquí. Se configuran en config/local.json." };
    const unknown = UNKNOWN_PROFILE.exec(commandBody(input));
    return unknown ? { text: `No encontré el perfil "${unknown[1]}". Los que tengo son: ${names.join(", ")}.` } : null;
  }

  notIdentified(): string {
    return this.askName("No pude identificarte con suficiente confianza. ").text;
  }

  active(): UserProfile | undefined {
    const id = this.sessions.getActiveUserId();
    return id ? this.users.get(id) : undefined;
  }

  private askName(before = ""): IdentityAnswer {
    this.nameAsked = true;
    return { text: before + this.users.whoAreYouQuestion(), asksName: true };
  }
}

export function greeting(profile: UserProfile, now: Date, timeZone: string): string {
  const hour = Number(now.toLocaleTimeString("en-US", { timeZone, hour12: false, hour: "numeric" }).slice(0, 2)) % 24;
  const hello = hour >= 5 && hour < 12 ? "¡Buenos días" : hour >= 12 && hour < 19 ? "¡Buenas tardes" : "¡Buenas noches";
  return `${hello}, ${profile.displayName}! ${profile.greetingFollowUp?.trim() || "¿Qué tal ha estado tu día?"}`;
}
