import { describe, it, expect } from "vitest";
import { parseCommandPacket, tokensMatch } from "../../src/ui/desktopBridge.js";

describe("DesktopBridge — validación de paquetes de la interfaz", () => {
  const token = "a".repeat(48);
  const pkt = (o: unknown) => Buffer.from(JSON.stringify(o));

  it("acepta una orden con el token correcto", () => {
    expect(parseCommandPacket(pkt({ type: "command", token, text: "  pon mi playlist  " }), token)).toBe("pon mi playlist");
  });
  it.each([
    ["sin token", { type: "command", text: "elimina notas.txt" }],
    ["token incorrecto", { type: "command", token: "b".repeat(48), text: "sí" }],
    ["tipo distinto", { type: "status", token, text: "hola" }],
    ["texto vacío", { type: "command", token, text: "   " }],
    ["texto no string", { type: "command", token, text: 42 }],
    ["texto demasiado largo", { type: "command", token, text: "x".repeat(2001) }],
  ])("rechaza: %s", (_name, obj) => {
    expect(parseCommandPacket(pkt(obj), token)).toBeNull();
  });
  it("rechaza JSON inválido y paquetes enormes", () => {
    expect(parseCommandPacket(Buffer.from("{no json"), token)).toBeNull();
    expect(parseCommandPacket(Buffer.alloc(9000, 32), token)).toBeNull();
  });
  it("tokensMatch compara en tiempo constante y exige misma longitud", () => {
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch("abc", token)).toBe(false);
    expect(tokensMatch(undefined, token)).toBe(false);
  });
});
