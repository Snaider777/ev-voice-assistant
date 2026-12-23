import { BrowserError } from "./errors.js";
import { fold, textKey } from "./text.js";

/** Filling of web forms by the visible name of each field, checked after writing. */

export const FIELD_SELECTOR = "input, textarea, select, [contenteditable='true']";

export interface FieldInfo {
  index: number;
  /** Every name the field is known by: label, aria-label, placeholder, name, id. */
  names: string[];
  tag: string;
  type: string;
  autocomplete: string;
  visible: boolean;
  disabled: boolean;
  options: string[];
}

export interface FilledField {
  field: string;
  value: string;
}

// Page code: only anonymous functions, because the transpiler adds helpers to named ones.
const describeFields = (els: any[]) =>
  els.map((el, index) => ({
    index,
    names: [
      ...(el.labels ? Array.from(el.labels as any[]).map((l: any) => l.innerText || l.textContent || "") : []),
      el.getAttribute("aria-label") || "",
      ...(el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean).map((id: string) => (document.getElementById(id) as any)?.innerText || ""),
      el.getAttribute("placeholder") || "",
      el.getAttribute("name") || "",
      el.id || "",
    ].map((n: string) => n.trim()).filter(Boolean),
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute("type") || "").toLowerCase(),
    autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(),
    visible: el.getClientRects().length > 0,
    disabled: Boolean(el.disabled || el.readOnly),
    options: el.tagName === "SELECT" ? Array.from(el.options as any[]).map((o: any) => (o.label || o.text || "").trim()) : [],
  }));

const NOT_FILLABLE = new Set(["hidden", "submit", "button", "reset", "image"]);
const UNSUPPORTED = new Set(["file", "range", "color"]);

function clean(name: string): string {
  return fold(name).replace(/[*:¿?]+/g, "").trim();
}

export function displayName(f: FieldInfo): string {
  return f.names[0]?.replace(/\s+/g, " ").slice(0, 40) ?? "campo sin nombre";
}

export function isSensitiveField(f: FieldInfo): boolean {
  if (f.type === "password" || /\bcc-|one-time-code|password/.test(f.autocomplete)) return true;
  return f.names.some((n) => /contrasen|password|\bcvv\b|\bcvc\b|tarjeta de (?:credito|debito)|numero de tarjeta|card.?number|\bpin\b/.test(clean(n)));
}

/** Finds the field the user named. Throws if there is none, or if two fit equally well. */
export function matchField(query: string, fields: FieldInfo[]): FieldInfo {
  const usable = fields.filter((f) => f.visible && !NOT_FILLABLE.has(f.type));
  const id = /^#([\w-]+)$/.exec(query)?.[1] ?? /^\w*\[(?:name|id)=['"]?([^'"\]]+)['"]?\]$/.exec(query)?.[1];
  const q = clean(id ?? query);
  const scored = usable
    .map((f) => {
      const names = f.names.map(clean);
      const score = !q ? 0 : names.includes(q) ? 3 : q.length < 3 ? 0 : names.some((n) => n.split(/[^\p{L}\p{N}]+/u).includes(q)) ? 2 : names.some((n) => n.includes(q)) ? 1 : 0;
      return { f, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) {
    const available = usable.map(displayName).slice(0, 6);
    throw new BrowserError(
      "FIELD_NOT_FOUND",
      available.length > 0 ? `No encontré el campo "${query}". Los campos de la página son: ${available.join(", ")}.` : "La página no tiene campos para rellenar.",
    );
  }
  const best = scored.filter((s) => s.score === scored[0]!.score);
  if (best.length > 1) {
    throw new BrowserError("FIELD_AMBIGUOUS", `Hay varios campos que coinciden con "${query}": ${best.slice(0, 4).map((s) => displayName(s.f)).join(", ")}. Dime cuál.`);
  }
  return best[0]!.f;
}

const YES = /^(?:s[ií]|yes|true|1|marcad[oa]|activad[oa]|on)$/i;
const NO = /^(?:no|false|0|desmarcad[oa]|desactivad[oa]|off)$/i;

async function writeField(page: any, f: FieldInfo, value: string): Promise<void> {
  const el = page.locator(FIELD_SELECTOR).nth(f.index);
  const timeout = 4000;
  const name = displayName(f);
  if (f.tag === "select") {
    const wanted = clean(value);
    const option = f.options.findIndex((o) => clean(o) === wanted);
    const index = option >= 0 ? option : f.options.findIndex((o) => wanted.length > 2 && clean(o).includes(wanted));
    if (index < 0) throw new BrowserError("OPTION_NOT_FOUND", `"${name}" no tiene la opción "${value}". Tiene: ${f.options.filter(Boolean).slice(0, 6).join(", ")}.`);
    await el.selectOption({ index }, { timeout });
    if ((await el.evaluate((s: any) => s.selectedIndex)) !== index) throw new Error("not selected");
    return;
  }
  if (f.type === "checkbox" || f.type === "radio") {
    if (!YES.test(value.trim()) && !NO.test(value.trim())) throw new BrowserError("INVALID_VALUE", `"${name}" es una casilla: dime sí o no.`);
    const on = YES.test(value.trim());
    await el.setChecked(on, { timeout });
    if ((await el.isChecked()) !== on) throw new Error("not checked");
    return;
  }
  await el.fill(value, { timeout });
  const actual: string = f.tag === "input" || f.tag === "textarea" ? await el.inputValue() : await el.innerText();
  // The page may reformat (spaces in a phone number), but the content must be the same
  if (textKey(actual) !== textKey(value)) throw new Error("value not kept");
}

/** Fills the named fields and checks each one. Resolves all of them first: if one is wrong, nothing is written. */
export async function fillFields(page: any, fields: Record<string, string>): Promise<{ filled: FilledField[]; lastIndex: number }> {
  const infos: FieldInfo[] = await page.locator(FIELD_SELECTOR).evaluateAll(describeFields);
  const targets = Object.entries(fields).map(([query, value]) => ({ info: matchField(query, infos), value }));
  for (const { info } of targets) {
    const name = displayName(info);
    if (isSensitiveField(info)) throw new BrowserError("SENSITIVE_FIELD", `No escribo contraseñas ni datos de tarjetas. Rellena tú "${name}".`);
    if (UNSUPPORTED.has(info.type)) throw new BrowserError("FIELD_NOT_SUPPORTED", `No puedo rellenar el campo "${name}" de ese tipo.`);
    if (info.disabled) throw new BrowserError("FIELD_DISABLED", `El campo "${name}" está bloqueado en la página.`);
  }
  if (new Set(targets.map((t) => t.info.index)).size !== targets.length) {
    throw new BrowserError("FIELD_AMBIGUOUS", "Dos de los datos apuntan al mismo campo. Dime el nombre exacto de cada uno.");
  }
  const filled: FilledField[] = [];
  for (const { info, value } of targets) {
    try {
      await writeField(page, info, value);
    } catch (e) {
      if (e instanceof BrowserError && filled.length === 0) throw e;
      const done = filled.length > 0 ? ` Sí rellené: ${filled.map((f) => f.field).join(", ")}.` : "";
      const why = e instanceof BrowserError ? e.userMessage : `El campo "${displayName(info)}" no aceptó el valor.`;
      throw new BrowserError(e instanceof BrowserError ? e.code : "FIELD_NOT_FILLED", why + done);
    }
    filled.push({ field: displayName(info), value });
  }
  return { filled, lastIndex: targets[targets.length - 1]!.info.index };
}

/** Sends the form of the given field. Resolves only if the page reacted as a sent form does. */
export async function submitFormOf(page: any, fieldIndex: number, waitUntil: (check: () => Promise<boolean>) => Promise<boolean | null>): Promise<void> {
  const field = page.locator(FIELD_SELECTOR).nth(fieldIndex);
  const state = await field.evaluate((el: any) => {
    const form = el.form || el.closest("form");
    if (!form) return null;
    const controls = Array.from(form.elements as any[]);
    return {
      invalid: controls.filter((c: any) => c.willValidate && !c.validity.valid).map((c: any) => ((c.labels && c.labels[0] && c.labels[0].innerText) || c.getAttribute("aria-label") || c.placeholder || c.name || "campo").trim()),
      secret: controls.some((c: any) => c.type === "password" || /cc-/.test(c.getAttribute("autocomplete") || "")),
    };
  });
  if (!state) throw new BrowserError("NO_FORM", "Esos campos no están dentro de un formulario que yo pueda enviar.");
  if (state.secret) throw new BrowserError("SENSITIVE_FORM", "Ese formulario pide una contraseña o datos de pago. Envíalo tú.");
  if (state.invalid.length > 0) throw new BrowserError("FORM_INCOMPLETE", `Falta completar o corregir: ${state.invalid.slice(0, 5).join(", ")}.`);

  const before: string = page.url();
  await field
    .evaluate((el: any) => {
      const form = el.form || el.closest("form");
      const button = form.querySelector("button[type='submit'], input[type='submit'], button:not([type])");
      if (button) button.click();
      else form.requestSubmit();
    })
    .catch((e: unknown) => {
      // The page can navigate before the call returns
      if (!/context was destroyed|navigat/i.test(String(e))) throw e;
    });
  const sent = await waitUntil(async () => {
    if (page.url() !== before) return true;
    try {
      return !(await field.isVisible());
    } catch (e) {
      return /context was destroyed|navigat/i.test(String(e));
    }
  });
  if (!sent) throw new BrowserError("SUBMIT_NOT_CONFIRMED", "Pulsé el botón de enviar, pero la página no cambió y no puedo confirmar que el formulario se haya enviado. Revísalo antes de repetirlo.");
}
