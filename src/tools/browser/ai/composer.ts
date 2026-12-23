import type { BrowserPageLike } from "../controllers/base.js";
import { BrowserError } from "../errors.js";
import { waitUntil } from "../navigation.js";
import { sameText, textKey } from "../text.js";

/** Writing and sending in the text box of an AI site, always read back from the page. */

export interface ComposerSelectors {
  composer: string[];
  sendButton: string[];
  stopButton: string[];
  /** Messages already sent by the user. */
  userTurns: string;
}

const SHORT = { timeout: 1200 };

/** Text in the first visible composer, or null if the page has none. */
export async function readComposer(page: BrowserPageLike, composer: string[]): Promise<string | null> {
  const text = await page.evaluate((selectors: string[]) => {
    for (const s of selectors) {
      const el = document.querySelector(s) as any;
      if (el) return String((el.value ?? el.innerText) || "");
    }
    return null;
  }, composer);
  return typeof text === "string" ? text : null;
}

function writeWithEvents(page: BrowserPageLike, selector: string, text: string): Promise<boolean> {
  return page.evaluate(
    ({ selector, text }: { selector: string; text: string }) => {
      const node = document.querySelector(selector) as any;
      if (!node) return false;
      node.focus();
      const target = "value" in node ? null : node.querySelector("p") || node;
      if (target) target.textContent = text;
      else node.value = text;
      node.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
      node.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      return true;
    },
    { selector, text },
  );
}

/** Replaces the composer text. Throws unless the page really shows it afterwards. */
export async function writeComposer(page: BrowserPageLike, composer: string[], text: string, site: string): Promise<void> {
  const found = await page.waitForSelector(composer.join(", "), { timeout: 8000, state: "visible" }).catch(() => null);
  if (found) {
    for (const selector of composer) {
      const typed = await page.fill(selector, text, SHORT).then(() => true, () => false);
      if (!typed && !(await writeWithEvents(page, selector, text).catch(() => false))) continue;
      const actual = await readComposer(page, [selector]).catch(() => null);
      if (actual !== null && sameText(text, actual)) return;
    }
  }
  throw new BrowserError("UI_CALIBRATION_REQUIRED", `No pude escribir en el cuadro de texto de ${site}. Revisa que la sesión esté iniciada; si lo está, la página cambió.`);
}

interface SendState {
  text: string;
  turns: number;
  last: string;
  busy: boolean;
}

function readState(page: BrowserPageLike, s: ComposerSelectors): Promise<SendState> {
  return page.evaluate(
    ({ composer, userTurns, stop }: { composer: string[]; userTurns: string; stop: string }) => {
      const box = composer.map((c) => document.querySelector(c) as any).find(Boolean);
      const turns = Array.from(document.querySelectorAll(userTurns)) as any[];
      return {
        text: box ? String((box.value ?? box.innerText) || "") : "",
        turns: turns.length,
        last: turns.length > 0 ? String(turns[turns.length - 1].innerText || "") : "",
        busy: !!document.querySelector(stop),
      };
    },
    { composer: s.composer, userTurns: s.userTurns, stop: s.stopButton.join(", ") },
  );
}

/** Sends what is in the composer. Resolves only when the message left it and shows in the chat. */
export async function submitComposer(page: BrowserPageLike, s: ComposerSelectors, site: string, confirmMs = 12_000): Promise<void> {
  const before = await readState(page, s);
  if (!before.text.trim()) throw new BrowserError("EMPTY_PROMPT", `No hay ningún texto escrito en ${site} para enviar.`);

  let clicked = false;
  for (const selector of s.sendButton) {
    clicked = await page.click(selector, SHORT).then(() => true, () => false);
    if (clicked) break;
  }
  if (!clicked) {
    const keyboard = (page as any).keyboard;
    const focused = await page.click(s.composer.join(", "), SHORT).then(() => true, () => false);
    if (!focused || !keyboard?.press) throw new BrowserError("UI_CALIBRATION_REQUIRED", `No encontré el botón de enviar en ${site}. El texto sigue escrito, sin enviar.`);
    await keyboard.press("Enter");
  }

  const written = textKey(before.text);
  let left = false;
  const confirmed = await waitUntil(async () => {
    const now = await readState(page, s);
    left = written ? textKey(now.text) !== written : !now.text.trim();
    return left && (now.turns > before.turns || now.last !== before.last || (now.busy && !before.busy));
  }, confirmMs);
  if (confirmed) return;
  if (!left) throw new BrowserError("SEND_FAILED", `${site} no envió el mensaje: el texto sigue en el cuadro.`);
  throw new BrowserError("SEND_NOT_CONFIRMED", `El texto salió del cuadro de ${site}, pero no pude confirmar que el mensaje se haya enviado. Revísalo antes de repetirlo.`);
}
