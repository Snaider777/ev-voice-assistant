import type { BrowserPageLike } from "../browser/controllers/base.js";
import { BrowserError } from "../browser/errors.js";
import { gotoOrFail, waitUntil } from "../browser/navigation.js";
import { fold, sameText, textKey } from "../browser/text.js";
import type { WhatsAppMessenger } from "./types.js";

/**
 * WhatsApp Web in the user's own browser session (§27).
 * Writing never sends: the text is inserted, never typed with Enter. Sending clicks the button once
 * and only counts when the message left the text box and WhatsApp marked it as sent.
 */

const HOST = "web.whatsapp.com";
const HOME = "https://web.whatsapp.com/";

export const WhatsAppSelectors = {
  ready: "#side, #pane-side",
  login: "canvas[aria-label*='scan' i], canvas[aria-label*='escan' i], [data-testid='qrcode'], div[data-ref] canvas",
  search: "#side input[type='text'], #side [contenteditable='true']",
  chatNames: "#pane-side span[dir='auto'][title]",
  openChat: "#main header span[dir='auto']",
  composer: "#main footer [contenteditable='true']",
  send: "#main footer button[aria-label='Enviar'], #main footer button[aria-label='Send'], #main footer button:has([data-icon*='send'])",
  invalidPhone: "[data-animate-modal-popup='true'], div[role='dialog']",
} as const;

export interface WhatsAppHost {
  getOrOpenTab(userId: string, host: string, url: string): Promise<BrowserPageLike>;
}

interface Outgoing {
  count: number;
  id: string;
  text: string;
  pending: boolean;
}

/** Picks the chat for a spoken name. Throws when there is none or when several people fit. */
export function pickContact(to: string, names: string[]): string {
  const wanted = fold(to);
  const unique = [...new Map(names.map((n) => [fold(n), n])).values()];
  const exact = unique.find((n) => fold(n) === wanted);
  if (exact) return exact;
  const words = wanted.split(" ");
  const partial = unique.filter((n) => {
    const parts = fold(n).split(/[^\p{L}\p{N}]+/u);
    return words.every((w) => parts.includes(w));
  });
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new BrowserError("AMBIGUOUS_CONTACT", `Hay varios contactos que coinciden con "${to}": ${partial.slice(0, 4).join(", ")}. ¿A cuál le escribo?`);
  }
  throw new BrowserError("CONTACT_NOT_FOUND", `No encontré a "${to}" en WhatsApp.`);
}

function phoneDigits(to: string): string | null {
  const digits = to.replace(/[\s()+.-]/g, "");
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BrowserError("CANCELLED", "Cancelado. No envié nada.");
}

export class WhatsAppWeb implements WhatsAppMessenger {
  /** Text EV left written per user, to tell it apart from something the user was writing. */
  private written = new Map<string, string>();
  /** One action at a time per user: they share the same tab. */
  private queue = new Map<string, Promise<unknown>>();

  constructor(
    private readonly host: WhatsAppHost,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  writeDraft(userId: string, to: string, text: string, signal?: AbortSignal): Promise<{ chat: string }> {
    return this.oneAtATime(userId, async () => {
      if (!textKey(text)) throw new BrowserError("TEXT_NOT_VERIFIABLE", "No puedo comprobar un mensaje que no tiene letras ni números.");
      const page = await this.openReady(userId);
      checkCancelled(signal);
      const chat = await this.openChat(page, to);
      checkCancelled(signal);
      await this.write(userId, page, chat, text);
      return { chat };
    });
  }

  send(userId: string, target: { chat: string; to: string }, text: string, signal?: AbortSignal): Promise<void> {
    return this.oneAtATime(userId, async () => {
      const page = await this.openReady(userId);
      if (!(await this.isChatOpen(page, target.chat))) {
        const opened = await this.openChat(page, phoneDigits(target.to) ? target.to : target.chat);
        if (textKey(opened) !== textKey(target.chat)) throw new BrowserError("CHAT_NOT_OPENED", `No pude volver a abrir el chat de ${target.chat}. No envié nada.`);
      }
      const current = await this.composerText(page);
      if (!textKey(current)) await this.write(userId, page, target.chat, text);
      else if (!sameText(text, current)) {
        throw new BrowserError("DRAFT_CHANGED", `El texto escrito en el chat de ${target.chat} ya no es el que me confirmaste. No envié nada.`);
      }

      const before = await this.outgoing(page);
      checkCancelled(signal);
      await page
        .locator(WhatsAppSelectors.send)
        .first()
        .click({ timeout: 4000 })
        .catch(() => {
          throw new BrowserError("SEND_FAILED", "No encontré el botón de enviar de WhatsApp. El mensaje sigue escrito, sin enviar.");
        });
      await this.confirmSent(page, target.chat, text, before);
      this.written.delete(userId);
    });
  }

  private async confirmSent(page: BrowserPageLike, chat: string, text: string, before: Outgoing): Promise<void> {
    const left = await waitUntil(async () => !textKey(await this.composerText(page)), 5000, 250, this.sleep);
    if (!left) throw new BrowserError("SEND_FAILED", `WhatsApp no envió el mensaje: el texto sigue escrito en el chat de ${chat}.`);
    let queued = false;
    const sent = await waitUntil(
      async () => {
        const now = await this.outgoing(page);
        const isNew = now.count > before.count || (now.id !== "" && now.id !== before.id);
        const mine = isNew && sameText(text, now.text);
        queued = mine && now.pending;
        return mine && !now.pending;
      },
      12_000,
      300,
      this.sleep,
    );
    if (sent) return;
    if (queued) throw new BrowserError("SEND_QUEUED", `WhatsApp dejó el mensaje para ${chat} en espera y todavía no lo envía, quizá por la conexión. Saldrá solo; no hace falta repetirlo.`);
    throw new BrowserError("SEND_NOT_CONFIRMED", `El mensaje salió del cuadro de texto, pero no pude confirmar que ${chat} lo tenga en el chat. Revísalo antes de repetirlo.`);
  }

  private async openReady(userId: string): Promise<BrowserPageLike> {
    const page = await this.host.getOrOpenTab(userId, HOST, HOME);
    // The first load downloads the chats and can take a while
    const loaded = await page
      .locator(`${WhatsAppSelectors.ready}, ${WhatsAppSelectors.login}`)
      .first()
      .waitFor({ state: "visible", timeout: 45_000 })
      .then(() => true, () => false);
    if (!loaded) throw new BrowserError("WHATSAPP_NOT_LOADED", "WhatsApp Web no terminó de cargar. Inténtalo de nuevo en un momento.");
    if ((await page.locator(WhatsAppSelectors.ready).count()) === 0) {
      throw new BrowserError("WHATSAPP_NOT_LOGGED_IN", "WhatsApp Web no tiene la sesión iniciada. Escanea el código QR en el navegador una vez y vuelve a pedírmelo.");
    }
    return page;
  }

  private async openChat(page: BrowserPageLike, to: string): Promise<string> {
    const phone = phoneDigits(to);
    if (phone) return this.openPhone(page, phone);
    if (await this.isChatOpen(page, to)) return (await this.openChatName(page)) || to;

    const search = page.locator(WhatsAppSelectors.search).first();
    await search.fill(to, { timeout: 5000 }).catch(() => {
      throw new BrowserError("UI_CALIBRATION_REQUIRED", "No encontré el buscador de WhatsApp; puede que la página haya cambiado.");
    });
    await this.sleep(700); // the list still shows the previous results
    let names: string[] = [];
    let failure: unknown = null;
    const chat = await waitUntil(
      async () => {
        names = await this.chatNames(page);
        try {
          failure = null;
          return pickContact(to, names);
        } catch (e) {
          failure = e;
          return null;
        }
      },
      4000,
      400,
      this.sleep,
    );
    if (!chat) throw failure ?? new BrowserError("CONTACT_NOT_FOUND", `No encontré a "${to}" en WhatsApp.`);
    await page.locator(WhatsAppSelectors.chatNames).nth(names.indexOf(chat)).click({ timeout: 4000 }).catch(() => {});
    if (!(await waitUntil(() => this.isChatOpen(page, chat), 6000, 250, this.sleep))) {
      throw new BrowserError("CHAT_NOT_OPENED", `Encontré a ${chat}, pero no pude abrir su chat en WhatsApp.`);
    }
    return chat;
  }

  private async openPhone(page: BrowserPageLike, phone: string): Promise<string> {
    await gotoOrFail(page, `https://${HOST}/send?phone=${phone}`);
    await page
      .locator(`${WhatsAppSelectors.composer}, ${WhatsAppSelectors.invalidPhone}`)
      .first()
      .waitFor({ state: "visible", timeout: 45_000 })
      .catch(() => {});
    const ready = await waitUntil(async () => (await page.locator(WhatsAppSelectors.composer).count()) > 0, 10_000, 500, this.sleep);
    if (!ready) throw new BrowserError("CONTACT_NOT_FOUND", `WhatsApp no reconoce el número ${phone}. Dímelo con el código de país.`);
    return (await this.openChatName(page)) || phone;
  }

  private async write(userId: string, page: BrowserPageLike, chat: string, text: string): Promise<void> {
    const existing = await this.composerText(page);
    const mine = this.written.get(userId);
    if (textKey(existing) && !(mine && sameText(mine, existing))) {
      throw new BrowserError("COMPOSER_NOT_EMPTY", `En el chat de ${chat} ya hay un texto sin enviar. No lo toqué; envíalo o bórralo y vuelve a pedírmelo.`);
    }
    await page.locator(WhatsAppSelectors.composer).first().fill(text, { timeout: 5000 }).catch(() => {
      throw new BrowserError("UI_CALIBRATION_REQUIRED", `Abrí el chat de ${chat}, pero no pude escribir el mensaje.`);
    });
    if (!(await waitUntil(async () => sameText(text, await this.composerText(page)), 2500, 250, this.sleep))) {
      throw new BrowserError("UI_CALIBRATION_REQUIRED", `Abrí el chat de ${chat}, pero el mensaje no quedó bien escrito. No envié nada.`);
    }
    this.written.set(userId, text);
  }

  private composerText(page: BrowserPageLike): Promise<string> {
    return page.locator(WhatsAppSelectors.composer).first().innerText({ timeout: 4000 });
  }

  private chatNames(page: BrowserPageLike): Promise<string[]> {
    return page.locator(WhatsAppSelectors.chatNames).evaluateAll((els: any[]) => els.map((el) => el.getAttribute("title") || ""));
  }

  private async openChatName(page: BrowserPageLike): Promise<string> {
    const names: string[] = await page.locator(WhatsAppSelectors.openChat).allInnerTexts();
    return names.map((n) => n.trim()).find(Boolean) ?? "";
  }

  private async isChatOpen(page: BrowserPageLike, name: string): Promise<boolean> {
    const open = textKey(await this.openChatName(page));
    return open !== "" && open === textKey(name);
  }

  private outgoing(page: BrowserPageLike): Promise<Outgoing> {
    return page.evaluate(() => {
      const all = Array.from(document.querySelectorAll("#main .message-out"));
      const last = all[all.length - 1] as any;
      if (!last) return { count: 0, id: "", text: "", pending: false };
      const row = last.closest("[data-id]");
      return {
        count: all.length,
        id: (row && row.getAttribute("data-id")) || "",
        text: String((last.querySelector(".selectable-text") || last).innerText || ""),
        pending: !!last.querySelector("[data-icon='msg-time']"),
      };
    });
  }

  private async oneAtATime<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queue.get(userId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    this.queue.set(userId, run.catch(() => {}));
    return run;
  }
}
