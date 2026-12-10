export * from "./types.js";
export * from "./store.js";

import { z } from "zod";
import type { EVTool } from "../types.js";
import type { MessagingStore } from "./store.js";
import type { BrowserAutomationService } from "../browser/types.js";

export function createMessagingTools(store: MessagingStore, browser?: BrowserAutomationService, getActiveUserId?: () => string | null): Record<string, EVTool> {
  const requireUser = () => {
    const uid = getActiveUserId?.();
    if (!uid) throw new Error("NO_ACTIVE_USER: ¿Quién eres? Di 'soy' y tu nombre.");
    return uid;
  };

  const prepareDraft: EVTool<{ to: string; text: string; channel?: string }, { draftId: string; preview: string }> = {
    name: "prepare_message",
    description: "Prepara borrador de mensaje sin enviar (LOW). Requiere confirmación para enviar.",
    inputSchema: z.object({ to: z.string().min(1), text: z.string().min(1), channel: z.string().optional() }),
    riskLevel: "LOW",
    async execute(input) {
      const uid = requireUser();
      const draft = store.createDraft({ to: input.to, text: input.text, channel: input.channel, userId: uid });
      // Optionally open messaging website in browser (mock)
      if (browser) {
        try {
          const url = draft.channel === "whatsapp" ? "https://web.whatsapp.com" : `https://example.com/messaging/${draft.channel ?? "generic"}`;
          if (!browser.isOpen(uid)) await browser.openEdge(uid);
          // Find recipient is simulated; we just navigate
          await browser.navigate(uid, url).catch(() => {});
        } catch {
          // non-fatal
        }
      }
      return {
        success: true,
        tool: "prepare_message",
        data: { draftId: draft.id, preview: `Para ${draft.to} (${draft.channel}): "${draft.text}"` },
      };
    },
  };

  const sendMessage: EVTool<{ draftId: string }, { sent: boolean; draftId: string }> = {
    name: "send_message",
    description: "Envía mensaje preparado (HIGH) — requiere confirmación explícita.",
    inputSchema: z.object({ draftId: z.string().min(1) }),
    riskLevel: "HIGH",
    async execute(input) {
      const uid = requireUser();
      const draft = store.getDraftForUser(input.draftId, uid);
      if (!draft) return { success: false, tool: "send_message", error: { code: "DRAFT_NOT_FOUND", message: `Borrador no encontrado o no pertenece a tu perfil` } };
      if (draft.status !== "draft") return { success: false, tool: "send_message", error: { code: "ALREADY_SENT", message: `Borrador ya ${draft.status}` } };
      // In real browser, would click Send; here just mark sent
      store.markSent(input.draftId, uid);
      if (browser) {
        // Simulate clicking send (would require confirmation already granted by PermissionManager/pending flow)
        await browser.click(uid, "[data-testid='send']").catch(() => {});
      }
      return { success: true, tool: "send_message", data: { sent: true, draftId: input.draftId } };
    },
  };

  const fillForm: EVTool<{ selector?: string; fields: Record<string, string>; submit?: boolean }, { filled: boolean; pendingId?: string }> = {
    name: "fill_form",
    description: "Rellena formulario (MEDIUM). Si submit=true requiere confirmación (HIGH).",
    inputSchema: z.object({
      selector: z.string().optional(),
      fields: z.record(z.string()),
      submit: z.boolean().optional(),
    }),
    riskLevel: "MEDIUM",
    async execute(input) {
      const uid = requireUser();
      if (!browser) throw new Error("BROWSER_NOT_AVAILABLE");
      for (const [sel, val] of Object.entries(input.fields)) {
        await browser.fill(uid, sel, val);
      }
      if (input.submit) {
        // Submitting is HIGH — create pending confirmation instead of auto-submitting
        const pending = store.createPending({
          userId: uid,
          action: "submit_form",
          payload: input,
          message: `Voy a enviar el formulario con ${Object.keys(input.fields).length} campos. ¿Lo envío?`,
        });
        return { success: true, tool: "fill_form", data: { filled: true, pendingId: pending.id } };
      }
      return { success: true, tool: "fill_form", data: { filled: true } };
    },
  };

  return { prepare_message: prepareDraft, send_message: sendMessage, fill_form: fillForm };
}
