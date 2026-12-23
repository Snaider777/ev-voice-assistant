import { LLMError } from "../../providers/llm/types.js";
import { friendlyBrowserMessage } from "../../tools/browser/errors.js";

export const CANCELLED = "Cancelado.";

export function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (e instanceof LLMError && e.code === "ABORTED") || (e instanceof Error && e.name === "AbortError");
}

/** What to say when the model does not answer. Local functions do not need it (§57). */
export function llmFailureMessage(e: unknown): string {
  const reason = e instanceof LLMError ? e.message : "El modelo de lenguaje no respondió.";
  return `${reason.replace(/[.\s]*$/, "")}. Sigo disponible para lo local: música, volumen, archivos, recordatorios y aplicaciones.`;
}

/** Natural sentence for a browser failure; the technical detail goes to the log only (§51). */
export function browserFailureMessage(e: unknown): string {
  return friendlyBrowserMessage(e) ?? "No pude completar eso en el navegador.";
}
