import { describe, it, expect } from "vitest";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile, profilesFromConfig } from "../../src/core/users/defaults.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { SessionManager, detectUserSwitchIntent, readIntroduction, readUserSwitch } from "../../src/core/users/session.js";

describe("users", () => {
  it("alex profile defaults", () => {
    const p = createPrimaryProfile();
    expect(p.id).toBe("alex");
    expect(p.displayName).toBe("Alex");
    expect(p.spokenName).toBe("Álex");
    expect(p.memoryNamespace).toBe("alex");
    expect(p.permissions.mode).toBe("NORMAL");
  });

  it("sam profile defaults", () => {
    const p = createSecondaryProfile();
    expect(p.id).toBe("sam");
    expect(p.displayName).toBe("Sam");
    expect(p.spokenName).toBe("Sam");
    expect(p.permissions.mode).toBe("SAFE");
  });

  it("UserRegistry CRUD and extensibility", () => {
    const r = new UserRegistry();
    r.register(createPrimaryProfile());
    r.register(createSecondaryProfile());
    expect(r.count()).toBe(2);
    expect(r.ids()).toEqual(expect.arrayContaining(["alex", "sam"]));
    // third user without core rewrite
    r.register({
      id: "jordan",
      displayName: "Jordan",
      spokenName: "Yórdan",
      language: "en",
      preferences: { language: "en", responseStyle: "concise", voice: "default", speechRate: 1, preferredBrowser: "edge", confirmationMode: "normal" },
      memoryNamespace: "jordan",
      permissions: { mode: "NORMAL" },
    });
    expect(r.has("jordan")).toBe(true);
    expect(r.matchInText("soy jordan")).toBe("jordan");
    expect(() => r.register(createPrimaryProfile())).toThrow();
  });

  it("pronunciation dictionary", () => {
    const d = new PronunciationDictionary();
    expect(d.applyToText("Hola Alex")).toBe("Hola Alex");
    d.addProfiles([createPrimaryProfile(), createSecondaryProfile()]);
    expect(d.applyToText("Hola Alex")).toBe("Hola Álex");
    expect(d.applyToText("Hola Sam")).toBe("Hola Sam");
    expect(d.applyToText("Hola, soy EV, tu asistente personal.")).toBe("Hola, soy Ibi, tu asistente personal.");
    expect(d.applyToText("Soy Ev.")).toBe("Soy Ibi.");
    expect(d.applyToText("Soy ev.")).toBe("Soy Ibi.");
    expect(d.applyToText("Soy E.V.")).toBe("Soy Ibi");
    expect(d.applyToText("Soy E-V.")).toBe("Soy Ibi.");
    expect(d.applyToText("Soy e uve.")).toBe("Soy Ibi.");
    expect(d.applyToText("Di Oye Ivi")).toBe("Di Oye Ibi");
    expect(d.applyToText("Di Oye AI VI AI")).toBe("Di Oye Ibi");
    expect(d.applyToText("eventos de Kiev para evitar")).toBe("eventos de Kiev para evitar");
    d.set("Hola", "Ola");
    expect(d.get("Hola")).toBe("Ola");
  });

  it("detectUserSwitchIntent", () => {
    const r = new UserRegistry();
    r.register(createPrimaryProfile());
    r.register(createSecondaryProfile());
    expect(detectUserSwitchIntent("EV, soy Alex", r)).toBe("alex");
    expect(detectUserSwitchIntent("EV, cambia a Sam", r)).toBe("sam");
    expect(detectUserSwitchIntent("EV, ahora está Sam", r)).toBe("sam");
    expect(detectUserSwitchIntent("EV, recuerda que soy Álex", r)).toBe("alex");
    expect(detectUserSwitchIntent("hola como estas", r)).toBeNull();
    expect(detectUserSwitchIntent("soy programador", r)).toBeNull();
    // Mentioning a name without a switch phrase is not a switch
    expect(detectUserSwitchIntent("busca información sobre Sam Altman", r)).toBeNull();
  });

  it("understands an introduction without punctuation, and doubts what is not a request", () => {
    const r = new UserRegistry();
    r.register(createPrimaryProfile({ aliases: ["alex torres"] }));
    r.register(createSecondaryProfile());
    expect(readUserSwitch("soy Sam qué hora es", r)).toEqual({ userId: "sam", rest: "qué hora es", certainty: "likely" });
    expect(readUserSwitch("soy Alex Torres abre Word", r)).toEqual({ userId: "alex", rest: "abre Word", certainty: "likely" });
    expect(readUserSwitch("cambia a Sam por favor", r)).toEqual({ userId: "sam", rest: "", certainty: "clear" });
    expect(readUserSwitch("buenos días EV soy Sam qué hora es", r)).toEqual({ userId: "sam", rest: "qué hora es", certainty: "likely" });
    expect(readUserSwitch("no soy Alex, soy Sam", r)).toEqual({ userId: "sam", rest: "", certainty: "clear" });
    expect(readUserSwitch("no soy Sam", r)).toBeNull();
    expect(readUserSwitch("me llamo Sam", r)).toBeNull();
    expect(readIntroduction("hola, me llamo Sam", r)).toMatchObject({ userId: "sam", certainty: "clear" });
    expect(readIntroduction("me llamo Samuel", r)).toBeNull();
    expect(readUserSwitch("soy Sam el de siempre", r)!.certainty).toBe("doubtful");
    expect(detectUserSwitchIntent("soy Sam el de siempre", r)).toBeNull();
    for (const text of ["cambia a Sam el turno del lunes", "cambia a Sam y a su hermano", "ahora está Sam en la casa", "soy samuel", "soy amigo de Sam qué hora es"]) expect(readUserSwitch(text, r)).toBeNull();
  });

  it("profiles come from configuration", () => {
    const [p] = profilesFromConfig([{ id: "ana", displayName: "Ana", aliases: ["anita"], persona: "Le gusta el café.", permissionsMode: "SAFE" }], "es-MX");
    expect(p!.spokenName).toBe("Ana");
    expect(p!.language).toBe("es-MX");
    expect(p!.permissions.mode).toBe("SAFE");
    expect(p!.persona).toBe("Le gusta el café.");
    expect(() => profilesFromConfig([{ id: "Con Espacio", displayName: "X" }])).toThrow();
  });

  it("a profile without its own mode takes the configured one", () => {
    const profiles = profilesFromConfig([{ id: "ana", displayName: "Ana" }, { id: "leo", displayName: "Leo", permissionsMode: "NORMAL" }], "es", "SAFE");
    expect(profiles.map((p) => p.permissions.mode)).toEqual(["SAFE", "NORMAL"]);
  });

  it("SessionManager isolates context", () => {
    const sm = new SessionManager();
    expect(sm.getActiveUserId()).toBeNull();
    const s1 = sm.switchUser("alex");
    expect(sm.getActiveUserId()).toBe("alex");
    const ctx1 = s1.contextId;
    sm.switchUser("sam");
    expect(sm.getActiveUserId()).toBe("sam");
    const sY = sm.getActiveSession()!;
    expect(sY.contextId).not.toBe(ctx1);
    // switching back creates new context
    sm.switchUser("alex");
    expect(sm.getActiveSession()!.contextId).not.toBe(ctx1);
  });
});
