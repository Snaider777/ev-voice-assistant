import type { Logger } from "../../logging/index.js";
import type { PermissionDecision, PermissionManager } from "../permissions/manager.js";
import type { RiskLevel } from "../permissions/types.js";
import type { PendingConfirmations } from "./confirmations.js";
import type { Reply, Turn } from "./types.js";

export interface Action {
  name: string;
  args?: unknown;
  risk: RiskLevel;
  /** Asked when the action needs permission, e.g. "Voy a borrar notas.txt. ¿Lo borro?" */
  question: string;
  /** Said after a "no". */
  declined?: string;
  run(turn: Turn): Promise<Reply>;
}

export interface GateOptions {
  /** For calls the user did not write, made after reading external text. */
  mustAsk?: boolean;
  /** The call contacts an address that the user did not give: then even a read asks. */
  unknownAddress?: boolean;
}

export interface GateResult extends Reply {
  outcome: "done" | "asked" | "denied";
}

/** The only door to anything that acts: rules, music, browser, plans and the model all go through it (§33). */
export class ActionGate {
  constructor(private readonly deps: { permissions: PermissionManager; pending: PendingConfirmations; logger: Logger }) {}

  decide(risk: RiskLevel, turn: Turn, options: GateOptions = {}): PermissionDecision {
    const decision = this.deps.permissions.canExecute(risk, turn.profile.permissions);
    return decision === "allow" && options.mustAsk && (risk !== "READ_ONLY" || options.unknownAddress) ? "ask" : decision;
  }

  async perform(action: Action, turn: Turn, options: GateOptions = {}): Promise<GateResult> {
    const { pending, logger } = this.deps;
    const decision = this.decide(action.risk, turn, options);
    if (decision === "deny") {
      logger.info("Action denied", { action: action.name, userId: turn.userId, risk: action.risk });
      return { outcome: "denied", text: `Eso no está permitido en tu perfil, que está en modo ${turn.profile.permissions.mode}.` };
    }
    if (decision === "ask") {
      logger.info("Action needs confirmation", { action: action.name, userId: turn.userId, risk: action.risk });
      pending.ask(turn.userId, { toolName: action.name, args: action.args ?? {}, message: action.question, run: (t) => action.run(t), ...(action.declined ? { declined: action.declined } : {}) });
      return { outcome: "asked", text: action.question, usedTool: action.name };
    }
    return { outcome: "done", ...(await action.run(turn)) };
  }
}
