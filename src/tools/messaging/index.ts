export * from "./types.js";
export * from "./store.js";

import { z } from "zod";
import type { EVTool, ToolContext, ToolResultError } from "../types.js";
import type { MessagingStore } from "./store.js";
import type { BrowserAutomationService } from "../browser/types.js";
import { BrowserError, browserToolError } from "../browser/errors.js";
import { requireOwner } from "../browser/tools.js";
import { fold } from "../browser/text.js";

function fail(tool: string, code: string, message: string): ToolResultError {
  return { success: false, tool, error: { code, message } };
}

/** WhatsApp is the only real channel, so it is the one used when the user names none. */
function normalizeChannel(channel?: string): string {
  const c = fold(channel ?? "").replace(/\s+/g, "");
  return !c || c === "generic" || /^(?:whats?app?|wh?ats?app?|wasap|guasap)(?:web)?$/.test(c) ? "whatsapp" : (channel as string).trim();
}

/** `_getActiveUserId` is ignored: the owner always comes from the call's context (§37). */
export function createMessagingTools(store: MessagingStore, browser?: BrowserAutomationService, _getActiveUserId?: () => string | null): Record<string, EVTool> {
  const whatsApp = () => {
    const messenger = browser?.getWhatsApp?.();
    if (!messenger) throw new BrowserError("BROWSER_NOT_AVAILABLE", "No tengo acceso al navegador para usar WhatsApp Web.");
    return messenger;
  };

  const prepareDraft: EVTool<{ to: string; text: string; channel?: string }, { draftId: string; preview: string; chat: string }> = {
    name: "prepare_message",
    description:
      "Busca el contacto en WhatsApp Web y deja el mensaje escrito SIN enviarlo. Devuelve draftId, que usa send_message para enviarlo. Solo funciona con WhatsApp.",
    inputSchema: z.object({
      to: z.string().min(1).describe("Nombre del contacto o grupo como aparece en WhatsApp, o teléfono con código de país"),
      text: z.string().min(1).max(4000),
      channel: z.string().optional().describe("Solo 'whatsapp'"),
    }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a dejar escrito en WhatsApp un mensaje para ${input.to}, sin enviarlo. ¿Lo hago?`,
    describe: (out) => `Dejé escrito, sin enviar, el mensaje ${out.preview}. ¿Quieres que lo envíe?`,
    async execute(input, context) {
      try {
        const uid = requireOwner(context);
        const channel = normalizeChannel(input.channel);
        if (channel !== "whatsapp") {
          return fail("prepare_message", "NOT_SUPPORTED", `Todavía no puedo escribir ni enviar mensajes por ${channel}. Solo por WhatsApp Web.`);
        }
        const { chat } = await whatsApp().writeDraft(uid, input.to.trim(), input.text, context?.signal);
        const draft = store.createDraft({ to: input.to.trim(), text: input.text, channel, userId: uid, chat });
        return { success: true, tool: "prepare_message", data: { draftId: draft.id, chat, preview: `Para ${chat} (WhatsApp): "${draft.text}"` } };
      } catch (e) {
        return browserToolError("prepare_message", e);
      }
    },
  };

  const sendMessage: EVTool<{ draftId: string }, { sent: boolean; draftId: string; chat: string }> = {
    name: "send_message",
    description: "Envía por WhatsApp Web un mensaje preparado antes con prepare_message. Comprueba que salió. Siempre pide confirmación.",
    inputSchema: z.object({ draftId: z.string().min(1).describe("El draftId que devolvió prepare_message") }),
    riskLevel: "HIGH",
    confirmation(input) {
      const draft = store.getDraft(input.draftId);
      return draft ? `Voy a enviar por WhatsApp a ${draft.chat ?? draft.to}: "${draft.text}". ¿Lo envío?` : "Voy a enviar el mensaje preparado. ¿Lo envío?";
    },
    describe: (out) => `Mensaje enviado a ${out.chat}.`,
    async execute(input, context) {
      const tool = "send_message";
      try {
        const uid = requireOwner(context);
        const draft = store.getDraftForUser(input.draftId, uid);
        if (!draft) return fail(tool, "DRAFT_NOT_FOUND", "No tengo ese mensaje preparado en tu perfil.");
        if (draft.status === "sent") return fail(tool, "ALREADY_SENT", "Ese mensaje ya se envió.");
        if (draft.status === "sending") return fail(tool, "ALREADY_SENDING", "Ese mensaje ya se está enviando.");
        if (draft.status === "unconfirmed") return fail(tool, "SEND_NOT_CONFIRMED", "Ya intenté enviar ese mensaje y no pude confirmarlo. Revisa el chat; si no salió, prepáralo de nuevo.");
        if (draft.status !== "draft") return fail(tool, "DRAFT_CANCELLED", "Ese mensaje está cancelado.");
        if (draft.channel !== "whatsapp") return fail(tool, "NOT_SUPPORTED", "Solo puedo enviar mensajes por WhatsApp Web. No envié nada.");
        const messenger = whatsApp();
        const chat = draft.chat ?? draft.to;
        store.setStatus(draft.id, uid, "sending");
        try {
          await messenger.send(uid, { chat, to: draft.to }, draft.text, context?.signal);
        } catch (e) {
          const left = e instanceof BrowserError && (e.code === "SEND_NOT_CONFIRMED" || e.code === "SEND_QUEUED");
          store.setStatus(draft.id, uid, left ? "unconfirmed" : "draft");
          throw e;
        }
        store.markSent(draft.id, uid);
        return { success: true, tool, data: { sent: true, draftId: draft.id, chat } };
      } catch (e) {
        return browserToolError(tool, e);
      }
    },
  };

  const requireBrowser = (context?: ToolContext) => {
    const uid = requireOwner(context);
    if (!browser) throw new BrowserError("BROWSER_NOT_AVAILABLE", "No tengo acceso al navegador.");
    return { uid, browser };
  };

  const fillForm: EVTool<{ fields: Record<string, string> }, { filled: Array<{ field: string; value: string }>; submitted: false }> = {
    name: "fill_form",
    description:
      "Rellena campos del formulario abierto en el navegador, sin enviarlo. `fields` usa como clave el nombre visible de cada campo (p. ej. \"Correo\") y como valor lo que el usuario dictó. No inventes datos: pregunta los que falten.",
    inputSchema: z.object({ fields: z.record(z.string(), z.string()).refine((f) => Object.keys(f).length > 0, "Falta al menos un campo") }),
    riskLevel: "MEDIUM",
    confirmation: (input) => `Voy a rellenar ${Object.entries(input.fields).map(([k, v]) => `${k}: "${v}"`).join(", ")}. ¿Lo hago?`,
    describe: (out) => `Rellené ${out.filled.map((f) => f.field).join(", ")}. No he enviado el formulario; ¿quieres que lo envíe?`,
    async execute(input, context) {
      try {
        const { uid, browser } = requireBrowser(context);
        const filled = await browser.fillForm(uid, input.fields);
        return { success: true, tool: "fill_form", data: { filled, submitted: false } };
      } catch (e) {
        return browserToolError("fill_form", e);
      }
    },
  };

  const submitForm: EVTool<Record<string, never>, { url: string; title: string }> = {
    name: "submit_form",
    description: "Envía el formulario que se rellenó con fill_form y comprueba que la página lo aceptó. Siempre pide confirmación.",
    inputSchema: z.object({}) as z.ZodType<Record<string, never>>,
    riskLevel: "HIGH",
    confirmation: () => "Voy a enviar el formulario que rellené. ¿Lo envío?",
    describe: (out) => `Envié el formulario.${out.title ? ` La página ahora muestra "${out.title}".` : ""}`,
    async execute(_input, context) {
      try {
        const { uid, browser } = requireBrowser(context);
        const { url, title } = await browser.submitForm(uid);
        return { success: true, tool: "submit_form", data: { url, title } };
      } catch (e) {
        return browserToolError("submit_form", e);
      }
    },
  };

  return { prepare_message: prepareDraft, send_message: sendMessage, fill_form: fillForm, submit_form: submitForm } as unknown as Record<string, EVTool>;
}
