import { describe, expect, it, vi } from "vitest";
import { fillFields, matchField, submitFormOf, type FieldInfo } from "../../src/tools/browser/forms.js";

type Spec = Partial<FieldInfo> & { names: string[]; keep?: (v: string) => string };

/** Page whose fields are plain objects; each one remembers what was written in it. */
function formPage(specs: Spec[]) {
  const infos: FieldInfo[] = specs.map((s, index) => ({ index, tag: "input", type: "text", autocomplete: "", visible: true, disabled: false, options: [], ...s }));
  const values: Array<string | boolean | number> = specs.map(() => "");
  const nth = (i: number) => ({
    fill: async (v: string) => void (values[i] = specs[i]!.keep?.(v) ?? v),
    inputValue: async () => values[i],
    innerText: async () => values[i],
    setChecked: async (v: boolean) => void (values[i] = v),
    isChecked: async () => values[i],
    selectOption: async ({ index }: { index: number }) => void (values[i] = index),
    evaluate: async () => values[i],
  });
  return { values, page: { locator: () => ({ evaluateAll: async () => infos, nth }) } };
}

describe("filling forms with the user's data (§27)", () => {
  it("fills by visible name and reports the real fields", async () => {
    const { page, values } = formPage([
      { names: ["Nombre completo *", "name"] },
      { names: ["Correo electrónico", "email"], type: "email" },
      { names: ["País"], tag: "select", options: ["Elige", "Costa Rica", "Panamá"] },
      { names: ["Acepto recibir noticias"], type: "checkbox" },
    ]);
    const res = await fillFields(page, { nombre: "Alex", correo: "alex@example.com", pais: "costa rica", "recibir noticias": "sí" });
    expect(values).toEqual(["Alex", "alex@example.com", 1, true]);
    expect(res.filled.map((f) => f.field)).toEqual(["Nombre completo *", "Correo electrónico", "País", "Acepto recibir noticias"]);
  });

  it("writes nothing when one field does not exist", async () => {
    const { page, values } = formPage([{ names: ["Nombre"] }]);
    await expect(fillFields(page, { nombre: "Alex", edad: "30" })).rejects.toThrow(/FIELD_NOT_FOUND.*"edad".*Nombre/);
    expect(values).toEqual([""]);
  });

  it("asks instead of choosing between two equal fields", () => {
    const f = (names: string[], index: number): FieldInfo => ({ index, names, tag: "input", type: "text", autocomplete: "", visible: true, disabled: false, options: [] });
    expect(() => matchField("nombre", [f(["Nombre del padre"], 0), f(["Nombre de la madre"], 1)])).toThrow(/FIELD_AMBIGUOUS/);
    expect(matchField("#email", [f(["Nombre", "name"], 0), f(["Correo", "email"], 1)]).index).toBe(1);
  });

  it("refuses passwords and card data", async () => {
    for (const spec of [{ names: ["Clave"], type: "password" }, { names: ["Número de tarjeta"] }, { names: ["Card"], autocomplete: "cc-number" }]) {
      const { page, values } = formPage([spec]);
      await expect(fillFields(page, { [spec.names[0]!]: "1234" })).rejects.toThrow(/SENSITIVE_FIELD/);
      expect(values).toEqual([""]);
    }
  });

  it("notices a field that does not keep the value, but accepts reformatting", async () => {
    const bad = formPage([{ names: ["Código"], keep: () => "" }]);
    await expect(fillFields(bad.page, { codigo: "A1" })).rejects.toThrow(/FIELD_NOT_FILLED/);
    const phone = formPage([{ names: ["Teléfono"], keep: (v) => v.replace(/(\d{4})(\d{4})/, "$1-$2") }]);
    await expect(fillFields(phone.page, { telefono: "88881234" })).resolves.toBeDefined();
  });

  it("a form counts as sent only if the page reacts", async () => {
    let url = "https://example.com/contacto";
    const state = { invalid: [] as string[], secret: false };
    let onSubmit = () => {};
    const field = {
      evaluate: vi.fn(async (fn: unknown) => (String(fn).includes("willValidate") ? state : onSubmit())),
      isVisible: async () => true,
    };
    const page = { url: () => url, locator: () => ({ nth: () => field }) };
    const once = async (check: () => Promise<boolean>) => ((await check()) ? true : null);

    await expect(submitFormOf(page, 0, once)).rejects.toThrow(/SUBMIT_NOT_CONFIRMED/);
    onSubmit = () => void (url = "https://example.com/gracias");
    await expect(submitFormOf(page, 0, once)).resolves.toBeUndefined();

    field.evaluate.mockClear();
    state.invalid = ["Correo"];
    await expect(submitFormOf(page, 0, once)).rejects.toThrow(/FORM_INCOMPLETE.*Correo/);
    state.invalid = [];
    state.secret = true;
    await expect(submitFormOf(page, 0, once)).rejects.toThrow(/SENSITIVE_FORM/);
    expect(field.evaluate).toHaveBeenCalledTimes(2); // only read, never submitted
  });
});
